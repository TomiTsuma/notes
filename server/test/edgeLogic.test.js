import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initSchema } from '../schema.js';
import { decide, applySnapshot } from '../reconcile/edgeLogic.js';

const base = { mode: 'follower', minosHealthy: true, outageSeen: false, dirty: false, stray: false, markerChanged: false };

test('decide: normal following', () => {
  assert.equal(decide(base), 'idle');
  assert.equal(decide({ ...base, markerChanged: true }), 'catchup');
  assert.equal(decide({ ...base, markerChanged: true, minosHealthy: false }), 'idle'); // never catch up while minos is down
});

test('decide: a local write promotes only if minos was seen down', () => {
  assert.equal(decide({ ...base, dirty: true, outageSeen: true, minosHealthy: false }), 'promote');
  assert.equal(decide({ ...base, dirty: true, outageSeen: true, minosHealthy: true }), 'promote'); // minos came back meanwhile
  assert.equal(decide({ ...base, dirty: true }), 'flag-stray'); // a write through the standby address, minos fine
  assert.equal(decide({ ...base, dirty: true, stray: true }), 'idle');
  assert.equal(decide({ ...base, dirty: true, markerChanged: true }), 'flag-stray'); // never catch up over local data
});

test('decide: once promoted it stays promoted and asks for a reconcile when minos is back', () => {
  assert.equal(decide({ ...base, mode: 'promoted', minosHealthy: false }), 'stay-promoted');
  assert.equal(decide({ ...base, mode: 'promoted', minosHealthy: true, markerChanged: true }), 'alert-reconcile');
});

function makeDb(file, title) {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  initSchema(db);
  db.prepare('INSERT INTO reviews (title) VALUES (?)').run(title);
  return db;
}

test('applySnapshot replaces the content of a database another connection has open, which keeps working', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-'));
  const live = path.join(dir, 'live.db');
  const snap = path.join(dir, 'snap.db');
  const app = makeDb(live, 'old standby data'); // the "app" connection stays open the whole time
  for (let i = 0; i < 200; i += 1) app.prepare('INSERT INTO review_records (review_id, title) VALUES (1, ?)').run(`r${i}`);
  const s = makeDb(snap, 'fresh from primary');
  s.prepare('INSERT INTO review_records (review_id, title) VALUES (1, ?)').run('only on primary');
  s.pragma('wal_checkpoint(TRUNCATE)');
  s.close();

  assert.equal(app.prepare('SELECT count(*) c FROM review_records').get().c, 200);
  await applySnapshot(live, snap);

  // the already-open connection sees the new content...
  assert.equal(app.prepare('SELECT title FROM reviews').get().title, 'fresh from primary');
  assert.equal(app.prepare('SELECT count(*) c FROM review_records').get().c, 1);
  // ...is still in WAL mode, still writable, and the file is sound
  assert.equal(app.pragma('journal_mode', { simple: true }), 'wal');
  app.prepare('INSERT INTO review_records (review_id, title) VALUES (1, ?)').run('written after the swap');
  assert.equal(app.pragma('integrity_check', { simple: true }), 'ok');
  app.close();
  const check = new Database(live, { readonly: true });
  assert.equal(check.prepare('SELECT count(*) c FROM review_records').get().c, 2);
  check.close();
});

test('applySnapshot refuses a corrupt snapshot and leaves the live database alone', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-'));
  const live = path.join(dir, 'live.db');
  const bad = path.join(dir, 'bad.db');
  const app = makeDb(live, 'keep me');
  fs.writeFileSync(bad, Buffer.alloc(8192, 7));
  await assert.rejects(() => applySnapshot(live, bad));
  assert.equal(app.prepare('SELECT title FROM reviews').get().title, 'keep me');
  app.close();
});
