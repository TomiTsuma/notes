import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { initSchema } from '../schema.js';
import { createStateStore } from '../stateStore.js';
import { createScreeningService } from '../screening/service.js';

const paper = (id, title, extra = {}) => ({ id, projectId: 'p1', title, authors: 'Doe, J', year: 2025, status: 'to-read', addedAt: '2026-01-01', ...extra });

function setup(readingList = []) {
  const db = new Database(':memory:');
  initSchema(db);
  const svc = createScreeningService(db);
  const store = createStateStore(db, { onSave: (s) => svc.syncReadingLists(s) });
  store.saveStatePayload({ projects: [{ id: 'p1', name: 'Ereuna' }, { id: 'p2', name: 'Other' }], readingList });
  return { db, svc, store };
}
const titles = (svc, rid) => svc.listRecords(rid, { view: 'all' }).records.map((r) => r.title).sort();

test('linking syncs the list now, and later saves keep the review in step', () => {
  const { svc, store } = setup([
    paper('a', 'Graph transformers for molecule generation', { arxivId: '2512.02667', url: 'javascript:alert(1)' }),
    paper('x', 'A paper on another project entirely', { projectId: 'p2' }),
  ]);
  const rid = svc.createReview({ title: 'LR', projectId: 'ereuna' }).id;
  assert.equal(svc.getReview(rid).projectId, 'p1', 'a project name resolves to its id');
  assert.deepEqual(titles(svc, rid), ['Graph transformers for molecule generation']);
  assert.equal(svc.listRecords(rid, {}).records[0].url, 'https://arxiv.org/abs/2512.02667', 'only http(s) links are kept');

  store.mutateState((s) => { s.readingList.push(paper('b', 'Diffusion models for small molecule design')); });
  assert.equal(titles(svc, rid).length, 2);
  const [search, ...rest] = svc.listSearches(rid);
  assert.equal(rest.length, 0, 'one search per linked project');
  assert.deepEqual([search.database, search.retrieved, search.method, search.via], ['Reading list: Ereuna', 2, 'other', 'sync']);

  // saving again changes nothing
  store.mutateState(() => {});
  assert.equal(svc.getReview(rid).counts.identified, 2);
  assert.deepEqual(svc.getReview(rid).reading, { projectName: 'Ereuna', onList: 2, synced: 2, noLongerOnList: 0 });
});

test('edits update undecided records, only fill blanks once decided, and removal keeps the record', () => {
  const { svc, store } = setup([paper('a', 'Graph transformers for molecule generation')]);
  const rid = svc.createReview({ title: 'LR' }).id;
  svc.linkProject(rid, 'p1');
  const id = svc.listRecords(rid, {}).records[0].id;

  store.mutateState((s) => { s.readingList[0].venue = 'ICML'; });
  assert.equal(svc.getRecord(id).venue, 'ICML');
  svc.setDecision(id, { decision: 'keep' });
  store.mutateState((s) => { Object.assign(s.readingList[0], { title: 'A different title', abstract: 'Now with an abstract.' }); });
  assert.equal(svc.getRecord(id).title, 'Graph transformers for molecule generation');
  assert.equal(svc.getRecord(id).abstract, 'Now with an abstract.');

  store.mutateState((s) => { s.readingList = []; });
  assert.equal(svc.getRecord(id).decision, 'keep');
  assert.equal(svc.getReview(rid).reading.noLongerOnList, 1);
  store.mutateState((s) => { s.readingList = [paper('a', 'Graph transformers for molecule generation')]; });
  assert.equal(svc.getReview(rid).counts.identified, 1, 're-adding does not import it twice');
});

test('a paper already found by a database search is merged as a duplicate; unlinking stops the sync', () => {
  const { svc, store } = setup();
  const rid = svc.createReview({ title: 'LR' }).id;
  svc.importFile(rid, { filename: 'a.csv', text: 'Title,Year\nDiffusion models for small molecule design,2025\n', database: 'Scopus' });
  svc.linkProject(rid, 'p1');
  store.mutateState((s) => { s.readingList.push(paper('b', 'Diffusion models for small molecule design')); });
  assert.equal(svc.getReview(rid).counts.duplicates, 1);

  svc.updateReview(rid, { projectId: null });
  store.mutateState((s) => { s.readingList.push(paper('c', 'Another paper added after unlinking')); });
  assert.equal(svc.getReview(rid).counts.identified, 2);
  assert.equal(svc.getReview(rid).reading, null);
  assert.throws(() => svc.linkProject(rid, 'nope'), /No project "nope". Projects: Ereuna \[p1\]/);
  assert.throws(() => svc.createReview({ title: 'Bad', projectId: 'nope' }), /No project/);
  assert.equal(svc.listReviews().length, 1, 'nothing half-created');
});

test('a failing sync never blocks saving the app state', () => {
  const { db, svc, store } = setup();
  const rid = svc.createReview({ title: 'LR', projectId: 'p1' }).id;
  db.exec('DROP TABLE review_reading_links');
  const original = console.error;
  console.error = () => {};
  try {
    store.mutateState((s) => { s.readingList.push(paper('a', 'Saved even though the sync broke')); });
  } finally {
    console.error = original;
  }
  assert.equal(store.loadStatePayload().readingList.length, 1);
  assert.ok(rid);
});

test('tag lists and bulk assignment are atomic and stay inside the review', () => {
  const { svc } = setup([paper('a', 'Graph transformers for molecule generation'), paper('b', 'Diffusion models for small molecule design')]);
  const rid = svc.createReview({ title: 'LR', projectId: 'p1' }).id;
  const other = svc.createReview({ title: 'Other LR', projectId: 'p1' }).id;
  const [r1, r2] = svc.listRecords(rid, {}).records.map((r) => r.id);
  const foreign = svc.listRecords(other, {}).records[0].id;

  assert.deepEqual(svc.createTags(rid, [{ name: 'Diffusion' }, { name: '2024' }, { name: 'diffusion' }]), { created: ['Diffusion', '2024'], existing: ['Diffusion'] });
  const out = svc.assignTags(rid, [{ recordIds: [r1, r2], add: ['diffusion'] }, { recordIds: [r2], add: ['2024', 'benchmark'] }]);
  assert.deepEqual(out, { records: 2, added: 4, removed: 0, created: ['benchmark'] });
  assert.deepEqual(svc.getRecord(r2).tags.map((t) => t.name), ['2024', 'benchmark', 'Diffusion']);

  assert.throws(() => svc.assignTags(rid, [{ recordIds: [r1], add: ['new one'] }, { recordIds: [foreign], add: ['Diffusion'] }]), /not in review/);
  assert.throws(() => svc.assignTags(rid, [{ recordIds: [r1], add: ['typo'] }], { createMissing: false }), /No tag "typo"/);
  assert.deepEqual(svc.getReview(rid).tags.map((t) => t.name).sort(), ['2024', 'Diffusion', 'benchmark'], 'rolled back');
  assert.equal(svc.assignTags(rid, [{ recordIds: [r2], remove: ['benchmark'] }]).removed, 1);
});
