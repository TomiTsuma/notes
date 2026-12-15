import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import express from 'express';
import Database from 'better-sqlite3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { initSchema } from '../schema.js';
import { createStateStore } from '../stateStore.js';
import { createAuth, createGoogleClient, parseAllowedEmails } from '../auth.js';
import { createMcpHandler } from '../mcp/handler.js';
import { createWritingService } from '../writing/service.js';
import { createWritingRouter } from '../writing/routes.js';
import { parseDocxTemplate } from '../writing/docxTemplate.js';

let db, svc, store, auth, server, base;
before(async () => {
  db = new Database(':memory:');
  initSchema(db);
  svc = createWritingService(db);
  store = createStateStore(db);
  store.saveStatePayload({ readingList: [{ id: 'paper-1', projectId: 'p1', title: 'Equivariant diffusion for molecule generation', authors: 'Hoogeboom, E; Satorras, V', year: 2022, doi: '10.1/x' }] });
  auth = createAuth({ db, google: createGoogleClient({ clientId: 'c', clientSecret: 's' }), allowedEmails: parseAllowedEmails('o@example.com'), publicUrl: 'https://chlio.test' });
  const handler = createMcpHandler({ store: { read: () => store.loadStatePayload() || {}, mutate: store.mutateState }, deps: { writing: svc } });
  const app = express();
  app.post('/mcp', auth.tokenGate, express.json({ limit: '2mb' }), handler);
  app.use('/api', createWritingRouter(svc));
  await new Promise((ok) => (server = app.listen(0, '127.0.0.1', ok)));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function connect(token, query = '?groups=writing') {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp${query}`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}
const rw = () => auth.createAccessToken({ name: 'claude-desktop' }).token;
const ro = () => auth.createAccessToken({ name: 'ro', scope: 'read' }).token;
const text = (r) => r.content.map((c) => c.text).join('\n');
const call = (c, name, args = {}) => c.callTool({ name, arguments: args });

/** A tiny but real .docx, built with deflate so the zip reader's compressed path is exercised. */
function makeDocx(paragraphs) {
  const p = ([style, t]) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r><w:t>${t}</w:t></w:r></w:p>`;
  const files = {
    'word/document.xml': `<w:document><w:body>${paragraphs.map(p).join('')}</w:body></w:document>`,
    'word/styles.xml': '<w:styles><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style></w:styles>',
  };
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = zlib.deflateRawSync(Buffer.from(content));
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(content.length, 22); local.writeUInt16LE(nameBuf.length, 26);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(8, 10); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(content.length, 24); cd.writeUInt16LE(nameBuf.length, 28); cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);
    parts.push(local, nameBuf, data);
    offset += 30 + nameBuf.length + data.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(2, 8); eocd.writeUInt16LE(2, 10); eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cdBuf, eocd]);
}

test('template import: headings become sections, guidance is kept, placeholders and tables are skipped', () => {
  const buf = makeDocx([
    ['Title', 'Paper title'], ['Heading1', 'Introduction'], [null, 'Set the context &amp; state the gap.'], [null, 'Body text.'],
    ['Heading2', 'Background'], ['Heading1', 'Section heading (level 1)'], [null, 'Placeholder text'], ['Heading1', 'Methods'], ['TableText', 'Method (unit)'],
  ]);
  const r = parseDocxTemplate(buf);
  assert.equal(r.title, 'Paper title');
  assert.deepEqual(r.tree.map((s) => s.title), ['Introduction', 'Methods']);
  assert.equal(r.tree[0].guidance, 'Set the context & state the gap.');
  assert.deepEqual(r.tree[0].children.map((c) => c.title), ['Background']);
  assert.throws(() => parseDocxTemplate(Buffer.from('not a zip file at all, just text')), /not a Word file/);
  assert.throws(() => parseDocxTemplate(makeDocx([[null, 'no headings']])), /No headings/);
});

test('the real BiB journal template is available as a built-in and keeps its guidance', () => {
  const bib = svc.listTemplates().find((t) => t.id === 'bib');
  assert.ok(bib);
  const d = svc.createDoc({ title: 'T', template: 'bib' });
  const titles = d.sections.map((s) => s.title);
  assert.ok(['Abstract', 'Introduction', 'References'].every((t) => titles.includes(t)));
  assert.match(d.sections.find((s) => s.title === 'Abstract').guidance, /stand-alone abstract/);
  assert.equal(d.venue, 'Briefings in Bioinformatics');
});

test('importing a Word template through REST makes it selectable', async () => {
  const res = await fetch(`${base}/api/writing/templates`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ filename: 'my.dotx', base64: makeDocx([['Heading1', 'Abstract'], ['Heading1', 'Findings']]).toString('base64') }) });
  const t = await res.json();
  assert.equal(res.status, 201);
  assert.deepEqual([t.name, t.sections], ['my', 2]);
  assert.equal(svc.createDoc({ title: 'From import', template: t.id }).counts.sections, 2);
  const bad = await fetch(`${base}/api/writing/templates`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ filename: 'x.doc', base64: Buffer.from('legacy').toString('base64') }) });
  assert.equal(bad.status, 400);
});

test('MCP: writing is opt-in, read-only tokens only read, schema stays small', async () => {
  assert.ok(!(await (await connect(rw(), '')).listTools()).tools.some((t) => t.name.startsWith('writing_')));
  const tools = (await (await connect(rw())).listTools()).tools;
  assert.deepEqual(tools.map((t) => t.name).sort(), ['writing_check', 'writing_create', 'writing_docs', 'writing_edit', 'writing_export', 'writing_get', 'writing_plan', 'writing_templates']);
  assert.ok(JSON.stringify(tools).length / 4 < 5500, `schema is ~${Math.round(JSON.stringify(tools).length / 4)} tokens`);
  const ro2 = (await (await connect(ro())).listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(ro2, ['writing_check', 'writing_docs', 'writing_export', 'writing_get', 'writing_templates']);
});

test('MCP: Claude builds a complete plan down to sentences with citations, then edits and checks it', async () => {
  const c = await connect(rw());
  const made = text(await call(c, 'writing_create', { title: 'Conditional diffusion for molecules', template: 'imrad', thesis: 'Conditioning timing is a design variable.', audience: 'ML for drug discovery' }));
  const did = Number(/\[(\d+)\]/.exec(made)[1]);
  const outline = text(await call(c, 'writing_get', { doc_id: did }));
  assert.match(outline, /Introduction/);
  const introId = Number(/\[(\d+)\] Introduction/.exec(outline)[1]);
  const gapId = Number(/\[(\d+)\] Gap in the literature/.exec(outline)[1]);

  const plan = await call(c, 'writing_plan', {
    doc_id: did, parent_section_id: gapId,
    sections: [{
      title: 'Timing of the conditioning signal', purpose: 'Show nobody compared timing.',
      paragraphs: [{
        point: 'Existing work varies the signal but not when it is applied.', role: 'claim', evidence: 'Table of surveyed models',
        citations: [{ kind: 'reading', ref: 'paper-1', supports: 'EDM conditions at every step' }, { needed: true, label: 'A survey that notes the missing comparison' }],
        sentences: [
          { point: 'State what prior work varies.', role: 'context', citations: [{ kind: 'zotero', ref: 'ABCD1234', label: 'Smith 2024' }] },
          { point: 'Say what no one varies.', role: 'claim' },
        ],
      }],
    }],
  });
  assert.match(text(plan), /Added 1 section\(s\), 1 paragraph plan\(s\), 2 sentence plan\(s\)/);

  const full = text(await call(c, 'writing_get', { doc_id: did, section_id: gapId }));
  assert.match(full, /Timing of the conditioning signal/);
  assert.doesNotMatch(full, /Existing work/, 'a child section\'s paragraphs show only when that section is read');
  const sub = Number(/\[(\d+)\] Timing of the conditioning signal/.exec(text(await call(c, 'writing_get', { doc_id: did })))[1]);
  const detail = text(await call(c, 'writing_get', { doc_id: did, section_id: sub }));
  assert.match(detail, /Equivariant diffusion for molecule generation \(reading paper-1\)/);
  assert.match(detail, /NEEDED: A survey/);
  assert.match(detail, /zotero ABCD1234|Smith 2024/);

  // the plan refuses what does not exist, and changes nothing
  const bad = await call(c, 'writing_plan', { doc_id: did, sections: [{ title: 'Ghost', paragraphs: [{ point: 'x', citations: [{ kind: 'reading', ref: 'nope' }] }] }] });
  assert.equal(bad.isError, true);
  assert.match(text(bad), /No reading-list paper/);
  assert.doesNotMatch(text(await call(c, 'writing_get', { doc_id: did })), /Ghost/);

  // checks
  const chk = text(await call(c, 'writing_check', { doc_id: did }));
  assert.match(chk, /1 citation gaps/);
  assert.match(chk, /\[high\].*No plan yet/);
  assert.doesNotMatch(chk, /No central argument/);

  // edits: fill the gap, reorder, change a paragraph, all or nothing
  const para = Number(/Paragraph \[(\d+)\]/.exec(detail)[1]);
  const gapCite = Number(/#(\d+) NEEDED/.exec(detail)[1]);
  assert.match(text(await call(c, 'writing_edit', { doc_id: did, ops: [
    { op: 'resolve_citation', id: gapCite, kind: 'doi', ref: '10.1/survey', label: 'Survey 2025' },
    { op: 'unit', id: para, status: 'drafting', text: 'Prior work varies the signal.' },
    { op: 'section', id: sub, wordTarget: 300 },
  ] })), /Applied 3 edit/);
  const failing = await call(c, 'writing_edit', { doc_id: did, ops: [{ op: 'section', id: sub, title: 'Changed' }, { op: 'delete_unit', id: 999999 }] });
  assert.equal(failing.isError, true);
  assert.match(text(failing), /Edit 2 \(delete_unit\).*Nothing was changed/);
  assert.doesNotMatch(text(await call(c, 'writing_get', { doc_id: did })), /Changed/);
  assert.match(text(await call(c, 'writing_check', { doc_id: did })), /0 citation gaps/);

  // a deleted reading-list paper shows up as a dangling reference
  store.mutateState((s) => { s.readingList = []; });
  assert.match(text(await call(c, 'writing_check', { doc_id: did })), /\[high\].*no longer exists/);
  store.mutateState((s) => { s.readingList = [{ id: 'paper-1', title: 'Equivariant diffusion for molecule generation', authors: 'Hoogeboom, E', year: 2022 }]; });

  // move and delete
  await call(c, 'writing_edit', { doc_id: did, ops: [{ op: 'move_section', id: sub, parentId: introId, position: 1 }] });
  assert.match(text(await call(c, 'writing_get', { doc_id: did, section_id: introId })), /Subsections: \[\d+\] Timing/);
  assert.equal((await call(c, 'writing_edit', { doc_id: did, ops: [{ op: 'move_section', id: introId, parentId: sub }] })).isError, true, 'no cycles');

  // a plan that names a paper by its id is exported with a readable reference, and unknown ids are left alone
  await call(c, 'writing_edit', { doc_id: did, ops: [{ op: 'section', id: introId, plan: '1. Contrast with `paper-1` and paper-1x\n   - cite paper-1.' }] });
  const planMd = text(await call(c, 'writing_export', { doc_id: did }));
  assert.match(planMd, /Contrast with Hoogeboom 2022 \(Equivariant diffusion for molecule generation\) and paper-1x/);
  assert.match(planMd, /cite Hoogeboom 2022 \(Equivariant/);
  assert.doesNotMatch(planMd, /`paper-1`/);

  // export
  const md = text(await call(c, 'writing_export', { doc_id: did }));
  assert.match(md, /\*\*Central argument:\*\* Conditioning timing/);
  assert.match(md, /1\. \*\*claim\*\*: Existing work varies the signal/);
  assert.match(md, /Hoogeboom 2022/);
  assert.match(text(await call(c, 'writing_export', { doc_id: did, mode: 'draft' })), /Prior work varies the signal\./);

  const del = await call(c, 'writing_edit', { doc_id: did, ops: [{ op: 'delete_section', id: introId }] });
  assert.match(text(del), /Applied 1/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM writing_units WHERE doc_id = ?').get(did).n, 0, 'units go with their section');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM writing_citations WHERE doc_id = ?').get(did).n, 0, 'citations go too');
});

test('plan size is capped and replace mode only removes what is under that place', () => {
  const d = svc.createDoc({ title: 'Caps', template: 'blank' });
  const big = Array.from({ length: 30 }, (_, i) => ({ title: `S${i}`, paragraphs: Array.from({ length: 14 }, () => ({ point: 'p' })) }));
  assert.throws(() => svc.applyPlan(d.id, { sections: big }), /At most 400 nodes/);
  svc.applyPlan(d.id, { sections: [{ title: 'A', children: [{ title: 'A1', paragraphs: [{ point: 'x' }] }] }, { title: 'B', paragraphs: [{ point: 'y' }] }] });
  const a = svc.getDoc(d.id).sections[0];
  svc.applyPlan(d.id, { parentSectionId: a.id, mode: 'replace', sections: [{ title: 'A2' }] });
  const after = svc.getDoc(d.id).sections;
  assert.deepEqual(after[0].children.map((c) => c.title), ['A2']);
  assert.equal(after[1].paragraphs.length, 1, 'the sibling is untouched');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM writing_units WHERE doc_id = ?').get(d.id).n, 1, 'the replaced section\'s paragraphs are gone');
  const mine = db.prepare('SELECT id FROM writing_units WHERE doc_id = ?').get(d.id).id;
  assert.throws(() => svc.applyEdits(d.id, [{ op: 'unit', id: mine, role: 'banana' }]), /role must be one of/);
  const other = svc.createDoc({ title: 'Other', template: 'blank' });
  assert.throws(() => svc.applyEdits(other.id, [{ op: 'unit', id: mine, point: 'hijack' }]), /No paragraph or sentence/, 'ids from another paper are refused');
});

test('REST: create from a template, edit, check and export', async () => {
  const h = { 'Content-Type': 'application/json' };
  const doc = await (await fetch(`${base}/api/writing/docs`, { method: 'POST', headers: h, body: JSON.stringify({ title: 'REST paper', template: 'scoping-review' }) })).json();
  assert.ok(doc.sections.length >= 5);
  const intro = doc.sections.find((s) => s.title === 'Introduction').id;
  const edit = await fetch(`${base}/api/writing/docs/${doc.id}/edit`, { method: 'POST', headers: h, body: JSON.stringify({ ops: [{ op: 'add_paragraphs', sectionId: intro, paragraphs: [{ point: 'Why scoping', role: 'context' }] }, { op: 'doc', thesis: 'T' }] }) });
  assert.equal(edit.status, 200);
  const got = await (await fetch(`${base}/api/writing/docs/${doc.id}`)).json();
  assert.equal(got.sections.find((s) => s.id === intro).paragraphs[0].point, 'Why scoping');
  assert.equal((await (await fetch(`${base}/api/writing/docs/${doc.id}/check`)).json()).issues.some((i) => /central argument/.test(i.message)), false);
  const md = await fetch(`${base}/api/writing/docs/${doc.id}/export.md`);
  assert.match(md.headers.get('content-disposition'), /paper-\d+-plan\.md/);
  assert.match(await md.text(), /Why scoping/);
  assert.equal((await fetch(`${base}/api/writing/docs/99999`)).status, 404);
  assert.equal((await (await fetch(`${base}/api/writing/docs/${doc.id}`, { method: 'DELETE' })).json()).deleted, doc.id);
});

test('linking a literature review validates the id and allows citing its records', async () => {
  assert.throws(() => svc.createDoc({ title: 'x', reviewId: 4242 }), /No review 4242/);
  db.prepare("INSERT INTO reviews (title) VALUES ('R')").run();
  db.prepare("INSERT INTO review_records (review_id, title, authors, year, norm_title) VALUES (1, 'A kept study', 'Doe, J', 2024, 'a kept study')").run();
  const d = svc.createDoc({ title: 'Review paper', reviewId: 1, template: 'blank' });
  svc.applyPlan(d.id, { sections: [{ title: 'Results', paragraphs: [{ point: 'x', role: 'result', citations: [{ kind: 'record', ref: '1' }] }] }] });
  assert.equal(svc.getDoc(d.id).sections[0].paragraphs[0].citations[0].resolved.title, 'A kept study');
  assert.throws(() => svc.applyPlan(d.id, { sections: [{ title: 'Bad', paragraphs: [{ point: 'x', citations: [{ kind: 'record', ref: '77' }] }] }] }), /No review record 77/);
});
