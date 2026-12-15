import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initSchema } from '../schema.js';
import { buildMerged, mergeState } from '../reconcile/merge.js';

function trio() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-'));
  const f = (n) => path.join(dir, n);
  const db = new Database(f('base.db'));
  initSchema(db);
  db.prepare('UPDATE app_state SET payload = ?, revision = 5 WHERE id = 1').run(JSON.stringify({
    theme: 'dark',
    kanbanTasks: [{ id: 't1', title: 'one' }, { id: 't2', title: 'two' }, { id: 't3', title: 'three' }],
  }));
  db.prepare("INSERT INTO reviews (title) VALUES ('BiB')").run();
  for (const t of ['a', 'b', 'c']) db.prepare('INSERT INTO review_records (review_id, title) VALUES (1, ?)').run(t); // ids 1..3
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.close();
  fs.copyFileSync(f('base.db'), f('mine.db'));
  fs.copyFileSync(f('base.db'), f('theirs.db'));
  const open = (n) => new Database(f(n));
  const merge = (opts = {}) => buildMerged({ base: f('base.db'), mine: f('mine.db'), theirs: f('theirs.db'), out: f('out.db'), ...opts });
  const result = () => new Database(f('out.db'), { readonly: true });
  return { f, open, merge, result };
}
const editState = (db, fn) => {
  const s = JSON.parse(db.prepare('SELECT payload FROM app_state').get().payload);
  fn(s);
  db.prepare('UPDATE app_state SET payload = ?, revision = revision + 1').run(JSON.stringify(s));
};

test('independent changes on both sides are combined', async () => {
  const { open, merge, result } = trio();
  const mine = open('mine.db'); const theirs = open('theirs.db');
  mine.prepare("UPDATE review_records SET decision = 'keep' WHERE id = 2").run();
  mine.prepare('DELETE FROM review_records WHERE id = 3').run();
  mine.prepare("INSERT INTO review_records (review_id, title) VALUES (1, 'standby paper')").run(); // id 4
  theirs.prepare("UPDATE review_records SET decision = 'drop' WHERE id = 1").run();
  const r = await merge();
  assert.equal(r.ok, true);
  const o = result();
  const rows = Object.fromEntries(o.prepare('SELECT id, title, decision FROM review_records').all().map((x) => [x.id, x]));
  assert.equal(rows[1].decision, 'drop'); // the primary's edit survives
  assert.equal(rows[2].decision, 'keep'); // the standby's edit is carried
  assert.equal(rows[3], undefined); // the standby's deletion is carried
  assert.equal(rows[4].title, 'standby paper'); // the standby's new row keeps its id: no collision
  assert.equal(o.pragma('integrity_check', { simple: true }), 'ok');
});

test('id collision: the standby row gets a new id and its children follow', async () => {
  const { open, merge, result, f } = trio();
  const mine = open('mine.db'); const theirs = open('theirs.db');
  theirs.prepare("INSERT INTO review_records (review_id, title) VALUES (1, 'primary paper')").run(); // id 4
  theirs.prepare("INSERT INTO decision_log (record_id, decision) VALUES (4, 'drop')").run();
  mine.prepare("INSERT INTO review_records (review_id, title) VALUES (1, 'standby paper')").run(); // id 4, different row
  mine.prepare("INSERT INTO decision_log (record_id, decision) VALUES (4, 'keep')").run();
  mine.prepare("INSERT INTO review_tags (review_id, name) VALUES (1, 'important')").run(); // tag 1
  mine.prepare('INSERT INTO review_record_tags VALUES (4, 1)').run();
  const r = await merge();
  assert.equal(r.ok, true);
  assert.deepEqual(r.idMap.review_records, { 4: 5 });
  const o = result();
  const rec = Object.fromEntries(o.prepare('SELECT id, title FROM review_records').all().map((x) => [x.id, x.title]));
  assert.equal(rec[4], 'primary paper');
  assert.equal(rec[5], 'standby paper');
  const log = o.prepare('SELECT record_id, decision FROM decision_log ORDER BY id').all();
  assert.deepEqual(log, [{ record_id: 4, decision: 'drop' }, { record_id: 5, decision: 'keep' }]); // each points at its own paper
  assert.deepEqual(o.prepare('SELECT * FROM review_record_tags').all(), [{ record_id: 5, tag_id: 1 }]); // composite key rewritten
  // a row created after the merge must not reuse an id (the autoincrement counter moved past the re-numbered row)
  o.close();
  const w = new Database(f('out.db'));
  const id = w.prepare("INSERT INTO review_records (review_id, title) VALUES (1, 'created after the merge')").run().lastInsertRowid;
  assert.equal(Number(id), 6);
  w.close();
});

test('the same natural key added on both sides is joined, not duplicated', async () => {
  const { open, merge, result } = trio();
  const mine = open('mine.db'); const theirs = open('theirs.db');
  theirs.prepare("INSERT INTO review_tags (review_id, name) VALUES (1, 'zzz')").run(); // id 1
  theirs.prepare("INSERT INTO review_tags (review_id, name) VALUES (1, 'Important')").run(); // id 2
  mine.prepare("INSERT INTO review_tags (review_id, name) VALUES (1, 'important')").run(); // id 1 (collides), same name (NOCASE)
  mine.prepare('INSERT INTO review_record_tags VALUES (2, 1)').run(); // tagged record 2 with the standby's tag
  const r = await merge();
  assert.equal(r.ok, true);
  const o = result();
  assert.equal(o.prepare("SELECT COUNT(*) c FROM review_tags WHERE name = 'important'").get().c, 1);
  assert.deepEqual(o.prepare('SELECT * FROM review_record_tags').all(), [{ record_id: 2, tag_id: 2 }]); // joined onto the primary's tag
});

test('state document: items merged by id, edits beat deletions', async () => {
  const { open, merge, result } = trio();
  const mine = open('mine.db'); const theirs = open('theirs.db');
  editState(mine, (s) => { s.kanbanTasks.push({ id: 'tm', title: 'standby new' }); s.kanbanTasks[1].title = 'two (standby)'; s.kanbanTasks.splice(2, 1); s.theme = 'light'; });
  editState(theirs, (s) => { s.kanbanTasks.push({ id: 'tp', title: 'primary new' }); s.kanbanTasks[2].title = 'three (primary)'; });
  const r = await merge();
  assert.equal(r.ok, true);
  const o = result();
  const s = JSON.parse(o.prepare('SELECT payload FROM app_state').get().payload);
  const byId = Object.fromEntries(s.kanbanTasks.map((x) => [x.id, x.title]));
  assert.deepEqual(byId, { t1: 'one', t2: 'two (standby)', t3: 'three (primary)', tp: 'primary new', tm: 'standby new' }); // t3: standby deleted, primary edited -> edit kept
  assert.equal(s.theme, 'light');
  assert.equal(o.prepare('SELECT revision FROM app_state').get().revision, 7); // max(primary 6, standby 6) + 1
});

test('conflicts are refused by default and nothing is written', async () => {
  const { open, merge, f } = trio();
  const mine = open('mine.db'); const theirs = open('theirs.db');
  mine.prepare("UPDATE review_records SET decision = 'keep' WHERE id = 1").run();
  theirs.prepare("UPDATE review_records SET decision = 'drop' WHERE id = 1").run();
  editState(mine, (s) => { s.kanbanTasks[0].title = 'mine'; });
  editState(theirs, (s) => { s.kanbanTasks[0].title = 'theirs'; });
  const r = await merge();
  assert.equal(r.ok, false);
  assert.equal(r.refused, true);
  assert.ok(r.conflicts.some((c) => c.startsWith('review_records/')));
  assert.ok(r.conflicts.some((c) => c === 'state:kanbanTasks/t1'));
  assert.equal(fs.existsSync(f('out.db')), false);
});

test('conflicts: "standby" and "primary" pick a side, and say what they picked over', async () => {
  const a = trio();
  a.open('mine.db').prepare("UPDATE review_records SET decision = 'keep' WHERE id = 1").run();
  a.open('theirs.db').prepare("UPDATE review_records SET decision = 'drop' WHERE id = 1").run();
  const r1 = await a.merge({ conflicts: 'standby' });
  assert.equal(r1.ok, true);
  assert.equal(r1.conflicts.length, 1);
  assert.equal(a.result().prepare('SELECT decision FROM review_records WHERE id = 1').get().decision, 'keep');
  const b = trio();
  b.open('mine.db').prepare("UPDATE review_records SET decision = 'keep' WHERE id = 1").run();
  b.open('theirs.db').prepare("UPDATE review_records SET decision = 'drop' WHERE id = 1").run();
  await b.merge({ conflicts: 'primary' });
  assert.equal(b.result().prepare('SELECT decision FROM review_records WHERE id = 1').get().decision, 'drop');
});

test('uploaded files only on the standby are listed for copying', async () => {
  const { merge } = trio();
  const r = await merge({ baseUploads: ['old.pdf'], mineUploads: ['old.pdf', 'new.pdf'] });
  assert.deepEqual(r.uploadsToCopy, ['new.pdf']);
});

test('mergeState alone: scalars, maps and one-sided changes', () => {
  const base = { theme: 'dark', annotations: { d1: [1], d2: [2] }, projects: [{ id: 'p', n: 1 }] };
  const mine = { theme: 'dark', annotations: { d1: [1, 9], d2: [2] }, projects: [{ id: 'p', n: 1 }] };
  const theirs = { theme: 'light', annotations: { d1: [1], d2: [2, 8] }, projects: [{ id: 'p', n: 2 }] };
  const { merged, conflicts } = mergeState(base, mine, theirs);
  assert.deepEqual(conflicts, []);
  assert.equal(merged.theme, 'light');
  assert.deepEqual(merged.annotations, { d1: [1, 9], d2: [2, 8] });
  assert.deepEqual(merged.projects, [{ id: 'p', n: 2 }]);
});
