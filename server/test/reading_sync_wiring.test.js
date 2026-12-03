import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CLIO_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'chlio-sync-'));
const { db } = await import('../db.js');
const { putBootstrap, getBootstrap } = await import('../bootstrap.js');
const { createScreeningService } = await import('../screening/service.js');

test('the real database wiring: a browser save syncs the reading list into the linked review', () => {
  const projects = [{ id: 'p1', name: 'Ereuna' }];
  const first = putBootstrap({ projects, readingList: [] }, getBootstrap().revision);
  const svc = createScreeningService(db);
  const rid = svc.createReview({ title: 'LR', projectId: 'p1' }).id;
  const saved = putBootstrap({ projects, readingList: [{ id: 'paper-1', projectId: 'p1', title: 'Added in the browser', status: 'to-read' }] }, first.revision);
  assert.equal(saved.ok, true);
  assert.equal(svc.getReview(rid).counts.identified, 1);
});
