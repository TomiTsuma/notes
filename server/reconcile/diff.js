/**
 * Three-way comparison of two diverged Chlio databases against their common ancestor.
 *
 *   base   = the database as it was when the standby was last caught up (all three started identical)
 *   mine   = the standby (Windows node), which took writes while the primary was down
 *   theirs = the primary (minos), which may also have changed (before it went down, or after it came back)
 *
 * Read-only: nothing here writes to any database. The report it feeds is the "dry run" of a later merge.
 */
import { listTables, readRows } from './fingerprint.js';

/**
 * child.column -> parent table, for the integer ids that are NOT stable across two diverged databases
 * (AUTOINCREMENT). If both sides inserted a row with id N, the standby's row must be given a fresh id and every
 * standby row pointing at N must be rewritten.
 */
export const FOREIGN_KEYS = [
  ['writing_docs', 'review_id', 'reviews'],
  ['writing_sections', 'doc_id', 'writing_docs'],
  ['writing_sections', 'parent_id', 'writing_sections'],
  ['writing_units', 'doc_id', 'writing_docs'],
  ['writing_units', 'section_id', 'writing_sections'],
  ['writing_units', 'parent_id', 'writing_units'],
  ['writing_citations', 'doc_id', 'writing_docs'],
  ['writing_citations', 'unit_id', 'writing_units'],
  ['writing_citations', 'section_id', 'writing_sections'],
  ['writing_figures', 'doc_id', 'writing_docs'],
  ['writing_figures', 'section_id', 'writing_sections'],
  ['review_criteria', 'review_id', 'reviews'],
  ['review_tags', 'review_id', 'reviews'],
  ['review_searches', 'review_id', 'reviews'],
  ['review_records', 'review_id', 'reviews'],
  ['review_records', 'search_id', 'review_searches'],
  ['review_records', 'dup_of', 'review_records'],
  ['review_record_tags', 'record_id', 'review_records'],
  ['review_record_tags', 'tag_id', 'review_tags'],
  ['decision_log', 'record_id', 'review_records'],
  ['review_suggestions', 'review_id', 'reviews'],
  ['review_suggestions', 'record_id', 'review_records'],
  ['review_ai_record_tags', 'record_id', 'review_records'],
  ['review_ai_record_tags', 'tag_id', 'review_tags'],
  ['review_ai_notes', 'record_id', 'review_records'],
  ['review_ai_notes', 'review_id', 'reviews'],
  ['review_reading_links', 'review_id', 'reviews'],
  ['review_reading_links', 'record_id', 'review_records'],
  ['charting_fields', 'review_id', 'reviews'],
  ['charting_values', 'record_id', 'review_records'],
  ['charting_values', 'field_id', 'charting_fields'],
  ['review_dup_dismissed', 'review_id', 'reviews'],
  ['review_dup_dismissed', 'a', 'review_records'],
  ['review_dup_dismissed', 'b', 'review_records'],
  ['review_criteria_log', 'review_id', 'reviews'],
  ['review_fulltext', 'record_id', 'review_records'],
  ['review_fulltext', 'review_id', 'reviews'],
  ['review_ft_suggestions', 'record_id', 'review_records'],
  ['review_ft_suggestions', 'review_id', 'reviews'],
  ['review_dup_proposals', 'review_id', 'reviews'],
  ['review_dup_proposals', 'a', 'review_records'],
  ['review_dup_proposals', 'b', 'review_records'],
];

const SAMPLE = 5;

/** Compares one table. Returns counts, samples and the classification of every key that mine changed. */
function diffTable(meta, cols, base, mine, theirs) {
  const res = {
    table: meta.name,
    counts: { base: base.size, mine: mine.size, theirs: theirs.size },
    mine: { added: [], changed: [], removed: [] }, // standby-only changes: what a merge must carry over
    theirsOnly: 0, // primary-only changes: nothing to do, the standby simply receives them
    converged: 0, // both sides made the same change
    collisions: [], // both ADDED the same new id with different content (autoincrement): needs a new id on the standby
    conflicts: [], // both changed the same existing row differently / one deleted what the other edited
  };
  const keys = new Set([...base.keys(), ...mine.keys(), ...theirs.keys()]);
  for (const key of keys) {
    const b = base.get(key)?.text;
    const m = mine.get(key)?.text;
    const t = theirs.get(key)?.text;
    const mineChanged = b !== m;
    const theirsChanged = b !== t;
    if (!mineChanged) {
      if (theirsChanged) res.theirsOnly += 1;
      continue;
    }
    if (!theirsChanged) {
      (b === undefined ? res.mine.added : m === undefined ? res.mine.removed : res.mine.changed).push(key);
      continue;
    }
    if (m === t) {
      res.converged += 1;
      continue;
    }
    if (b === undefined) {
      (meta.autoincrement && meta.pk.length === 1 ? res.collisions : res.conflicts).push({ key, kind: 'both-added-same-key' });
    } else if (m === undefined) {
      res.conflicts.push({ key, kind: 'standby-deleted, primary-edited' });
    } else if (t === undefined) {
      res.conflicts.push({ key, kind: 'standby-edited, primary-deleted' });
    } else {
      res.conflicts.push({ key, kind: 'both-edited' });
    }
  }
  res.samples = {
    added: res.mine.added.slice(0, SAMPLE).map((k) => ({ key: k, row: mine.get(k).row })),
    changed: res.mine.changed.slice(0, SAMPLE).map((k) => ({ key: k, before: base.get(k).row, after: mine.get(k).row })),
    removed: res.mine.removed.slice(0, SAMPLE).map((k) => ({ key: k, row: base.get(k).row })),
  };
  return res;
}

/** Which standby rows would have to change because a row they point at gets a new id. */
function remapImpact(tables, rowsByTable) {
  const remapped = new Map(); // table -> Set(id)
  for (const t of tables) {
    if (t.collisions.length) remapped.set(t.table, new Set(t.collisions.map((c) => JSON.parse(c.key)[0])));
  }
  const dependents = [];
  for (const [child, col, parent] of FOREIGN_KEYS) {
    const ids = remapped.get(parent);
    const t = tables.find((x) => x.table === child);
    const rows = rowsByTable.get(child);
    if (!ids || !t || !rows) continue;
    // only standby rows that are new or edited can point at a standby-only row; untouched rows point at base ids
    const touched = [...t.mine.added, ...t.mine.changed, ...t.collisions.map((c) => c.key)];
    const n = touched.filter((k) => ids.has(rows.get(k)?.row?.[col])).length;
    if (n) dependents.push({ table: child, column: col, parent, rows: n });
  }
  return dependents;
}

export function diffDatabases(baseDb, mineDb, theirsDb) {
  const metas = new Map();
  for (const db of [theirsDb, baseDb, mineDb]) for (const t of listTables(db)) metas.set(t.name, t); // mine wins
  const tables = [];
  const rowsByTable = new Map();
  for (const meta of [...metas.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    const common = meta.cols.filter((c) =>
      [baseDb, mineDb, theirsDb].every((db) => {
        const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(meta.name);
        return !exists || db.prepare(`PRAGMA table_info("${meta.name}")`).all().some((c2) => c2.name === c);
      })
    );
    const base = readRows(baseDb, meta, common);
    const mine = readRows(mineDb, meta, common);
    const theirs = readRows(theirsDb, meta, common);
    rowsByTable.set(meta.name, mine);
    tables.push(diffTable(meta, common, base, mine, theirs));
  }
  return { tables, dependents: remapImpact(tables, rowsByTable) };
}

// ---- the synced app state (one JSON document), compared with the same rules as src/utils/stateMerge.ts ----

const ENTITY_ARRAYS = new Set(['folders', 'files', 'papers', 'readingList', 'tags', 'projects', 'kanbanTasks', 'calendarEvents', 'mindMapBoards']);
const KEYED_MAPS = new Set(['annotations', 'chatHistory']);

export function stableStringify(value) {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

const isEntityArray = (v) => Array.isArray(v) && v.every((x) => x && typeof x === 'object' && typeof x.id === 'string');

/** id -> stable text, for an entity array or a keyed map. */
function indexOf(value, kind) {
  const m = new Map();
  if (kind === 'array') for (const e of value || []) m.set(e.id, stableStringify(e));
  else for (const [k, v] of Object.entries(value || {})) m.set(k, stableStringify(v));
  return m;
}

/** Item-level three-way comparison of the state payloads (objects, already parsed). */
export function diffState(base, mine, theirs) {
  const out = [];
  const keys = new Set([...Object.keys(base || {}), ...Object.keys(mine || {}), ...Object.keys(theirs || {})]);
  for (const key of [...keys].sort()) {
    const b = base?.[key];
    const m = mine?.[key];
    const t = theirs?.[key];
    const kind = ENTITY_ARRAYS.has(key) && [b, m, t].every((v) => v === undefined || isEntityArray(v)) ? 'array'
      : KEYED_MAPS.has(key) && [b, m, t].every((v) => v === undefined || (v && typeof v === 'object' && !Array.isArray(v))) ? 'map'
      : 'scalar';
    if (kind === 'scalar') {
      const mc = stableStringify(b) !== stableStringify(m);
      const tc = stableStringify(b) !== stableStringify(t);
      if (mc) out.push({ key, kind, mineChanged: true, theirsChanged: tc, conflict: tc && stableStringify(m) !== stableStringify(t) });
      continue;
    }
    const bi = indexOf(b, kind);
    const mi = indexOf(m, kind);
    const ti = indexOf(t, kind);
    const entry = { key, kind, mine: { added: [], changed: [], removed: [] }, theirsOnly: 0, converged: 0, conflicts: [] };
    for (const id of new Set([...bi.keys(), ...mi.keys(), ...ti.keys()])) {
      const bt = bi.get(id);
      const mt = mi.get(id);
      const tt = ti.get(id);
      if (bt === mt) { if (bt !== tt) entry.theirsOnly += 1; continue; }
      if (bt === tt) { (bt === undefined ? entry.mine.added : mt === undefined ? entry.mine.removed : entry.mine.changed).push(id); continue; }
      if (mt === tt) { entry.converged += 1; continue; }
      entry.conflicts.push({ id, kind: bt === undefined ? 'both-added' : mt === undefined ? 'standby-deleted, primary-edited' : tt === undefined ? 'standby-edited, primary-deleted' : 'both-edited' });
    }
    if (entry.mine.added.length || entry.mine.changed.length || entry.mine.removed.length || entry.conflicts.length) out.push(entry);
  }
  return out;
}
