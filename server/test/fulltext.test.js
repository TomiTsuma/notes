// Release 2 of docs/design/111226-050000_screening_export_fulltext_design.md. No network: HTTP is faked.
// Run in the node:20 image: cd server && npm test      (needs better-sqlite3 and unpdf)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import Database from 'better-sqlite3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { initSchema } from '../schema.js';
import { createStateStore } from '../stateStore.js';
import { createAuth, createGoogleClient, parseAllowedEmails } from '../auth.js';
import { createMcpHandler } from '../mcp/handler.js';
import { createScreeningService } from '../screening/service.js';
import { isPublicAddress, safeGet } from '../screening/fulltext/net.js';
import { resolveFullText } from '../screening/fulltext/resolve.js';
import { pdfPages, sectionsFromJats, sectionsFromPages, titleMatches } from '../screening/fulltext/extract.js';

// ------------------------------------------------------------------------------------------ fixtures
/** A minimal valid PDF: one text line per array entry, one page per array. */
function makePdf(pages) {
  const esc = (s) => s.replace(/[\\()]/g, '\\$&');
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const kids = [];
  for (const lines of pages) {
    const stream = `BT /F1 9 Tf 40 800 Td 12 TL ${lines.map((l) => `(${esc(l)}) Tj T*`).join(' ')} ET`;
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length} 0 R >>`);
    kids.push(`${objects.length} 0 R`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const at = pdf.length;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

const filler = (word, n = 20) => Array.from({ length: n }, (_, i) => `The ${word} paragraph line ${i} describes the study in ordinary running text`);
const TITLE = 'Pocket aware diffusion for ligand generation';
const PDF = makePdf([
  [TITLE, 'A. Author', 'Abstract', ...filler('abstract', 8), '1 Introduction', ...filler('introduction')],
  ['2 Methods', ...filler('method'), '2.1 Noise schedule', ...filler('schedule', 5)],
  ['3 Experiments', ...filler('experiment'), 'References', '[1] Somebody et al. A paper. 2020'],
]);
const JATS = `<?xml version="1.0"?><article><front><article-meta><contrib-group><name>Skip Me</name></contrib-group>
  <abstract><p>Short abstract &amp; summary.</p></abstract></article-meta></front>
  <body><sec sec-type="intro"><title>Introduction</title><p>${'Intro text. '.repeat(100)}<xref>1</xref></p></sec>
  <sec sec-type="methods"><title>Materials and methods</title><p>${'Method text. '.repeat(100)}</p>
    <sec><title>Model</title><p>Nested model detail &#x3b2;.</p></sec></sec>
  <sec><title>Results</title><p>${'Result text. '.repeat(100)}</p></sec></body>
  <back><ref-list><ref>REFERENCE TEXT</ref></ref-list></back></article>`;

const reply = (body, status = 200, url = '') => ({ status, url, body: Buffer.from(body), contentType: '' });

// ------------------------------------------------------------------------------------------ pure pieces
test('only public addresses are fetched', async () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.100.17', '100.79.34.33', '169.254.169.254', '0.0.0.0', '::1', 'fe80::1', 'fd7a:115c:a1e0::1', '::ffff:192.168.1.1', '64:ff9b::a00:1', '2002:c0a8:1::1']) {
    assert.equal(isPublicAddress(a), false, a);
  }
  for (const a of ['8.8.8.8', '151.101.1.42', '2606:4700::1111']) assert.equal(isPublicAddress(a), true, a);
  for (const url of ['http://127.0.0.1/x', 'http://[::1]/', 'http://localhost/', 'file:///etc/passwd', 'http://example.org:4191/', 'http://user:pw@example.org/', 'http://2130706433/']) {
    await assert.rejects(safeGet(url, { timeoutMs: 2000 }), url);
  }
});

test('JATS gives real sections, nested ones keep their kind, references are left out', () => {
  const s = sectionsFromJats(JATS);
  assert.deepEqual(s.map((x) => [x.title, x.kind]), [['Abstract', 'abstract'], ['Introduction', 'introduction'], ['Materials and methods', 'methods'], ['Model', 'methods'], ['Results', 'results']]);
  assert.equal(s[0].text, 'Short abstract & summary.');
  assert.match(s[3].text, /β/);
  assert.doesNotMatch(JSON.stringify(s), /REFERENCE TEXT|Skip Me/);
});

test('PDF pages become sections; a numbered subsection inherits its kind', async () => {
  const pages = await pdfPages(PDF);
  assert.equal(pages.length, 3);
  const s = sectionsFromPages(pages);
  assert.deepEqual(s.map((x) => [x.title, x.kind, x.page]), [
    ['(front matter)', 'abstract', 1], ['Abstract', 'abstract', 1], ['1 Introduction', 'introduction', 1], ['2 Methods', 'methods', 2],
    ['2.1 Noise schedule', 'methods', 2], ['3 Experiments', 'results', 3], ['References', 'references', 3],
  ]);
  assert.ok(titleMatches(TITLE, pages[0]));
  assert.ok(!titleMatches('Graph transformers for crystal structure prediction', pages[0]));
});

test('numbered lists and reference entries are not headings', () => {
  const s = sectionsFromPages([[
    '1 Introduction', 'text', '2 Experiments', 'text', '2.1 Setup', 'text',
    '2. Our model shows convincing performance', 'text', '2.2 Ablations of the sampler', 'text',
    '3 Conclusion', 'text', 'References', '6. Albergo, M. and Vanden-Eijnden, E. Building flows', 'text',
  ].join('\n')]);
  assert.deepEqual(s.map((x) => [x.title, x.kind]), [
    ['1 Introduction', 'introduction'], ['2 Experiments', 'results'], ['2.1 Setup', 'results'], ['2.2 Ablations of the sampler', 'results'],
    ['3 Conclusion', 'conclusion'], ['References', 'references'],
  ]);
});

test('resolver prefers structured text, then arXiv, and matches DOI-less records by exact title only', async () => {
  const get = async (url) => {
    if (url.includes('openalex')) return reply(JSON.stringify({ results: [{ title: 'Something else entirely', locations: [] }, { title: `${TITLE}.`, open_access: { oa_status: 'gold' }, best_oa_location: { pdf_url: 'https://pub.example/a.pdf', license: 'cc-by' }, locations: [{ landing_page_url: 'https://arxiv.org/abs/2401.00001' }] }] }));
    if (url.includes('europepmc')) return reply(JSON.stringify({ resultList: { result: [{ title: TITLE, pmcid: 'PMC1', isOpenAccess: 'Y', license: 'cc by' }] } }));
    throw new Error(`unexpected ${url}`);
  };
  const out = await resolveFullText({ title: TITLE }, get);
  assert.equal(out.oaStatus, 'gold');
  assert.deepEqual(out.candidates.map((c) => c.route), ['europepmc-xml', 'arxiv', 'europepmc', 'openalex']);
  const down = await resolveFullText({ title: TITLE, doi: '10.1/x' }, async () => { throw new Error('offline'); });
  assert.equal(down.lookupFailed, true);
});

// ------------------------------------------------------------------------------------------ service + MCP
let db, svc, server, client, uploads;
const web = new Map(); // url -> response, or an Error to throw
let plan = new Map(); // record title -> resolver output

before(async () => {
  uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'chlio-ft-'));
  db = new Database(':memory:');
  initSchema(db);
  svc = createScreeningService(db, {
    uploadsDir: uploads,
    get: async (url) => {
      const hit = web.get(url);
      if (!hit) return reply('gone', 404, url);
      if (hit instanceof Error) throw hit;
      return { ...hit, url };
    },
    resolve: async (rec) => plan.get(rec.title) || { oaStatus: 'closed', candidates: [], lookupFailed: false },
  });
  const store = createStateStore(db);
  const auth = createAuth({ db, google: createGoogleClient({ clientId: 'c', clientSecret: 's' }), allowedEmails: parseAllowedEmails('o@example.com'), publicUrl: 'https://chlio.test' });
  const app = express();
  app.post('/mcp', auth.tokenGate, express.json({ limit: '2mb' }), createMcpHandler({ store: { read: () => store.loadStatePayload() || {}, mutate: store.mutateState }, deps: { screening: svc } }));
  await new Promise((ok) => (server = app.listen(0, '127.0.0.1', ok)));
  client = new Client({ name: 'test', version: '1' });
  const { token } = auth.createAccessToken({ name: 't' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp?groups=screening`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  web.set('https://ok.example/paper.pdf', reply(PDF));
  web.set('https://ok.example/landing', reply('<html><meta name="citation_pdf_url" content="/paper.pdf"></html>'));
  web.set('https://ok.example/full', reply(JATS));
  web.set('https://ok.example/refused.pdf', reply('no', 403));
});
after(() => {
  server.close();
  fs.rmSync(uploads, { recursive: true, force: true });
});

const call = async (name, args) => {
  const res = await client.callTool({ name, arguments: args });
  return { error: !!res.isError, text: res.content.map((c) => c.text).join('\n') };
};
const cand = (url, route = 'openalex', kind = 'pdf') => ({ url, route, kind, license: 'cc-by' });
const found = (...candidates) => ({ oaStatus: 'gold', candidates, lookupFailed: false });

function seed(titles) {
  const rid = svc.createReview({ title: `R${Math.random()}` }).id;
  svc.addCriterion(rid, { kind: 'exclusion', text: 'Not about molecules' });
  const ids = svc.addRecords(rid, titles.map((title, i) => ({ title, doi: `10.2000/${rid}.${i}`, abstract: 'a' })), { database: 'Scopus' }).ids;
  svc.suggest(rid, ids.map((recordId) => ({ recordId, decision: 'keep', rationale: 'r' })));
  return { rid, ids };
}

test('retrieval stores text and PDF, falls through bad candidates, and logs what could not be had', async () => {
  const { rid, ids } = seed([TITLE, 'A second study that is paywalled', 'A third study the publisher refuses', 'A fourth study whose link is another paper']);
  plan = new Map([
    [TITLE, found(cand('https://ok.example/refused.pdf'), cand('https://ok.example/landing', 'publisher'))],
    ['A third study the publisher refuses', found(cand('https://ok.example/refused.pdf'))],
    ['A fourth study whose link is another paper', found(cand('https://ok.example/paper.pdf'))],
  ]);
  const out = await svc.retrieve(rid, ids);
  assert.deepEqual(out.map((o) => o.status), ['retrieved', 'paywalled', 'oa_not_found', 'oa_not_found']);
  assert.equal(out[0].route, 'publisher');
  assert.equal(out[0].pages, 3);
  assert.ok(fs.existsSync(path.join(uploads, `${out[0].fileId}.pdf`)));
  assert.match(out[2].note, /HTTP 403/);
  assert.match(out[3].note, /title not found/);
  assert.deepEqual(svc.pendingRetrieval(rid), []);
  assert.deepEqual(svc.pendingRetrieval(rid, { includeFailed: true }), ids.slice(1));
  // a status set by hand is left alone by later runs
  await svc.attach(rid, ids[1], { status: 'ill_requested' });
  assert.equal((await svc.retrieve(rid, [ids[1]]))[0].skipped, true);
  assert.deepEqual(svc.fulltextStats(rid).status, { retrieved: 1, ill_requested: 1, oa_not_found: 2 });
});

test('retrieval stops starting records when its time budget is spent', async () => {
  const { rid, ids } = seed(['First budget study', 'Second budget study']);
  plan = new Map();
  const out = await svc.retrieve(rid, ids, { budgetMs: -1 });
  assert.deepEqual(out.map((o) => o.status), [null, null]);
  assert.match(out[0].note, /call again/);
  assert.deepEqual(svc.pendingRetrieval(rid), ids);
});

test('an unreachable index records nothing, so a later run retries', async () => {
  const { rid, ids } = seed(['A study looked up while offline']);
  plan = new Map([['A study looked up while offline', { oaStatus: 'unknown', candidates: [], lookupFailed: true }]]);
  await svc.retrieve(rid, ids);
  assert.deepEqual(svc.pendingRetrieval(rid), ids);
});

test('MCP: get by section and page, next, and full-text decisions kept apart from everything else', async () => {
  const { rid, ids } = seed([TITLE, 'No copy of this one anywhere']);
  plan = new Map([[TITLE, found(cand('https://ok.example/paper.pdf', 'arxiv'))]]);
  assert.match((await call('screening_fulltext_resolve', { review_id: rid, record_ids: ids })).text, /retrieved.*arxiv/s);

  const methods = await call('screening_fulltext_get', { review_id: rid, record_id: ids[0], sections: ['methods'] });
  assert.match(methods.text, /2\.1 Noise schedule/);
  assert.match(methods.text, /schedule paragraph/);
  assert.doesNotMatch(methods.text, /introduction paragraph|experiment paragraph/);
  assert.match((await call('screening_fulltext_get', { review_id: rid, record_id: ids[0], pages: '3' })).text, /\[page 3\][\s\S]*experiment paragraph/);
  assert.match((await call('screening_fulltext_get', { review_id: rid, record_id: ids[0], max_chars: 500 })).text, /offset=500/);
  assert.match((await call('screening_fulltext_get', { review_id: rid, record_id: ids[0], sections: ['discussion'] })).text, /Not found: discussion/);
  assert.ok((await call('screening_fulltext_get', { review_id: rid, record_id: ids[1] })).error);

  assert.match((await call('screening_fulltext_next', { review_id: rid })).text, new RegExp(`id="${ids[0]}"`));
  const version = svc.getReview(rid).criteriaVersion;
  const sug = await call('screening_fulltext_suggest', {
    review_id: rid, criteria_version: version,
    suggestions: [{ record_id: ids[0], decision: 'drop', reason: 'E1', rationale: 'r' }, { record_id: ids[1], decision: 'keep', rationale: 'r' }],
  });
  assert.match(sug.text, /Saved 1/);
  assert.match(sug.text, /no full text/);
  const rec = svc.getRecord(ids[0]);
  assert.equal(rec.suggestion.decision, 'keep', "Claude's title/abstract decision is untouched");
  assert.equal(rec.ftDecision, null, "the researcher's full-text decision is untouched");
  assert.equal(rec.claudeFulltext.decision, 'drop');
  assert.match((await call('screening_fulltext_next', { review_id: rid })).text, /No unscreened/);
  svc.addCriterion(rid, { kind: 'exclusion', text: 'Review article' });
  assert.match((await call('screening_fulltext_next', { review_id: rid, only: 'stale' })).text, new RegExp(`id="${ids[0]}"`));

  const exp = svc.exportRecords(rid, { list: 'ai', view: 'keep', fields: ['id', 'fulltext_status', 'claude_fulltext_decision'] });
  assert.equal(exp.body.split('\n')[1], `${ids[0]}\tretrieved\tdrop`);
});

test('attach by URL warns on a title mismatch; PRISMA counts only what the researcher kept', async () => {
  const { rid, ids } = seed(['An attached study with an unrelated title', 'A kept study that cannot be had']);
  const attached = await call('screening_fulltext_attach', { review_id: rid, record_id: ids[0], url: 'https://ok.example/full' });
  assert.match(attached.text, /retrieved/);
  const pdf = await svc.attach(rid, ids[0], { url: 'https://ok.example/paper.pdf' });
  assert.match(pdf.note, /check this is the right paper/);
  assert.ok((await call('screening_fulltext_attach', { review_id: rid, record_id: ids[1], url: 'https://ok.example/missing' })).error);

  await svc.attach(rid, ids[1], { status: 'unavailable', by: 'researcher' });
  assert.equal(svc.prismaFlow(rid).eligibility.notRetrieved, 0, 'only the researcher\'s keeps are counted');
  svc.setDecision(ids[1], { decision: 'keep' });
  assert.equal(svc.prismaFlow(rid).eligibility.notRetrieved, 1);
  assert.match(svc.prismaDiagramSvg(rid), /Reports not retrieved \(n = 1\)/);
});

test('a PDF the researcher linked by hand can be read, and merging carries the text to the survivor', async () => {
  const { rid, ids } = seed([TITLE, 'The record that will survive a merge']);
  fs.writeFileSync(path.join(uploads, 'mine.pdf'), PDF);
  db.prepare("INSERT INTO file_blobs (file_id, mime_type, storage_path) VALUES (?, 'application/pdf', ?)").run(`mine-${rid}`, path.join(uploads, 'mine.pdf'));
  svc.setDecision(ids[0], { decision: 'keep' });
  svc.setPdf(ids[0], `mine-${rid}`);
  assert.equal(svc.getRecord(ids[0]).fulltext.status, 'retrieved');
  assert.match((await svc.getText(rid, ids[0], { sections: ['results'] })).text, /experiment paragraph/);
  svc.mergeRecords(rid, ids[1], ids[0]);
  assert.equal(svc.getRecord(ids[1]).fulltext.status, 'retrieved');
});
