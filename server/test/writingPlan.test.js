/**
 * Section plans (multi-line), figures, the researcher's draft, and the Word export built on an imported template.
 * Companion to writing.test.js (which covers templates, the nested paragraph/sentence plan and MCP opt-in).
 */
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
import { createWritingService } from '../writing/service.js';
import { createWritingRouter } from '../writing/routes.js';
import { readZipEntries, writeZip } from '../writing/zip.js';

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

async function connect(token) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?groups=writing`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}
const rw = () => auth.createAccessToken({ name: 'claude-desktop' }).token;
const text = (r) => r.content.map((c) => c.text).join('\n');
const call = (c, name, args = {}) => c.callTool({ name, arguments: args });
const post = (path, body) => fetch(`${base}/api/writing${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const edit = (docId, ops) => post(`/docs/${docId}/edit`, { ops });
const flat = (doc) => doc.sections.flatMap((s) => [s, ...flat({ sections: s.children })]);
const find = (doc, title) => flat(doc).find((s) => s.title === title);

const PLAN = `1. Open with the problem: unconditional generators ignore the property the chemist wants.
   - Cite the equivariant diffusion paper for the baseline.
2. Show the gap: conditioning is bolted on after training.
   - Evidence: the ablation in section 4.
3. State the contribution in one sentence and preview the structure.`;

/** Word parts of an exported .docx as [{ style, text }] paragraphs in order. */
function docxParagraphs(buf) {
  const entries = readZipEntries(buf);
  const xml = entries.find((e) => e.name === 'word/document.xml').data.toString('utf8');
  const ct = entries.find((e) => e.name === '[Content_Types].xml')?.data.toString('utf8') || '';
  const paras = [...xml.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)].map((m) => ({
    style: /<w:pStyle w:val="([^"]+)"/.exec(m[0])?.[1] || '',
    text: [...m[0].matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((t) => t[1]).join('').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'),
    highlighted: m[0].includes('w:highlight'),
    hasBreak: m[0].includes('<w:br/>'),
  }));
  return { paras, xml, ct, entries };
}

/** A small .docx that behaves like a journal template: its own body/abstract/caption styles and an empty placeholder after each heading. */
function journalTemplate({ templateContentType = true } = {}) {
  const style = (id, name, type = 'paragraph') => `<w:style w:type="${type}" w:styleId="${id}"><w:name w:val="${name}"/></w:style>`;
  const files = [
    { name: '[Content_Types].xml', data: `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${templateContentType ? 'template' : 'document'}.main+xml"/></Types>` },
    {
      name: 'word/styles.xml',
      data: `<w:styles>${[style('Title', 'Title'), style('Heading1', 'heading 1'), style('Heading2', 'heading 2'), style('JBody', 'Journal Body'), style('JAbstract', 'Journal Abstract'), style('JRef', 'Journal Reference'), style('Caption', 'caption'), style('JGuide', 'Journal Guidance'), style('FootnoteReference', 'footnote reference', 'character')].join('')}</w:styles>`,
    },
    {
      name: 'word/document.xml',
      data: '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
        '<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>[Title]</w:t></w:r></w:p>' +
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Abstract</w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val="JAbstract"/></w:pPr></w:p>' +
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Introduction</w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val="JBody"/></w:pPr></w:p>' +
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Methods</w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val="JBody"/></w:pPr></w:p>' +
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>References</w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val="JRef"/></w:pPr></w:p>' +
        '<w:p><w:r><w:t>TEMPLATE-SAMPLE-TEXT-THAT-MUST-NOT-SURVIVE</w:t></w:r></w:p>' +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:cols w:num="2" w:space="360"/></w:sectPr></w:body></w:document>',
    },
  ];
  return writeZip(files);
}

test('a section gets a multi-line plan and figures through MCP, and reads back with its line breaks', async () => {
  const c = await connect(rw());
  const made = text(await call(c, 'writing_create', { title: 'Conditioning in diffusion', template: 'imrad', thesis: 'Timing matters.' }));
  const did = Number(/\[(\d+)\]/.exec(made)[1]);
  const intro = find(svc.getDoc(did), 'Introduction');

  const res = text(await call(c, 'writing_edit', {
    doc_id: did,
    ops: [
      { op: 'section', id: intro.id, purpose: 'Motivate conditioning-time control.', plan: PLAN, wordTarget: 600 },
      { op: 'add_figure', sectionId: intro.id, kind: 'diagram', title: 'Where conditioning enters', description: 'Boxes: noise -> denoiser -> molecule. Arrow from property encoder into the denoiser at step t.' },
      { op: 'add_figure', sectionId: intro.id, kind: 'table', title: 'Baselines', description: 'Rows: methods. Columns: property error, validity.' },
    ],
  }));
  assert.match(res, /Applied 3 edit/);

  const s = find(svc.getDoc(did), 'Introduction');
  assert.equal(s.plan, PLAN, 'plan is stored verbatim, multi-line');
  assert.ok(s.plan.split('\n').length >= 5);
  assert.deepEqual(s.figures.map((f) => [f.kind, f.title, f.status]), [['diagram', 'Where conditioning enters', 'planned'], ['table', 'Baselines', 'planned']]);

  const detail = text(await call(c, 'writing_get', { doc_id: did, section_id: intro.id }));
  assert.match(detail, /Plan:\n1\. Open with the problem/);
  assert.match(detail, /Figures and diagrams:/);
  assert.match(detail, /diagram: Where conditioning enters/);
  const outline = text(await call(c, 'writing_get', { doc_id: did }));
  assert.match(outline, /\[\d+\] Introduction · planned · plan \d+w · 2 fig/);
  assert.match(outline, /\[\d+\] Abstract · planned · NO PLAN/);

  // plans also arrive inside writing_plan, with figures, in one nested call
  const p = text(await call(c, 'writing_plan', { doc_id: did, parent_section_id: intro.id, sections: [{ title: 'Related work', plan: PLAN, figures: [{ kind: 'chart', title: 'Timeline', description: 'Methods by year.' }] }] }));
  assert.match(p, /Added 1 section\(s\), 1 figure\(s\)/);
  assert.equal(find(svc.getDoc(did), 'Related work').figures.length, 1);

  // figures can be edited, reordered, marked made and deleted
  const [f1, f2] = find(svc.getDoc(did), 'Introduction').figures;
  await call(c, 'writing_edit', { doc_id: did, ops: [{ op: 'figure', id: f1.id, status: 'made' }, { op: 'move_figure', id: f2.id, position: 1 }] });
  assert.deepEqual(find(svc.getDoc(did), 'Introduction').figures.map((f) => [f.title, f.status]), [['Baselines', 'planned'], ['Where conditioning enters', 'made']]);
  await call(c, 'writing_edit', { doc_id: did, ops: [{ op: 'delete_figure', id: f2.id }] });
  assert.equal(find(svc.getDoc(did), 'Introduction').figures.length, 1);
  const bad = await call(c, 'writing_edit', { doc_id: did, ops: [{ op: 'add_figure', sectionId: intro.id, kind: 'hologram', title: 'x' }] }).catch((e) => ({ isError: true, content: [{ text: e.message }] }));
  assert.ok(bad.isError, 'unknown figure kinds are rejected');
});

test('writing_check asks for missing and thin plans, planned figures and empty sections marked done', async () => {
  const c = await connect(rw());
  const did = Number(/\[(\d+)\]/.exec(text(await call(c, 'writing_create', { title: 'Check me', template: 'blank' })))[1]);
  await call(c, 'writing_plan', { doc_id: did, sections: [
    { title: 'Empty' },
    { title: 'Thin', plan: 'Say stuff.' },
    { title: 'Good', purpose: 'p', plan: PLAN, figures: [{ kind: 'figure', title: 'Overview', description: 'x' }] },
  ] });
  const chk = text(await call(c, 'writing_check', { doc_id: did }));
  assert.match(chk, /\[high\] Empty: No plan yet/);
  assert.match(chk, /\[medium\] Thin: The plan is only 2 word/);
  assert.doesNotMatch(chk, /\[(high|medium)\] Good:/);
  assert.match(chk, /\[info\] Good: Planned figure not made yet: Overview/);
  const good = find(svc.getDoc(did), 'Good');
  await edit(did, [{ op: 'section', id: good.id, status: 'done' }]);
  assert.match(text(await call(c, 'writing_check', { doc_id: did })), /\[medium\] Good: Marked done, but nothing has been written/);
});

test('the draft is the researcher\'s: the browser writes it, Claude can read it but cannot write or delete it', async () => {
  const c = await connect(rw());
  const did = Number(/\[(\d+)\]/.exec(text(await call(c, 'writing_create', { title: 'My own words', template: 'blank' })))[1]);
  await call(c, 'writing_plan', { doc_id: did, sections: [{ title: 'Intro', plan: PLAN }, { title: 'Methods', plan: PLAN }] });
  const intro = find(svc.getDoc(did), 'Intro');

  // Claude cannot set the draft, and the failed edit changes nothing else in the same call
  const denied = await call(c, 'writing_edit', { doc_id: did, ops: [{ op: 'section', id: intro.id, plan: 'changed', draft: 'Claude wrote this.' }] }).catch((e) => ({ isError: true, content: [{ text: e.message }] }));
  assert.ok(denied.isError);
  assert.match(text(denied), /written by the researcher/);
  assert.equal(find(svc.getDoc(did), 'Intro').plan, PLAN, 'all-or-nothing: the plan edit in the same call was not applied');
  assert.equal(find(svc.getDoc(did), 'Intro').draft, '');

  // the browser can; line breaks and indentation survive, Windows line endings are normalised
  const draft = 'First paragraph, line one.\r\nLine two.\r\n\r\n    Second paragraph.\n';
  assert.equal((await edit(did, [{ op: 'section', id: intro.id, draft, status: 'drafting' }])).status, 200);
  const stored = find(svc.getDoc(did), 'Intro');
  assert.equal(stored.draft, 'First paragraph, line one.\nLine two.\n\n    Second paragraph.\n');
  assert.equal(stored.draftWords, 8);
  assert.equal(svc.getDoc(did).counts.words, 8);
  assert.equal(svc.getDoc(did).counts.drafted, 1);

  // Claude can read it for feedback
  const hidden = text(await call(c, 'writing_get', { doc_id: did, section_id: intro.id }));
  assert.match(hidden, /Researcher's draft: 8 word\(s\) \(pass include_draft=true/);
  assert.doesNotMatch(hidden, /Second paragraph/);
  assert.match(text(await call(c, 'writing_get', { doc_id: did, section_id: intro.id, include_draft: true })), /Second paragraph\./);

  // and cannot destroy it: replace mode and delete_section refuse, plain appends still work
  const rep = await call(c, 'writing_plan', { doc_id: did, mode: 'replace', sections: [{ title: 'New', plan: PLAN }] }).catch((e) => ({ isError: true, content: [{ text: e.message }] }));
  assert.ok(rep.isError);
  assert.match(text(rep), /contain the researcher's own writing/);
  const del = await call(c, 'writing_edit', { doc_id: did, ops: [{ op: 'delete_section', id: intro.id }] }).catch((e) => ({ isError: true, content: [{ text: e.message }] }));
  assert.ok(del.isError);
  assert.match(text(del), /cannot be deleted through this tool/);
  assert.ok(find(svc.getDoc(did), 'Intro'));
  await call(c, 'writing_plan', { doc_id: did, sections: [{ title: 'Appendix', plan: PLAN }] });
  assert.ok(find(svc.getDoc(did), 'Appendix'));
  // a section nobody has written in can still be replaced or deleted by Claude
  const methods = find(svc.getDoc(did), 'Methods');
  await call(c, 'writing_edit', { doc_id: did, ops: [{ op: 'delete_section', id: methods.id }] });
  assert.equal(find(svc.getDoc(did), 'Methods'), undefined);
  // the researcher can delete their own section in the browser
  assert.equal((await edit(did, [{ op: 'delete_section', id: intro.id }])).status, 200);
  assert.equal(find(svc.getDoc(did), 'Intro'), undefined);
});

test('paragraph and sentence plans still work and are optional', async () => {
  const d = svc.createDoc({ title: 'Legacy shape', template: 'blank' });
  svc.applyPlan(d.id, { sections: [{ title: 'Intro', paragraphs: [{ point: 'Set the scene', role: 'context', sentences: [{ point: 'One' }] }] }] });
  const s = find(svc.getDoc(d.id), 'Intro');
  assert.equal(s.paragraphs.length, 1);
  assert.equal(s.plan, '');
  assert.equal(s.figures.length, 0);
  // a leaf with a paragraph breakdown but no section plan is not flagged as having no plan at all
  assert.ok(!svc.check(d.id).issues.some((i) => /No plan yet/.test(i.message)));
});

test('importing a Word template keeps the file; the paper exports into it, in its own styles', async () => {
  const buf = journalTemplate();
  const imp = await (await post('/templates', { filename: 'journal.dotx', base64: buf.toString('base64') })).json();
  assert.match(imp.id, /^t\d+$/);
  assert.equal(imp.styles.body, 'JBody');
  assert.equal(imp.styles.abstract, 'JAbstract');
  assert.equal(imp.styles.reference, 'JRef', 'a paragraph style, not the footnote character style');
  assert.equal(imp.styles.title, 'Title');
  assert.ok(svc.listTemplates().find((t) => t.id === imp.id).wordExport);
  assert.equal(svc.listTemplates().find((t) => t.id === 'imrad').wordExport, false);

  const created = await (await post('/docs', { title: 'Steering <activations> & safety', template: imp.id })).json();
  assert.equal(created.templateRef, imp.id, 'a paper created from an imported Word template exports into it');
  const doc = svc.getDoc(created.id);
  const [abstract, intro, methods, refs] = ['Abstract', 'Introduction', 'Methods', 'References'].map((t) => find(doc, t));
  await edit(doc.id, [
    { op: 'section', id: abstract.id, draft: 'We study steering.\n\nSecond abstract paragraph.' },
    { op: 'section', id: intro.id, draft: 'Intro paragraph one.\nSame paragraph, new line.\n\nIntro paragraph two with <angle> & ampersand.' },
    { op: 'add_figure', sectionId: methods.id, kind: 'diagram', title: 'Pipeline', description: 'data -> model -> eval' },
    { op: 'cite', sectionId: intro.id, citations: [{ kind: 'reading', ref: 'paper-1' }, { kind: 'doi', ref: '10.5555/abc', label: 'Smith J (2020) A paper' }] },
  ]);

  const res = await fetch(`${base}/api/writing/docs/${doc.id}/export.docx`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /wordprocessingml\.document/);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="Steering-activations-safety\.docx"/);
  const out = docxParagraphs(Buffer.from(await res.arrayBuffer()));

  assert.doesNotMatch(out.xml, /TEMPLATE-SAMPLE-TEXT/, 'the template\'s own sample text is gone');
  assert.match(out.ct, /wordprocessingml\.document\.main\+xml/);
  assert.doesNotMatch(out.ct, /template\.main/, 'opens as a document, not as the template');
  assert.match(out.xml, /<w:cols w:num="2"/, 'page layout (columns) comes from the template');
  const seq = out.paras.slice(0, 9).map((p) => [p.style, p.text]);
  assert.deepEqual(seq, [
    ['Title', 'Steering <activations> & safety'], ['Heading1', 'Abstract'], ['JAbstract', 'We study steering.'], ['JAbstract', 'Second abstract paragraph.'],
    ['Heading1', 'Introduction'], ['JBody', 'Intro paragraph one.Same paragraph, new line.'], ['JBody', 'Intro paragraph two with <angle> & ampersand.'],
    ['Heading1', 'Methods'], ['JBody', '[Not written yet: Methods]'],
  ]);
  assert.equal(out.paras[5].hasBreak, true, 'a single newline is a line break inside the paragraph');
  assert.equal(out.paras[6].text, 'Intro paragraph two with <angle> & ampersand.', 'special characters survive escaping');
  assert.equal(out.paras[8].highlighted, true, 'sections with nothing written are marked in yellow');
  const cap = out.paras.findIndex((p) => p.style === 'Caption');
  assert.match(out.paras[cap].text, /^Figure 1\. Pipeline/);
  assert.equal(out.paras[cap + 1].highlighted, true);
  assert.match(out.paras[cap + 1].text, /\[Insert diagram here: data -> model -> eval\]/);
  // the empty References section is filled from the sources cited, in the template's reference style
  const refParas = out.paras.filter((p) => p.style === 'JRef').map((p) => p.text);
  assert.deepEqual(refParas, ['Hoogeboom, E; Satorras, V (2022). Equivariant diffusion for molecule generation. doi:10.1/x', 'Smith J (2020) A paper. doi:10.5555/abc'].sort((a, b) => a.localeCompare(b)));
  assert.ok(refs);

  // text the researcher wrote in References is respected, not overwritten by the generated list
  await edit(doc.id, [{ op: 'section', id: refs.id, draft: '1. My own reference list.' }]);
  const again = docxParagraphs(Buffer.from(await (await fetch(`${base}/api/writing/docs/${doc.id}/export.docx`)).arrayBuffer()));
  assert.ok(again.paras.some((p) => p.text === '1. My own reference list.'));
  assert.ok(!again.paras.some((p) => p.style === 'JRef' && /Hoogeboom/.test(p.text)));
});

test('a paper with no Word template exports in a plain default layout; attaching and detaching a template works', async () => {
  const d = svc.createDoc({ title: 'Plain', template: 'imrad' });
  const intro = find(d, 'Introduction');
  await edit(d.id, [{ op: 'section', id: intro.id, draft: 'Plain intro.' }]);
  const plain = docxParagraphs(Buffer.from(await (await fetch(`${base}/api/writing/docs/${d.id}/export.docx`)).arrayBuffer()));
  assert.deepEqual(plain.paras.slice(0, 3).map((p) => p.style), ['Title', 'Heading1', 'BodyText'.replace('BodyText', 'Normal')]);
  assert.ok(plain.entries.some((e) => e.name === 'word/styles.xml'));
  assert.match(plain.ct, /wordprocessingml\.document\.main\+xml/);

  const tpl = svc.importTemplate({ filename: 'j.dotx', base64: journalTemplate().toString('base64') });
  const attached = await (await post(`/docs/${d.id}/template`, { templateId: tpl.id })).json();
  assert.equal(attached.templateRef, tpl.id);
  const styled = docxParagraphs(Buffer.from(await (await fetch(`${base}/api/writing/docs/${d.id}/export.docx`)).arrayBuffer()));
  assert.ok(styled.paras.some((p) => p.style === 'JBody' && p.text === 'Plain intro.'));

  const builtin = await post(`/docs/${d.id}/template`, { templateId: 'imrad' });
  assert.equal(builtin.status, 400);
  assert.match((await builtin.json()).error, /built-in structure with no Word file/);
  assert.equal((await (await post(`/docs/${d.id}/template`, { templateId: null })).json()).templateRef, '');
  assert.equal((await fetch(`${base}/api/writing/docs/9999/export.docx`)).status, 404);
});

test('creating a paper and importing a template answer cleanly, without a second write to the response', async () => {
  const errors = [];
  const orig = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  try {
    const r = await post('/docs', { title: 'Clean response' });
    assert.equal(r.status, 201);
    assert.equal((await r.json()).title, 'Clean response');
    await post('/templates', { filename: 'j.dotx', base64: journalTemplate().toString('base64') });
  } finally { console.error = orig; }
  assert.deepEqual(errors, [], 'no "circular structure" / headers-already-sent noise');
});

test('Markdown exports carry the plan, figures and the written draft', () => {
  const d = svc.createDoc({ title: 'Markdown', template: 'blank' });
  svc.applyPlan(d.id, { sections: [{ title: 'Intro', purpose: 'Why.', plan: PLAN, figures: [{ kind: 'diagram', title: 'Overview', description: 'boxes' }] }] });
  const s = find(svc.getDoc(d.id), 'Intro');
  const plan = svc.exportMarkdown(d.id, 'plan');
  assert.match(plan, /1\. Open with the problem/);
  assert.match(plan, /\*\*Figures and diagrams\*\*[\s\S]*- diagram: \*\*Overview\*\*\. boxes/);
  assert.doesNotMatch(svc.exportMarkdown(d.id, 'draft'), /Open with the problem/);
  svc.applyEdits(d.id, [{ op: 'section', id: s.id, draft: 'Written prose.' }], { allowDraft: true });
  assert.match(svc.exportMarkdown(d.id, 'draft'), /## Intro\n\nWritten prose\./);
});

test('databases from the first planner version migrate in place and keep their data', () => {
  const old = new Database(':memory:');
  // the original tables, without plan / draft / template_ref / file / figures
  old.exec(`CREATE TABLE writing_docs (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, project_id TEXT, review_id INTEGER, template_name TEXT NOT NULL DEFAULT '', paper_type TEXT NOT NULL DEFAULT '', venue TEXT NOT NULL DEFAULT '', audience TEXT NOT NULL DEFAULT '', thesis TEXT NOT NULL DEFAULT '', word_target INTEGER, citation_style TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE writing_sections (id INTEGER PRIMARY KEY AUTOINCREMENT, doc_id INTEGER NOT NULL, parent_id INTEGER, position INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL, purpose TEXT NOT NULL DEFAULT '', guidance TEXT NOT NULL DEFAULT '', word_target INTEGER, status TEXT NOT NULL DEFAULT 'planned', notes TEXT NOT NULL DEFAULT '');
    CREATE TABLE writing_templates (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, source TEXT NOT NULL DEFAULT '', tree_json TEXT NOT NULL, meta_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL DEFAULT (datetime('now')));
    INSERT INTO writing_docs (title) VALUES ('Old paper');
    INSERT INTO writing_sections (doc_id, title, purpose) VALUES (1, 'Old section', 'kept');`);
  initSchema(old);
  initSchema(old); // running it again (API and MCP containers both start up) must be harmless
  const o = createWritingService(old);
  const doc = o.getDoc(1);
  assert.equal(doc.title, 'Old paper');
  assert.equal(doc.sections[0].purpose, 'kept');
  assert.equal(doc.sections[0].plan, '');
  assert.equal(doc.sections[0].draft, '');
  assert.deepEqual(doc.sections[0].figures, []);
  o.applyEdits(1, [{ op: 'section', id: doc.sections[0].id, plan: 'now planned', draft: 'now written' }], { allowDraft: true });
  assert.equal(o.getDoc(1).sections[0].draft, 'now written');
  assert.ok(o.exportDocx(1).buffer.length > 500, 'an old paper with no template still exports');
  old.close();
});
