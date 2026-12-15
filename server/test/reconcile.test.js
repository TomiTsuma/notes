import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initSchema } from '../schema.js';
import { fingerprint, fingerprintDiff } from '../reconcile/fingerprint.js';
import { buildReport, renderMarkdown } from '../reconcile/report.js';

/** base.db with some content, plus mine.db / theirs.db as byte-identical copies of it. */
function trio() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-'));
  const f = (n) => path.join(dir, n);
  const db = new Database(f('base.db'));
  initSchema(db);
  db.prepare("UPDATE app_state SET payload = ?, revision = 5 WHERE id = 1").run(JSON.stringify({
    theme: 'dark',
    kanbanTasks: [{ id: 't1', title: 'one' }, { id: 't2', title: 'two' }],
    projects: [{ id: 'p1', name: 'Ereuna' }],
  }));
  db.prepare("INSERT INTO reviews (title) VALUES ('BiB')").run(); // id 1
  for (const t of ['a', 'b', 'c']) db.prepare("INSERT INTO review_records (review_id, title) VALUES (1, ?)").run(t); // ids 1..3
  db.prepare("INSERT INTO auth_sessions VALUES ('h','e@x',null,null,1,1,9999999999)").run();
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.close();
  fs.copyFileSync(f('base.db'), f('mine.db'));
  fs.copyFileSync(f('base.db'), f('theirs.db'));
  const open = (n) => new Database(f(n));
  return { dir, f, open, report: (extra = {}) => buildReport({ base: f('base.db'), mine: f('mine.db'), theirs: f('theirs.db'), ...extra }) };
}

test('identical databases: clean report, equal fingerprints', () => {
  const { report, open } = trio();
  const r = report();
  assert.match(r.verdict, /^CLEAN/);
  assert.deepEqual(r.totals, { rowsToCarry: 0, stateItems: 0, collisions: 0, conflicts: 0, filesToCopy: 0 });
  const a = open('base.db'); const b = open('mine.db');
  assert.deepEqual(fingerprintDiff(fingerprint(a), fingerprint(b)), []);
});

test('writes the app makes by itself do not count as local changes', () => {
  const { open } = trio();
  const base = open('base.db'); const mine = open('mine.db');
  const before = fingerprint(base);
  mine.prepare("UPDATE auth_sessions SET last_seen_at = 99, expires_at = 12345678901").run();
  mine.prepare("INSERT INTO auth_sessions VALUES ('h2','x@y',null,null,2,2,9999999999)").run();
  mine.prepare("INSERT INTO auth_flows VALUES ('s','v','n','/',1)").run();
  mine.prepare("UPDATE app_state SET updated_at = '2030-01-01 00:00:00'").run();
  assert.deepEqual(fingerprintDiff(before, fingerprint(mine)), []);
  // a real write is seen
  mine.prepare("UPDATE reviews SET title = 'changed'").run();
  assert.deepEqual(fingerprintDiff(before, fingerprint(mine)), ['reviews']);
});

test('standby-only edits are mergeable and listed', () => {
  const { report, open } = trio();
  const mine = open('mine.db');
  mine.prepare("UPDATE review_records SET decision = 'keep' WHERE id = 2").run();
  mine.prepare("INSERT INTO review_records (review_id, title) VALUES (1, 'new on standby')").run(); // id 4
  mine.prepare("DELETE FROM review_records WHERE id = 3").run();
  const r = report();
  assert.match(r.verdict, /^MERGEABLE/);
  const t = r.tables.find((x) => x.table === 'review_records');
  assert.equal(t.mine.changed.length, 1);
  assert.equal(t.mine.added.length, 1);
  assert.equal(t.mine.removed.length, 1);
  assert.equal(r.totals.conflicts, 0);
});

test('primary-only changes need nothing from the standby', () => {
  const { report, open } = trio();
  open('theirs.db').prepare("UPDATE review_records SET decision = 'drop' WHERE id = 1").run();
  const r = report();
  assert.match(r.verdict, /^CLEAN/);
  assert.equal(r.tables.find((x) => x.table === 'review_records').theirsOnly, 1);
});

test('both sides adding a row get the same autoincrement id: collision, with the child rows that must follow', () => {
  const { report, open } = trio();
  const mine = open('mine.db'); const theirs = open('theirs.db');
  mine.prepare("INSERT INTO review_records (review_id, title) VALUES (1, 'standby paper')").run(); // id 4
  theirs.prepare("INSERT INTO review_records (review_id, title) VALUES (1, 'primary paper')").run(); // id 4, different
  mine.prepare("INSERT INTO decision_log (record_id, decision) VALUES (4, 'keep')").run(); // points at the standby's id 4
  mine.prepare("INSERT INTO review_tags (review_id, name) VALUES (1, 't')").run(); // new tag id 1, no collision
  mine.prepare("INSERT INTO review_record_tags VALUES (4, 1)").run();
  const r = report();
  assert.equal(r.totals.collisions, 1);
  assert.equal(r.totals.conflicts, 0); // a collision is re-numbered, not a conflict
  assert.match(r.verdict, /^MERGEABLE/);
  const dep = (tbl, col) => r.dependents.find((d) => d.table === tbl && d.column === col);
  assert.equal(dep('decision_log', 'record_id').rows, 1);
  assert.equal(dep('review_record_tags', 'record_id').rows, 1);
  assert.ok(renderMarkdown(r).includes('must be rewritten'));
});

test('both sides editing or deleting the same row are conflicts', () => {
  const { report, open } = trio();
  const mine = open('mine.db'); const theirs = open('theirs.db');
  mine.prepare("UPDATE review_records SET decision = 'keep' WHERE id = 1").run();
  theirs.prepare("UPDATE review_records SET decision = 'drop' WHERE id = 1").run();
  mine.prepare("DELETE FROM review_records WHERE id = 2").run();
  theirs.prepare("UPDATE review_records SET notes = 'n' WHERE id = 2").run();
  mine.prepare("UPDATE review_records SET decision = 'maybe' WHERE id = 3").run();
  theirs.prepare("UPDATE review_records SET decision = 'maybe' WHERE id = 3").run(); // same change on both: converged
  const r = report();
  assert.match(r.verdict, /^NEEDS DECISIONS/);
  const t = r.tables.find((x) => x.table === 'review_records');
  assert.deepEqual(t.conflicts.map((c) => c.kind).sort(), ['both-edited', 'standby-deleted, primary-edited']);
  assert.equal(t.converged, 1);
});

test('app state is compared item by item', () => {
  const { report, open } = trio();
  const edit = (db, fn) => {
    const s = JSON.parse(db.prepare('SELECT payload FROM app_state').get().payload);
    fn(s);
    db.prepare('UPDATE app_state SET payload = ?, revision = revision + 1').run(JSON.stringify(s));
  };
  const mine = open('mine.db'); const theirs = open('theirs.db');
  edit(mine, (s) => { s.kanbanTasks.push({ id: 't3', title: 'standby task' }); s.kanbanTasks[0].title = 'one (standby)'; s.theme = 'light'; });
  edit(theirs, (s) => { s.kanbanTasks.push({ id: 't4', title: 'primary task' }); s.kanbanTasks[0].title = 'one (primary)'; });
  const r = report();
  const k = r.state.find((e) => e.key === 'kanbanTasks');
  assert.deepEqual(k.mine.added, ['t3']);
  assert.deepEqual(k.conflicts, [{ id: 't1', kind: 'both-edited' }]);
  assert.equal(k.theirsOnly, 1); // t4
  assert.equal(r.state.find((e) => e.key === 'theme').kind, 'scalar');
  assert.equal(r.revisions.base, 5);
  assert.equal(r.revisions.standby, 6);
  assert.match(r.verdict, /^NEEDS DECISIONS/);
});

test('uploaded files that exist only on the standby are listed', () => {
  const { report, dir } = trio();
  const [m, t, b] = ['m', 't', 'b'].map((n) => { const d = path.join(dir, n); fs.mkdirSync(d); return d; });
  fs.writeFileSync(path.join(b, 'old.pdf'), 'x'); fs.writeFileSync(path.join(t, 'old.pdf'), 'x'); fs.writeFileSync(path.join(m, 'old.pdf'), 'x');
  fs.writeFileSync(path.join(m, 'new.pdf'), 'abcd');
  const r = report({ mineUploads: m, theirsUploads: t, baseUploads: b });
  assert.deepEqual(r.files.toCopy, [{ name: 'new.pdf', bytes: 4 }]);
  assert.match(r.verdict, /^MERGEABLE/);
});
