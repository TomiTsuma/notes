/**
 * Row-level fingerprints and row readers for the failover tooling (see docs/design/071226-*_failover_reconcile_design.md).
 *
 * "Meaningful" data = everything except what the app rewrites by itself without the user doing anything:
 *   - auth_sessions / auth_flows (sign-ins, sliding session expiry)
 *   - review_rank (derived from the keep/drop decisions, recomputable)
 *   - api_tokens.last_used_at, app_state.updated_at (touched on every request / save)
 * Without this, merely opening the standby in a browser would look like a local write.
 */
import crypto from 'node:crypto';

export const IGNORED_TABLES = new Set(['auth_sessions', 'auth_flows', 'review_rank']);
export const IGNORED_COLUMNS = { api_tokens: ['last_used_at'], app_state: ['updated_at'] };

const skipTable = (name) => name.startsWith('sqlite_') || name.startsWith('_litestream') || IGNORED_TABLES.has(name);

/** [{ name, cols (sorted, minus ignored), pk (ordered) }] for every compared table of one database. */
export function listTables(db) {
  const names = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((r) => r.name)
    .filter((n) => !skipTable(n));
  return names.map((name) => {
    const info = db.prepare(`PRAGMA table_info("${name}")`).all();
    const ignore = new Set(IGNORED_COLUMNS[name] || []);
    return {
      name,
      cols: info.map((c) => c.name).filter((c) => !ignore.has(c)).sort(),
      pk: info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name),
      autoincrement: /AUTOINCREMENT/i.test(db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(name)?.sql || ''),
    };
  });
}

const norm = (v) => (Buffer.isBuffer(v) ? `blob:${crypto.createHash('sha1').update(v).digest('hex')}` : v);

/** Map key -> { row, text } for one table. `cols` limits the compared columns (the ones common to all databases). */
export function readRows(db, table, cols) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table.name);
  const out = new Map();
  if (!exists) return out;
  const pk = table.pk.length ? table.pk : ['rowid'];
  const select = [...new Set([...cols, ...pk])].map((c) => (c === 'rowid' ? 'rowid AS rowid' : `"${c}"`)).join(', ');
  for (const r of db.prepare(`SELECT ${select} FROM "${table.name}"`).iterate()) {
    const key = JSON.stringify(pk.map((c) => r[c]));
    const row = {};
    for (const c of cols) row[c] = norm(r[c]);
    out.set(key, { row, text: JSON.stringify(cols.map((c) => row[c])) });
  }
  return out;
}

/** { table: { count, sha256 } } over the meaningful content; two databases with equal fingerprints hold the same data. */
export function fingerprint(db) {
  const result = {};
  for (const t of listTables(db)) {
    const rows = readRows(db, t, t.cols);
    const h = crypto.createHash('sha256');
    for (const key of [...rows.keys()].sort()) h.update(key).update('\u0000').update(rows.get(key).text).update('\u0001');
    result[t.name] = { count: rows.size, sha256: h.digest('hex') };
  }
  return result;
}

/** Names of the tables whose fingerprints differ (or exist on one side only). */
export function fingerprintDiff(a, b) {
  const names = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  return [...names].filter((n) => a?.[n]?.sha256 !== b?.[n]?.sha256).sort();
}
