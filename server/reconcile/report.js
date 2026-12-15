/**
 * The dry-run report: what a merge of the standby's local changes into the primary WOULD do. Writes nothing.
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { diffDatabases, diffState } from './diff.js';

const open = (file) => new Database(file, { readonly: true, fileMustExist: true });

function listFiles(dir) {
  if (!dir || !fs.existsSync(dir)) return null;
  const m = new Map();
  for (const f of fs.readdirSync(dir)) {
    const st = fs.statSync(path.join(dir, f));
    if (st.isFile()) m.set(f, st.size);
  }
  return m;
}

function loadState(db) {
  const row = db.prepare('SELECT payload, revision FROM app_state WHERE id = 1').get();
  let payload = {};
  try { payload = JSON.parse(row?.payload || '{}'); } catch { /* unreadable state counts as empty */ }
  return { payload, revision: row?.revision ?? null };
}

/** Uploaded files (the app's own PDF library) that exist only on the standby and would have to be copied over. */
function diffUploads(mineDir, theirsDir, baseDirOrNames) {
  const mine = listFiles(mineDir);
  if (!mine) return null;
  // the primary's uploads folder is not reachable from the standby (only its database is replicated), so the
  // standby compares against the file names it had at the last catch-up instead
  const theirs = theirsDir ? listFiles(theirsDir) : new Map();
  if (!theirs) return null;
  const base = Array.isArray(baseDirOrNames) ? new Map(baseDirOrNames.map((n) => [n, 0])) : listFiles(baseDirOrNames) || new Map();
  const onlyMine = [...mine].filter(([f]) => !theirs.has(f) && !base.has(f));
  return { toCopy: onlyMine.map(([name, bytes]) => ({ name, bytes })), bytes: onlyMine.reduce((n, [, b]) => n + b, 0) };
}

export function buildReport({ base, mine, theirs, mineUploads, theirsUploads, baseUploads }) {
  const b = open(base);
  const m = open(mine);
  const t = open(theirs);
  try {
    const { tables, dependents } = diffDatabases(b, m, t);
    const state = { base: loadState(b), mine: loadState(m), theirs: loadState(t) };
    const stateDiff = diffState(state.base.payload, state.mine.payload, state.theirs.payload);
    const files = diffUploads(mineUploads, theirsUploads, baseUploads);

    // app_state is compared item by item (stateDiff), so its single row is not counted as a row change as well
    const rowTables = tables.filter((x) => x.table !== 'app_state');
    const rowsToCarry = rowTables.reduce((n, x) => n + x.mine.added.length + x.mine.changed.length + x.mine.removed.length + x.collisions.length, 0);
    const stateItems = stateDiff.reduce((n, e) => n + (e.mine ? e.mine.added.length + e.mine.changed.length + e.mine.removed.length : 1), 0);
    const collisions = rowTables.reduce((n, x) => n + x.collisions.length, 0);
    const conflicts =
      rowTables.reduce((n, x) => n + x.conflicts.length, 0) +
      stateDiff.reduce((n, e) => n + (e.conflicts ? e.conflicts.length : e.conflict ? 1 : 0), 0);
    const filesToCopy = files?.toCopy.length || 0;

    let verdict;
    if (!rowsToCarry && !stateItems && !filesToCopy && !conflicts) verdict = 'CLEAN: the standby holds no changes the primary lacks.';
    else if (!conflicts) verdict = 'MERGEABLE: every standby change can be carried over without a decision from you.';
    else verdict = 'NEEDS DECISIONS: some rows were changed on both sides in different ways.';
    return {
      verdict,
      revisions: { base: state.base.revision, standby: state.mine.revision, primary: state.theirs.revision },
      totals: { rowsToCarry, stateItems, collisions, conflicts, filesToCopy },
      state: stateDiff,
      tables: rowTables.filter((x) => x.mine.added.length || x.mine.changed.length || x.mine.removed.length || x.collisions.length || x.conflicts.length || x.theirsOnly),
      dependents,
      files,
    };
  } finally {
    b.close(); m.close(); t.close();
  }
}

const list = (a, n = 8) => (a.length <= n ? a.join(', ') : `${a.slice(0, n).join(', ')} … (+${a.length - n})`);

export function renderMarkdown(r) {
  const L = [];
  L.push('# Failover reconcile: dry run (nothing was changed)', '', `**${r.verdict}**`, '');
  L.push(`State revision: base ${r.revisions.base}, standby ${r.revisions.standby}, primary ${r.revisions.primary}`, '');
  L.push(`Standby changes to carry over: ${r.totals.rowsToCarry} table rows, ${r.totals.stateItems} state items, ${r.totals.filesToCopy} files. ` +
    `Id collisions to re-number: ${r.totals.collisions}. Conflicts: ${r.totals.conflicts}.`, '');
  if (r.state.length) {
    L.push('## Synced app state (the JSON document)', '');
    for (const e of r.state) {
      if (e.kind === 'scalar') L.push(`- \`${e.key}\`: standby changed it${e.theirsChanged ? (e.conflict ? ', primary changed it differently (CONFLICT)' : ', primary made the same change') : ''}`);
      else {
        const parts = [];
        if (e.mine.added.length) parts.push(`+${e.mine.added.length} added (${list(e.mine.added, 4)})`);
        if (e.mine.changed.length) parts.push(`~${e.mine.changed.length} edited (${list(e.mine.changed, 4)})`);
        if (e.mine.removed.length) parts.push(`-${e.mine.removed.length} deleted (${list(e.mine.removed, 4)})`);
        if (e.conflicts.length) parts.push(`${e.conflicts.length} CONFLICT(S): ${e.conflicts.map((c) => `${c.id} [${c.kind}]`).join('; ')}`);
        L.push(`- \`${e.key}\`: ${parts.join(', ')}${e.theirsOnly ? `; primary changed ${e.theirsOnly} others` : ''}`);
      }
    }
    L.push('');
  }
  if (r.tables.length) {
    L.push('## Database tables', '', '| table | standby added | edited | deleted | id collisions | conflicts | primary-only changes |', '|---|---|---|---|---|---|---|');
    for (const x of r.tables) L.push(`| ${x.table} | ${x.mine.added.length} | ${x.mine.changed.length} | ${x.mine.removed.length} | ${x.collisions.length} | ${x.conflicts.length} | ${x.theirsOnly} |`);
    L.push('');
    for (const x of r.tables.filter((y) => y.conflicts.length)) L.push(`Conflicts in \`${x.table}\`: ${x.conflicts.slice(0, 10).map((c) => `${c.key} [${c.kind}]`).join('; ')}`);
  }
  if (r.dependents.length) {
    L.push('', '## Rows whose foreign key must be rewritten after re-numbering', '');
    for (const d of r.dependents) L.push(`- ${d.rows} row(s) of \`${d.table}.${d.column}\` point at a re-numbered \`${d.parent}\` row`);
  }
  if (r.files?.toCopy.length) {
    L.push('', '## Uploaded files only on the standby', '');
    for (const f of r.files.toCopy.slice(0, 20)) L.push(`- ${f.name} (${f.bytes} bytes)`);
  }
  return L.join('\n') + '\n';
}
