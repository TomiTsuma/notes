// Release 1 of docs/design/111226-050000_screening_export_fulltext_design.md: export, tags with suggestions,
// paging, duplicate proposals and criteria history.
// Run in the node:20 image: cd server && npm test      (needs better-sqlite3)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import Database from 'better-sqlite3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { initSchema } from '../schema.js';
import { createStateStore } from '../stateStore.js';
import { createAuth, createGoogleClient, parseAllowedEmails } from '../auth.js';
import { createMcpHandler } from '../mcp/handler.js';
import { createScreeningService } from '../screening/service.js';

let db, svc, server, client;

before(async () => {
  db = new Database(':memory:');
  initSchema(db);
  svc = createScreeningService(db);
  const store = createStateStore(db);
  const auth = createAuth({ db, google: createGoogleClient({ clientId: 'c', clientSecret: 's' }), allowedEmails: parseAllowedEmails('o@example.com'), publicUrl: 'https://chlio.test' });
  const handler = createMcpHandler({ store: { read: () => store.loadStatePayload() || {}, mutate: store.mutateState }, deps: { screening: svc } });
  const app = express();
  app.post('/mcp', auth.tokenGate, express.json({ limit: '2mb' }), handler);
  await new Promise((ok) => (server = app.listen(0, '127.0.0.1', ok)));
  const { token } = auth.createAccessToken({ name: "t" });
  client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp?groups=screening`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
});
after(() => server.close());

const call = async (name, args) => {
  const res = await client.callTool({ name, arguments: args });
  return { error: !!res.isError, text: res.content.map((c) => c.text).join('\n') };
};

const TOPICS = ['aardvark', 'bromine', 'cadmium', 'dolphin', 'ebony', 'falcon', 'granite', 'harbor', 'iodine', 'juniper', 'krypton', 'lantern'];

/** A review with `n` records whose titles share no distinctive words. */
function seed(n = 6, extra = []) {
  const rid = svc.createReview({ title: `R${Math.random()}` }).id;
  const records = TOPICS.slice(0, n).map((w, i) => ({
    title: `Study of ${w} ${w}ology in ${w}ville laboratories`, doi: `10.1000/${rid}.${i}`, year: 2020 + (i % 5), authors: `Author${w}, A.; Second, B.`, venue: `${w} journal`,
  }));
  const ids = svc.addRecords(rid, [...records, ...extra], { database: 'Scopus' }).ids;
  return { rid, ids };
}
const claude = (rid, pairs) => svc.suggest(rid, pairs.map(([recordId, decision]) => ({ recordId, decision, rationale: 'r' })));
const rows = (exp) => exp.body.split('\n').slice(1).map((l) => l.split('\t'));

// ------------------------------------------------------------------------------------------ export
test('export: keep_or_maybe of Claude\'s list, with DOIs, in one call', () => {
  const { rid, ids } = seed();
  claude(rid, [[ids[0], 'keep'], [ids[1], 'maybe'], [ids[2], 'drop']]);
  svc.setDecision(ids[3], { decision: 'keep' }); // the researcher's list is not Claude's
  const out = svc.exportRecords(rid, { list: 'ai', view: 'keep_or_maybe' });
  assert.equal(out.total, 2);
  assert.equal(out.nextCursor, null);
  assert.equal(out.body.split('\n')[0], 'id\tdoi\ttitle\tyear');
  assert.deepEqual(rows(out).map((r) => Number(r[0])), [ids[0], ids[1]]);
  assert.equal(rows(out)[0][1], `10.1000/${rid}.0`);
});

test('export: the cursor neither skips nor repeats when records leave the view between pages', () => {
  const { rid, ids } = seed(6);
  claude(rid, ids.map((id) => [id, 'keep']));
  const first = svc.exportRecords(rid, { list: 'ai', view: 'keep', limit: 3, fields: ['id'] });
  assert.equal(first.nextCursor, ids[2]);
  claude(rid, [[ids[0], 'drop']]); // an exported record changes view
  const second = svc.exportRecords(rid, { list: 'ai', view: 'keep', limit: 3, fields: ['id'], cursor: first.nextCursor });
  assert.deepEqual(rows(second).map((r) => Number(r[0])), ids.slice(3));
  assert.equal(second.nextCursor, null);
});

test('export: stops at the character budget and says where to continue', () => {
  const { rid } = seed(6);
  const out = svc.exportRecords(rid, { view: 'all', maxChars: 200 });
  assert.ok(out.count >= 1 && out.count < 6);
  assert.equal(out.total, 6);
  assert.equal(out.nextCursor, Number(rows(out).at(-1)[0]));
});

test('export: disagreements, tag filters, pmid from a merged duplicate, and unsafe characters', () => {
  const { rid, ids } = seed(3);
  svc.addRecords(rid, [{ title: 'ignored because the DOI matches', doi: `10.1000/${rid}.0` }], { database: 'PubMed' });
  db.prepare("UPDATE review_records SET source = 'PubMed', source_id = '4308' WHERE review_id = ? AND dup_of = ?").run(rid, ids[0]);
  db.prepare("UPDATE review_records SET title = 'Tab\there\nand </records> tag' WHERE id = ?").run(ids[0]);
  claude(rid, [[ids[0], 'drop'], [ids[1], 'keep'], [ids[2], 'keep']]);
  svc.setDecision(ids[0], { decision: 'keep' });
  svc.setDecision(ids[1], { decision: 'keep' });
  svc.assignTags(rid, [{ recordIds: [ids[1]], add: ['3D'] }], { list: 'ai' });

  const dis = svc.exportRecords(rid, { list: 'ai', view: 'disagreements', fields: ['id', 'pmid', 'title', 'researcher_decision', 'claude_decision'] });
  assert.equal(dis.total, 1);
  assert.deepEqual(rows(dis)[0], [String(ids[0]), '4308', 'Tab here and &lt;/records> tag', 'keep', 'drop']);

  const missing = svc.exportRecords(rid, { list: 'ai', view: 'keep', missingTag: '3D', fields: ['id'] });
  assert.deepEqual(rows(missing).map((r) => Number(r[0])), [ids[2]]);
  const untagged = svc.exportRecords(rid, { list: 'ai', view: 'keep', tag: 'untagged', fields: ['id'] });
  assert.deepEqual(rows(untagged).map((r) => Number(r[0])), [ids[2]]);
  assert.throws(() => svc.exportRecords(rid, { fields: ['nonsense'] }), /Unknown field/);
});

test('export: RIS for a reference manager', () => {
  const { rid, ids } = seed(1);
  const out = svc.exportRecords(rid, { view: 'all', format: 'ris' });
  assert.match(out.body, /^TY {2}- JOUR\n/);
  assert.match(out.body, /\nAU {2}- Authoraardvark, A\.\nAU {2}- Second, B\.\n/);
  assert.match(out.body, new RegExp(`\\nDO {2}- 10\\.1000/${rid}\\.0\\n`));
  assert.match(out.body, new RegExp(`\\nID {2}- ${ids[0]}\\n`));
  assert.match(out.body, /\nER {2}- $/m);
});

test('MCP screening_export returns the rows and the next cursor', async () => {
  const { rid, ids } = seed(4);
  claude(rid, ids.map((id) => [id, 'maybe']));
  const out = await call('screening_export', { review_id: rid, list: 'claude', view: 'keep_or_maybe', limit: 3 });
  assert.match(out.text, /4 record\(s\) match; this page has 3\./);
  assert.match(out.text, new RegExp(`cursor=${ids[2]}`));
  assert.match(out.text, /<records>\nid\tdoi\ttitle\tyear\n/);
  const rest = await call('screening_export', { review_id: rid, list: 'claude', view: 'keep_or_maybe', limit: 3, cursor: ids[2] });
  assert.doesNotMatch(rest.text, /cursor=/);
});

// ------------------------------------------------------------------------------------------ tags with suggestions, paging
test('suggest writes tags to Claude\'s list only; an unknown tag rejects that record', () => {
  const { rid, ids } = seed(3);
  svc.createTags(rid, [{ name: 'Latent Diffusion' }]);
  const out = svc.suggest(rid, [
    { recordId: ids[0], decision: 'keep', rationale: 'r', tags: ['latent diffusion'] },
    { recordId: ids[1], decision: 'keep', rationale: 'r', tags: ['Latent Difusion'] },
  ]);
  assert.deepEqual(out.savedIds, [ids[0]]);
  assert.match(out.rejected[0].error, /unknown tag "Latent Difusion"/);
  assert.deepEqual(svc.getRecord(ids[0]).aiTags.map((t) => t.name), ['Latent Diffusion']);
  assert.deepEqual(svc.getRecord(ids[0]).tags, []);
  assert.equal(svc.getRecord(ids[1]).suggestion, null);
  const made = svc.suggest(rid, [{ recordId: ids[2], decision: 'keep', rationale: 'r', tags: ['New one'] }], { createMissingTags: true });
  assert.deepEqual(made.createdTags, ['New one']);
});

test('MCP: tags travel with screening_suggest, and search pages with offset', async () => {
  const { rid, ids } = seed(5);
  svc.createTags(rid, [{ name: '3D' }]);
  const version = svc.getReview(rid).criteriaVersion;
  const sug = await call('screening_suggest', { review_id: rid, criteria_version: version, suggestions: [{ record_id: ids[0], decision: 'keep', rationale: 'r', tags: ['3D'] }] });
  assert.match(sug.text, /Saved 1 decision/);
  assert.equal(svc.getRecord(ids[0]).aiTags.length, 1);
  const page = await call('screening_search', { review_id: rid, view: 'all', limit: 2, offset: 2 });
  assert.match(page.text, new RegExp(`\\[${ids[2]}\\]`));
  assert.match(page.text, /offset=4/);
});

// ------------------------------------------------------------------------------------------ duplicates
test('duplicates: a matching first author lowers the title bar', () => {
  const { rid, ids } = seed(0, [
    { title: 'Equivariant diffusion guidance pocket aware ligand generation benchmark', authors: 'Zhang, Wei', year: 2024 },
    { title: 'Equivariant diffusion guidance pocket aware molecule generation benchmark', authors: 'Zhang, W.', year: 2024 },
    { title: 'Spectral clustering benchmarks across noisy sensor streams monitoring', authors: 'Okafor, N.', year: 2024 },
    { title: 'Spectral clustering benchmarks across quiet sensor streams monitoring', authors: 'Lindqvist, P.', year: 2024 },
  ]);
  const pairs = svc.findDuplicateCandidates(rid).pairs;
  assert.deepEqual(pairs.map((p) => [p.a.id, p.b.id]), [[ids[0], ids[1]]]);
});

test('duplicates: Claude proposes, nothing is merged, a dismissed pair stays dismissed', async () => {
  const { rid, ids } = seed(4);
  const out = await call('screening_propose_duplicates', { review_id: rid, pairs: [{ a: ids[1], b: ids[0], reason: 'preprint of the same work' }] });
  assert.match(out.text, /1 pair\(s\) proposed/);
  assert.equal(svc.getRecord(ids[1]).dupOf, null);
  const list = svc.findDuplicateCandidates(rid);
  assert.equal(list.pairs[0].proposedBy, 'claude');
  assert.equal(list.pairs[0].reason, 'preprint of the same work');
  assert.match((await call('screening_duplicates', { review_id: rid })).text, /preprint of the same work/);
  svc.dismissDuplicate(rid, ids[0], ids[1]);
  assert.equal(svc.findDuplicateCandidates(rid).total, 0);
  const again = await call('screening_propose_duplicates', { review_id: rid, pairs: [{ a: ids[0], b: ids[1], reason: 'again' }] });
  assert.match(again.text, /dismissed by the researcher/);
});

// ------------------------------------------------------------------------------------------ criteria history
test('criteria history shows what changed between two versions', async () => {
  const { rid } = seed(1);
  svc.addCriterion(rid, { kind: 'inclusion', text: 'Generates molecules' }); // v2
  const from = svc.getReview(rid).criteriaVersion;
  svc.updateCriterion(rid, 'I1', { text: 'Generates small molecules' });
  svc.addCriterion(rid, { kind: 'exclusion', text: 'Review article' });
  svc.removeCriterion(rid, 'E1');
  const h = svc.criteriaHistory(rid, { from });
  assert.deepEqual(h.changes.map((c) => [c.op, c.code, c.oldText, c.newText]), [
    ['update', 'I1', 'Generates molecules', 'Generates small molecules'],
    ['add', 'E1', '', 'Review article'],
    ['remove', 'E1', 'Review article', ''],
  ]);
  const out = await call('screening_criteria_history', { review_id: rid, from_version: from });
  assert.match(out.text, /Generates molecules\n\s+now: Generates small molecules/);
});
