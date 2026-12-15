/**
 * Builds the MERGED database: the primary's data plus the changes the standby made while the primary was away.
 * Offline: it reads three database files and writes a new, fourth one. No live database is touched; swapping the
 * result into the primary is a separate, deliberate step (see docs/design/071226-*_failover_reconcile_design.md).
 *
 *   base   = the standby as of its last catch-up (common ancestor)
 *   mine   = the standby now
 *   theirs = the primary now
 *
 * Rules (the same ones the browser's three-way merge uses, src/utils/stateMerge.ts):
 *  - only one side changed a row/item  -> take that change (the primary's changes are already in `theirs`)
 *  - one side deleted, the other edited -> keep the edit (never lose data silently)
 *  - both edited differently            -> a CONFLICT: refused unless `conflicts` says which side wins
 *  - both ADDED a row with the same autoincrement id -> the standby's row gets a new id and everything of the
 *    standby's that pointed at it is rewritten
 *  - both added "the same" row by natural key (same tag name, same criterion code...) -> joined, not duplicated
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';
import { diffDatabases, FOREIGN_KEYS, stableStringify } from './diff.js';
import { listTables } from './fingerprint.js';

/** Parents before children, so remapped ids exist when their children are written. Unknown tables go last. */
const ORDER = [
  'reviews', 'review_criteria', 'review_tags', 'review_searches', 'review_records', 'review_record_tags', 'decision_log',
  'review_suggestions', 'review_ai_record_tags', 'review_ai_notes', 'review_reading_links', 'charting_fields', 'charting_values',
  'review_dup_dismissed', 'writing_docs', 'writing_sections', 'writing_units', 'writing_citations', 'writing_figures',
  'writing_templates', 'file_blobs', 'kv_settings', 'api_tokens',
];

const ENTITY_ARRAYS = new Set(['folders', 'files', 'papers', 'readingList', 'tags', 'projects', 'kanbanTasks', 'calendarEvents', 'mindMapBoards']);
const KEYED_MAPS = new Set(['annotations', 'chatHistory']);
const same = (a, b) => a === b || stableStringify(a) === stableStringify(b);
const isEntityArray = (v) => Array.isArray(v) && v.every((x) => x && typeof x === 'object' && typeof x.id === 'string');
const isMap = (v) => v && typeof v === 'object' && !Array.isArray(v);

/** Three-way pick for one item. `onConflict(b, m, t)` decides when both sides edited it differently. */
function pick(b, m, t, onConflict) {
  if (same(m, t)) return m;
  if (same(b, m)) return t;
  if (same(b, t)) return m;
  if (m === undefined) return t; // standby deleted, primary edited: keep the edit
  if (t === undefined) return m; // primary deleted, standby edited: keep the edit
  return onConflict(b, m, t);
}

/** Item-level three-way merge of the synced state document. Returns { merged, conflicts }. */
export function mergeState(base, mine, theirs, policy = 'refuse') {
  const conflicts = [];
  const resolve = (where) => (b, m, t) => {
    conflicts.push(where);
    return policy === 'standby' ? m : t; // with 'refuse' the caller aborts, so the value is irrelevant
  };
  const merged = {};
  const keys = new Set([...Object.keys(base || {}), ...Object.keys(mine || {}), ...Object.keys(theirs || {})]);
  for (const key of keys) {
    const b = base?.[key]; const m = mine?.[key]; const t = theirs?.[key];
    const all = [b, m, t].filter((v) => v !== undefined);
    if (ENTITY_ARRAYS.has(key) && all.every(isEntityArray)) {
      const idx = (a) => new Map((a || []).map((e) => [e.id, e]));
      const bi = idx(b); const mi = idx(m); const ti = idx(t);
      const order = [...(t || []).map((e) => e.id), ...(m || []).map((e) => e.id).filter((id) => !ti.has(id))]; // primary's order first
      const out = [];
      for (const id of order) {
        const v = pick(bi.get(id), mi.get(id), ti.get(id), resolve(`${key}/${id}`));
        if (v !== undefined) out.push(v);
      }
      merged[key] = out;
    } else if (KEYED_MAPS.has(key) && all.every(isMap)) {
      const out = {};
      for (const k of new Set([...Object.keys(b || {}), ...Object.keys(m || {}), ...Object.keys(t || {})])) {
        const v = pick(b?.[k], m?.[k], t?.[k], resolve(`${key}/${k}`));
        if (v !== undefined) out[k] = v;
      }
      merged[key] = out;
    } else {
      const v = pick(b, m, t, resolve(key));
      if (v !== undefined) merged[key] = v;
    }
  }
  return { merged, conflicts };
}

const keyOf = (pk, row) => JSON.stringify(pk.map((c) => row[c]));

function rawRows(db, meta) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(meta.name);
  const out = new Map();
  if (!exists) return out;
  const pk = meta.pk.length ? meta.pk : ['rowid'];
  for (const r of db.prepare(`SELECT ${pk.includes('rowid') ? 'rowid AS rowid, ' : ''}* FROM "${meta.name}"`).iterate()) out.set(keyOf(pk, r), r);
  return out;
}

/** Unique indexes other than the primary key: [{cols}] */
function uniqueIndexes(db, table) {
  const out = [];
  for (const ix of db.prepare(`PRAGMA index_list("${table}")`).all()) {
    if (!ix.unique || ix.origin === 'pk') continue;
    out.push({ cols: db.prepare(`PRAGMA index_info("${ix.name}")`).all().map((c) => c.name) });
  }
  return out;
}

/**
 * Write the merged database to `out` (a new file). `conflicts`: 'refuse' (default) | 'standby' | 'primary'.
 * Returns { ok, refused?, conflicts, idMap, counts, uploadsToCopy, stateRevision }.
 */
export async function buildMerged({ base, mine, theirs, out, conflicts: policy = 'refuse', baseUploads = [], mineUploads = [] }) {
  const b = new Database(base, { readonly: true, fileMustExist: true });
  const m = new Database(mine, { readonly: true, fileMustExist: true });
  const t = new Database(theirs, { readonly: true, fileMustExist: true });
  try {
    const { tables: diffs } = diffDatabases(b, m, t);
    const rowConflicts = diffs.filter((d) => d.table !== 'app_state').flatMap((d) => d.conflicts.map((c) => `${d.table}/${c.key} [${c.kind}]`));
    const st = (db) => { const r = db.prepare('SELECT payload, revision FROM app_state WHERE id = 1').get(); return { payload: JSON.parse(r?.payload || '{}'), revision: r?.revision ?? 0 }; };
    const sb = st(b); const sm = st(m); const sth = st(t);
    const stateRes = mergeState(sb.payload, sm.payload, sth.payload, policy);
    const all = [...rowConflicts, ...stateRes.conflicts.map((c) => `state:${c}`)];
    if (all.length && policy === 'refuse') return { ok: false, refused: true, conflicts: all };

    fs.rmSync(out, { force: true });
    await t.backup(out); // start from the primary's data
    const o = new Database(out);
    o.pragma('journal_mode = WAL');
    const idMap = {}; // table -> { oldId: newId } for the standby rows that were re-numbered or joined
    const counts = {};
    try {
      o.transaction(() => {
        const metaByName = new Map(listTables(o).map((x) => [x.name, x]));
        for (const x of listTables(m)) if (!metaByName.has(x.name)) metaByName.set(x.name, x);
        const names = [...metaByName.keys()].filter((n) => n !== 'app_state')
          .sort((a, c) => (ORDER.includes(a) ? ORDER.indexOf(a) : 999) - (ORDER.includes(c) ? ORDER.indexOf(c) : 999));
        for (const name of names) {
          const meta = metaByName.get(name);
          const d = diffs.find((x) => x.table === name);
          if (!d || !(d.mine.added.length || d.mine.changed.length || d.mine.removed.length || d.collisions.length || d.conflicts.length)) continue;
          const rows = rawRows(m, meta);
          const cols = m.prepare(`PRAGMA table_info("${name}")`).all().map((c) => c.name);
          const oCols = new Set(o.prepare(`PRAGMA table_info("${name}")`).all().map((c) => c.name));
          const useCols = cols.filter((c) => oCols.has(c));
          const pk = meta.pk;
          const single = pk.length === 1;
          const fks = FOREIGN_KEYS.filter(([child]) => child === name);
          const remap = (row) => {
            const r = { ...row };
            for (const [, col, parent] of fks) if (r[col] != null && idMap[parent]?.[r[col]] !== undefined) r[col] = idMap[parent][r[col]];
            return r;
          };
          const where = pk.map((c) => `"${c}" = ?`).join(' AND ');
          const insert = o.prepare(`INSERT INTO "${name}" (${useCols.map((c) => `"${c}"`).join(',')}) VALUES (${useCols.map(() => '?').join(',')})`);
          const uniques = uniqueIndexes(o, name).filter((u) => !(single && u.cols.length === 1 && u.cols[0] === pk[0]));
          const n = { added: 0, joined: 0, renumbered: 0, edited: 0, removed: 0 };

          // 1. new ids for rows both sides added under the same autoincrement id
          if (d.collisions.length && single) {
            let next = Math.max(o.prepare(`SELECT COALESCE(MAX("${pk[0]}"),0) v FROM "${name}"`).get().v, ...[...rows.values()].map((r) => Number(r[pk[0]]) || 0)) + 1;
            idMap[name] = idMap[name] || {};
            for (const c of d.collisions) { const oldId = JSON.parse(c.key)[0]; idMap[name][oldId] = next; next += 1; }
          }
          // 2. rows added on the standby (and, with conflicts: 'standby', conflicting ones)
          const toAdd = [...d.mine.added, ...d.collisions.map((c) => c.key)];
          for (const key of toAdd) {
            const row = remap(rows.get(key));
            if (single && idMap[name]?.[rows.get(key)[pk[0]]] !== undefined) { row[pk[0]] = idMap[name][rows.get(key)[pk[0]]]; n.renumbered += 1; }
            // natural-key duplicate: join with the row the primary already has
            let joined = null;
            for (const u of uniques) {
              const hit = o.prepare(`SELECT ${pk.map((c) => `"${c}"`).join(',')} FROM "${name}" WHERE ${u.cols.map((c) => `"${c}" IS ?`).join(' AND ')}`).get(...u.cols.map((c) => row[c]));
              if (hit) { joined = hit; break; }
            }
            if (joined) {
              if (single) { idMap[name] = idMap[name] || {}; idMap[name][rows.get(key)[pk[0]]] = joined[pk[0]]; }
              n.joined += 1;
              continue;
            }
            const exists = pk.length && o.prepare(`SELECT 1 FROM "${name}" WHERE ${where}`).get(...pk.map((c) => row[c]));
            if (exists) { n.joined += 1; continue; } // composite-key row already there
            insert.run(...useCols.map((c) => row[c]));
            n.added += 1;
          }
          // 3. rows the standby edited (the primary left them alone)
          for (const key of d.mine.changed) {
            const row = remap(rows.get(key));
            const sets = useCols.filter((c) => !pk.includes(c));
            if (sets.length) o.prepare(`UPDATE "${name}" SET ${sets.map((c) => `"${c}" = ?`).join(', ')} WHERE ${where}`).run(...sets.map((c) => row[c]), ...pk.map((c) => row[c]));
            n.edited += 1;
          }
          // 4. rows the standby deleted (the primary left them alone)
          for (const key of d.mine.removed) { o.prepare(`DELETE FROM "${name}" WHERE ${where}`).run(...JSON.parse(key)); n.removed += 1; }
          // 5. explicit conflict resolution
          if (policy === 'standby') {
            for (const c of d.conflicts) {
              if (c.kind === 'both-edited' || c.kind === 'standby-edited, primary-deleted') {
                const row = remap(rows.get(c.key));
                const sets = useCols.filter((x) => !pk.includes(x));
                const have = o.prepare(`SELECT 1 FROM "${name}" WHERE ${where}`).get(...JSON.parse(c.key));
                if (have) o.prepare(`UPDATE "${name}" SET ${sets.map((x) => `"${x}" = ?`).join(', ')} WHERE ${where}`).run(...sets.map((x) => row[x]), ...pk.map((x) => row[x]));
                else insert.run(...useCols.map((x) => row[x]));
                n.edited += 1;
              } // 'standby-deleted, primary-edited': the primary's edit stays (already in the output)
            }
          }
          if (Object.values(n).some(Boolean)) counts[name] = n;
        }
        // the synced state document
        const revision = Math.max(sth.revision, sm.revision) + 1;
        o.prepare("UPDATE app_state SET payload = ?, revision = ?, updated_at = datetime('now') WHERE id = 1").run(JSON.stringify(stateRes.merged), revision);
      }).immediate();
      o.pragma('wal_checkpoint(TRUNCATE)');
      const ic = o.pragma('integrity_check', { simple: true });
      if (ic !== 'ok') throw new Error(`merged database failed integrity_check: ${ic}`);
      const problems = checkReferences(o, t);
      if (problems.length) throw new Error(`merged database has new dangling references: ${problems.join('; ')}`);
    } finally {
      o.close();
    }
    const baseSet = new Set(baseUploads);
    return {
      ok: true, conflicts: all, idMap, counts, stateRevision: Math.max(sth.revision, sm.revision) + 1,
      uploadsToCopy: mineUploads.filter((f) => !baseSet.has(f)),
    };
  } finally {
    b.close(); m.close(); t.close();
  }
}

/** References that point at nothing in the merged database but did resolve in the primary's. */
function checkReferences(merged, primary) {
  const bad = [];
  const orphans = (db, child, col, parent) => {
    try {
      return db.prepare(`SELECT COUNT(*) c FROM "${child}" c WHERE c."${col}" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "${parent}" p WHERE p.id = c."${col}")`).get().c;
    } catch { return 0; }
  };
  for (const [child, col, parent] of FOREIGN_KEYS) {
    const after = orphans(merged, child, col, parent);
    const before = orphans(primary, child, col, parent);
    if (after > before) bad.push(`${child}.${col} -> ${parent}: ${after - before} new`);
  }
  return bad;
}
