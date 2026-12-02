// Ranking, full-text stage, duplicate review, charting, PRISMA-ScR report + diagram.
// Run in the node image: cd server && npm test      (needs better-sqlite3)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import Database from 'better-sqlite3';
import { initSchema } from '../schema.js';
import { createScreeningService, ServiceError } from '../screening/service.js';
import { createScreeningRouter } from '../screening/routes.js';
import { rank, auc, tokenize, stars } from '../screening/ranker.js';

let db, svc, server, base;
before(async () => {
  db = new Database(':memory:');
  initSchema(db);
  svc = createScreeningService(db);
  const app = express();
  app.use('/api', createScreeningRouter(svc));
  await new Promise((ok) => (server = app.listen(0, '127.0.0.1', ok)));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
let fileNo = 0;
/** Imports rows [{title, abstract, year, doi}] as a CSV from `database`. */
const load = (rid, rows, database = `DB${++fileNo}`) =>
  svc.importFile(rid, {
    filename: `${database}.csv`,
    database,
    queryText: 'q',
    queryConfirmed: true,
    text: ['Title,Abstract,Year,DOI', ...rows.map((r) => [r.title, r.abstract || '', r.year || 2024, r.doi || ''].map(csvCell).join(','))].join('\n'),
  });
const ids = (rid, view = 'all') => svc.listRecords(rid, { view, limit: 200 }).records.map((r) => r.id);

// Two clearly separable topics so a working ranker must beat chance.
const molecule = (i) => ({ title: `Diffusion model for molecule generation variant ${i}`, abstract: `We generate molecules with equivariant diffusion and flow matching for drug design, experiment ${i}.` });
const crop = (i) => ({ title: `Soil nutrient management for maize yield trial ${i}`, abstract: `Field trial of fertiliser, soil nitrogen and crop yield in smallholder farms, site ${i}.` });

// ------------------------------------------------------------------------------------------------ ranker
test('auc: perfect, inverted and tied scores', () => {
  assert.equal(auc([0.9, 0.8, 0.2, 0.1], [1, 1, 0, 0]), 1);
  assert.equal(auc([0.1, 0.2, 0.8, 0.9], [1, 1, 0, 0]), 0);
  assert.equal(auc([0.5, 0.5], [1, 0]), 0.5);
  assert.equal(auc([0.5, 0.6], [1, 1]), null);
});

test('tokenize drops stop words, numbers and short words, and adds bigrams', () => {
  const t = tokenize('The 3 diffusion models for molecule design');
  assert.ok(t.includes('diffusion') && t.includes('molecule_design'));
  assert.ok(t.includes('diffusion_models'));
  assert.ok(!t.includes('the') && !t.includes('3'));
});

test('rank refuses to train with too few labels', () => {
  const out = rank({ labeled: [{ text: 'a b c', label: 1 }, { text: 'd e f', label: 0 }], unlabeled: [] });
  assert.equal(out.ready, false);
  assert.match(out.reason, /at least 5/);
});

test('rank separates two topics: cross-validated AUC well above chance, keeps score higher', () => {
  const labeled = [];
  for (let i = 0; i < 12; i++) labeled.push({ id: i, text: `${molecule(i).title} ${molecule(i).abstract}`, label: 1 }, { id: 100 + i, text: `${crop(i).title} ${crop(i).abstract}`, label: 0 });
  const unlabeled = [{ id: 'm', text: `${molecule(99).title} ${molecule(99).abstract}` }, { id: 'c', text: `${crop(99).title} ${crop(99).abstract}` }];
  const out = rank({ labeled, unlabeled });
  assert.ok(out.ready);
  assert.ok(out.auc > 0.9, `auc ${out.auc}`);
  assert.ok(out.scores.get('m') > out.scores.get('c'));
  assert.ok(stars(out.scores.get('m')) > stars(out.scores.get('c')));
  assert.deepEqual([...rank({ labeled, unlabeled }).scores], [...out.scores], 'deterministic');
});

test('computeRanking scores only undecided records, stores rank info, and order=rank uses it', () => {
  const rid = svc.createReview({ title: 'Rank' }).id;
  load(rid, Array.from({ length: 12 }, (_, i) => molecule(i)).concat(Array.from({ length: 12 }, (_, i) => crop(i))));
  const all = ids(rid);
  assert.equal(all.length, 24);
  const first = all.slice(0, 6); // molecules 0-5
  const last = all.slice(12, 18); // crops 0-5
  first.forEach((id) => svc.setDecision(id, { decision: 'keep' }));
  last.forEach((id) => svc.setDecision(id, { decision: 'drop', reason: 'E1' }));
  const out = svc.computeRanking(rid);
  assert.ok(out.ready);
  assert.equal(out.scored, 12);
  const undecided = svc.listRecords(rid, { view: 'undecided', order: 'rank', limit: 50 }).records;
  assert.equal(undecided.length, 12);
  assert.ok(undecided.slice(0, 6).every((r) => /Diffusion/.test(r.title)), 'molecule papers first');
  assert.ok(undecided[0].rank > undecided[11].rank && undecided[0].stars >= undecided[11].stars);
  const decidedRow = svc.getRecord(first[0]);
  assert.equal(decidedRow.rank ?? null, null, 'decided records carry no rank');
  assert.equal(svc.stats(rid).ranking.nKeep, 6);
});

test('computeRanking reports why it cannot run instead of throwing', () => {
  const rid = svc.createReview({ title: 'NoRank' }).id;
  load(rid, [molecule(1), crop(1)]);
  const out = svc.computeRanking(rid);
  assert.equal(out.ready, false);
  assert.ok(out.reason);
});

// ------------------------------------------------------------------------------------------------ full text
test('full-text stage: only for abstract keeps, logged, filterable, counted', () => {
  const rid = svc.createReview({ title: 'FT' }).id;
  load(rid, [molecule(1), molecule(2), molecule(3), crop(1)]);
  const [a, b, c, d] = ids(rid);
  [a, b, c].forEach((id) => svc.setDecision(id, { decision: 'keep' }));
  svc.setDecision(d, { decision: 'drop', reason: 'E1' });
  assert.throws(() => svc.setFulltextDecision(d, { decision: 'keep' }), ServiceError, 'a drop never reaches full text');
  assert.throws(() => svc.setFulltextDecision(a, { decision: 'nope' }), ServiceError);
  assert.equal(svc.listRecords(rid, { view: 'ft-todo' }).total, 3);
  svc.setFulltextDecision(a, { decision: 'keep' });
  svc.setFulltextDecision(b, { decision: 'drop', reason: 'No full text available' });
  svc.setFulltextDecision(c, { decision: 'maybe' });
  assert.equal(svc.listRecords(rid, { view: 'ft-keep' }).total, 1);
  assert.equal(svc.listRecords(rid, { view: 'ft-drop' }).total, 1);
  assert.equal(svc.getRecord(b).ftReason, 'No full text available');
  const ft = svc.stats(rid).flow.fulltext;
  assert.deepEqual([ft.toAssess, ft.keep, ft.maybe, ft.drop, ft.pending], [3, 1, 1, 1, 0]);
  assert.deepEqual(ft.dropReasons, [{ reason: 'No full text available', count: 1 }]);
  assert.ok(db.prepare("SELECT 1 FROM decision_log WHERE record_id = ? AND decision = 'full-text drop'").get(b), 'logged');
  svc.setFulltextDecision(b, { decision: null });
  assert.equal(svc.getRecord(b).ftDecision, null);
});

test('setPdf links and clears a PDF file id', () => {
  const rid = svc.createReview({ title: 'PDF' }).id;
  load(rid, [molecule(1)]);
  const [a] = ids(rid);
  assert.equal(svc.setPdf(a, 'file-123').pdfFileId, 'file-123');
  assert.equal(svc.getRecord(a).pdfFileId, 'file-123');
  assert.equal(svc.setPdf(a, null).pdfFileId, null);
});

// ------------------------------------------------------------------------------------------------ duplicates
test('fuzzy duplicates: proposed, never merged automatically, dismissable, mergeable with decision carried over', () => {
  const rid = svc.createReview({ title: 'Dup' }).id;
  load(rid, [
    { title: 'Equivariant flow matching for molecular docking guidance and design', year: 2024 },
    { title: 'Totally unrelated work on soil nitrogen dynamics in maize', year: 2024 },
  ], 'A');
  load(rid, [
    { title: 'Equivariant flow-matching for molecular docking guidance & design (extended version)', year: 2025 },
    { title: 'Equivariant flow matching for molecular docking guidance and design', year: 2010 }, // too far in time
  ], 'B');
  assert.equal(svc.listRecords(rid, { view: 'duplicates' }).total, 0, 'nothing auto-merged for the fuzzy pair');
  const cand = svc.findDuplicateCandidates(rid, { threshold: 0.7 });
  const pair = cand.pairs.find((p) => /extended/.test(p.a.title + p.b.title));
  assert.ok(pair, 'fuzzy pair found');
  assert.ok(!cand.pairs.some((p) => p.a.year === 2010 || p.b.year === 2010), 'years more than one apart are not proposed');
  const keepId = pair.a.id;
  const dupId = pair.b.id;
  svc.setDecision(dupId, { decision: 'keep' });
  svc.setNotes(dupId, 'my note');
  svc.mergeRecords(rid, keepId, dupId);
  const merged = svc.getRecord(keepId);
  assert.equal(merged.decision, 'keep', 'decision moved to the survivor');
  assert.equal(merged.notes, 'my note');
  assert.equal(svc.getRecord(dupId).dupOf, keepId);
  assert.equal(svc.listRecords(rid, { view: 'duplicates' }).total, 1);
  assert.throws(() => svc.mergeRecords(rid, keepId, keepId), ServiceError);
  assert.throws(() => svc.mergeRecords(rid, keepId, dupId), ServiceError, 'already merged');
  svc.unmerge(dupId);
  assert.equal(svc.getRecord(dupId).dupOf ?? null, null);
});

test('dismissing a candidate pair removes it and it stays dismissed', () => {
  const rid = svc.createReview({ title: 'Dismiss' }).id;
  load(rid, [{ title: 'Graph neural networks for protein function prediction tasks' }], 'A');
  load(rid, [{ title: 'Graph neural networks for protein function prediction tasks: a survey' }], 'B');
  const first = svc.findDuplicateCandidates(rid, { threshold: 0.7 });
  assert.equal(first.total, 1);
  svc.dismissDuplicate(rid, first.pairs[0].b.id, first.pairs[0].a.id); // order does not matter
  assert.equal(svc.findDuplicateCandidates(rid, { threshold: 0.7 }).total, 0);
});

// ------------------------------------------------------------------------------------------------ charting
function chartedReview() {
  const rid = svc.createReview({ title: 'Chart' }).id;
  load(rid, [molecule(1), molecule(2), crop(1)]);
  const [a, b, c] = ids(rid);
  svc.setDecision(a, { decision: 'keep' });
  svc.setDecision(b, { decision: 'keep' });
  svc.setDecision(c, { decision: 'drop', reason: 'E1' });
  return { rid, a, b, c };
}

test('charting fields: add, validate, duplicate names, retire', () => {
  const { rid } = chartedReview();
  assert.throws(() => svc.addChartField(rid, { name: '' }), ServiceError);
  assert.throws(() => svc.addChartField(rid, { name: 'Design', kind: 'select', options: ['only one'] }), ServiceError);
  svc.addChartField(rid, { name: 'Country', description: 'Where the study was done' });
  svc.addChartField(rid, { name: 'Design', kind: 'select', options: ['RCT', 'Cohort', 'Qualitative'] });
  assert.throws(() => svc.addChartField(rid, { name: 'country' }), /already exists/);
  const fields = svc.listChartFields(rid);
  assert.deepEqual(fields.map((f) => f.name), ['Country', 'Design']);
  svc.removeChartField(rid, fields[0].id);
  assert.deepEqual(svc.listChartFields(rid).map((f) => f.name), ['Design']);
});

test('charting: rows are the included records; select values are validated; clearing deletes', () => {
  const { rid, a, c } = chartedReview();
  const [country, design] = (svc.addChartField(rid, { name: 'Country' }), svc.addChartField(rid, { name: 'Design', kind: 'select', options: ['RCT', 'Cohort'] })).map((f) => f.id);
  const chart = svc.getChart(rid);
  assert.equal(chart.total, 2, 'only abstract keeps while no full-text decisions exist');
  assert.match(chart.basis, /title\/abstract/);
  svc.setChartValue(a, country, '  Kenya ');
  assert.equal(svc.getChart(rid).rows.find((r) => r.id === a).values[country].value, 'Kenya');
  assert.equal(svc.setChartValue(a, design, 'rct').value, 'RCT', 'case-insensitive match returns canonical option');
  assert.throws(() => svc.setChartValue(a, design, 'Survey'), /not one of the options/);
  svc.setChartValue(a, country, '');
  assert.equal(svc.getChart(rid).rows.find((r) => r.id === a).values[country], undefined);
});

test('charting basis switches to full-text keeps once any full-text decision exists', () => {
  const { rid, a, b } = chartedReview();
  svc.addChartField(rid, { name: 'Country' });
  svc.setFulltextDecision(a, { decision: 'keep' });
  svc.setFulltextDecision(b, { decision: 'drop', reason: 'Wrong population' });
  const chart = svc.getChart(rid);
  assert.match(chart.basis, /full-text/);
  assert.deepEqual(chart.rows.map((r) => r.id), [a]);
});

test('AI chart drafts: marked ai-draft with evidence, never overwrite human values, invalid ones skipped', () => {
  const { rid, a, b, c } = chartedReview();
  const [country, design] = (svc.addChartField(rid, { name: 'Country' }), svc.addChartField(rid, { name: 'Design', kind: 'select', options: ['RCT', 'Cohort'] })).map((f) => f.id);
  svc.setChartValue(a, country, 'Kenya');
  const out = svc.suggestChart(rid, [
    { recordId: a, values: [{ fieldId: country, value: 'Uganda', evidence: 'in Uganda' }, { fieldId: design, value: 'RCT', evidence: 'randomised' }] },
    { recordId: b, values: [{ fieldId: design, value: 'Survey' }, { fieldId: country, value: 'Ghana', evidence: 'Ghana' }] },
    { recordId: c, values: [{ fieldId: country, value: 'x' }] }, // a drop: not an included record
  ]);
  assert.equal(out.saved, 2);
  assert.equal(out.skipped.length, 3);
  const rows = svc.getChart(rid).rows;
  assert.equal(rows.find((r) => r.id === a).values[country].value, 'Kenya', 'human value kept');
  assert.equal(rows.find((r) => r.id === a).values[design].source, 'ai-draft');
  assert.equal(rows.find((r) => r.id === a).values[design].evidence, 'randomised');
  // confirming a draft turns it into a human value
  svc.setChartValue(a, design, 'RCT');
  assert.equal(svc.getChart(rid).rows.find((r) => r.id === a).values[design].source, 'human');
});

test('AI chart drafts respect the review AI switch and the 20-record cap', () => {
  const { rid, a } = chartedReview();
  const f = svc.addChartField(rid, { name: 'Country' })[0].id;
  assert.throws(() => svc.suggestChart(rid, Array.from({ length: 21 }, () => ({ recordId: a, values: [{ fieldId: f, value: 'x' }] }))), /At most 20/);
  svc.updateReview(rid, { allowAi: false });
  assert.throws(() => svc.suggestChart(rid, [{ recordId: a, values: [{ fieldId: f, value: 'x' }] }]), /switched off/);
});

test('chartNext lists only included records with an empty field', () => {
  const { rid, a, b } = chartedReview();
  const [f1, f2] = svc.addChartField(rid, { name: 'F1' }) && svc.addChartField(rid, { name: 'F2' }).map((f) => f.id);
  svc.setChartValue(a, f1, 'x');
  svc.setChartValue(a, f2, 'y');
  const next = svc.chartNext(rid, { n: 5 });
  assert.equal(next.remaining, 1);
  assert.deepEqual(next.rows.map((r) => r.id), [b]);
});

// ------------------------------------------------------------------------------------------------ report
function flowReview() {
  const rid = svc.createReview({ title: 'Flow', protocol: 'RQ: what is known?' }).id;
  svc.addCriterion(rid, { kind: 'inclusion', text: 'Uses diffusion models' });
  load(rid, [molecule(1), molecule(2), molecule(3), crop(1)], 'Scopus');
  load(rid, [molecule(1), { title: 'An <unusual> & "quoted" topic about glaciers in Norway', year: 2020 }], 'PubMed');
  const [a, b, c, d] = ids(rid);
  svc.setDecision(a, { decision: 'keep' });
  svc.setDecision(b, { decision: 'keep' });
  svc.setDecision(c, { decision: 'drop', reason: 'E1 wrong topic' });
  svc.setDecision(d, { decision: 'drop', reason: 'E1 wrong topic' });
  svc.setFulltextDecision(a, { decision: 'keep' });
  svc.setFulltextDecision(b, { decision: 'drop', reason: 'No full text <available>' });
  return { rid, a, b };
}

test('prismaFlow numbers add up', () => {
  const { rid } = flowReview();
  const p = svc.prismaFlow(rid);
  assert.equal(p.identification.identified, 6);
  assert.equal(p.identification.duplicatesRemoved, 1);
  assert.equal(p.screening.screened, 5);
  assert.equal(p.screening.excluded, 2);
  assert.deepEqual(p.screening.excludedReasons, [{ reason: 'E1 wrong topic', count: 2 }]);
  assert.equal(p.eligibility.sought, 2);
  assert.equal(p.eligibility.assessed, 2);
  assert.equal(p.eligibility.excluded, 1);
  assert.equal(p.included, 1);
  assert.equal(p.identification.identified - p.identification.duplicatesRemoved, p.screening.screened);
});

test('PRISMA-ScR diagram is well-formed SVG with the counts, the four phases, and escaped user text', () => {
  const { rid } = flowReview();
  const svg = svc.prismaDiagramSvg(rid);
  assert.match(svg, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
  assert.ok(svg.trimEnd().endsWith('</svg>'));
  for (const phase of ['Identification', 'Screening', 'Eligibility', 'Included']) assert.ok(svg.includes(`>${phase}</text>`), phase);
  assert.ok(svg.includes('Records identified from databases (n = 6)'));
  assert.ok(svg.includes('Duplicate records removed (n = 1)'));
  assert.ok(svg.includes('Records screened (n = 5)'));
  assert.ok(svg.includes('Records excluded (n = 2)'));
  assert.ok(svg.includes('n = 2 of 2 sought') || svg.includes('(n = 2 of 2 sought)'));
  assert.ok(svg.includes('Full-text sources excluded (n = 1)'));
  assert.ok(svg.includes('(n = 1)'), 'included count');
  assert.ok(svg.includes('No full text &lt;available&gt;'), 'reasons are escaped');
  assert.ok(!/<available>/.test(svg));
  // well-formedness without an XML parser: tags nest and close properly
  const stack = [];
  for (const m of svg.matchAll(/<(\/?)([a-zA-Z]+)\b[^>]*?(\/?)>/g)) {
    if (m[3]) continue; // self-closing
    if (m[1]) assert.equal(stack.pop(), m[2], `unbalanced </${m[2]}>`);
    else stack.push(m[2]);
  }
  assert.deepEqual(stack, []);
  assert.ok(!/&(?!amp;|lt;|gt;|quot;)/.test(svg), 'no bare ampersands');
});

test('PRISMA-ScR diagram renders for an empty review and the REST route serves it as SVG', async () => {
  const rid = svc.createReview({ title: 'Empty' }).id;
  assert.match(svc.prismaDiagramSvg(rid), /Records identified from databases \(n = 0\)/);
  const res = await fetch(`${base}/api/reviews/${rid}/prisma.svg?download=1`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /image\/svg\+xml/);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="prisma-scr-review-\d+\.svg"/);
  assert.match(await res.text(), /<svg /);
  assert.equal((await fetch(`${base}/api/reviews/99999/prisma.svg`)).status, 404);
});

test('checklist: 22 items, auto-detected items, manual override persists', () => {
  const { rid } = flowReview();
  const cl = svc.getChecklist(rid);
  assert.equal(cl.total, 22);
  const byId = Object.fromEntries(cl.items.map((i) => [i.id, i]));
  assert.equal(byId[5].status, 'done');
  assert.equal(byId[6].status, 'done');
  assert.equal(byId[10].status, 'todo', 'no charting form yet');
  assert.equal(byId[1].status, 'todo', 'title item is manual');
  const after = svc.setChecklistItem(rid, 1, { done: true, note: 'Title says scoping review' });
  assert.equal(after.items.find((i) => i.id === 1).status, 'done');
  assert.equal(svc.getChecklist(rid).items.find((i) => i.id === 1).note, 'Title says scoping review');
  assert.throws(() => svc.setChecklistItem(rid, 23, { done: true }), ServiceError);
});

test('methods text is built from recorded data and warns about what is unverified', () => {
  const { rid } = flowReview();
  const m = svc.methodsText(rid);
  assert.match(m.markdown, /We searched 2 sources: Scopus.*PubMed/);
  assert.match(m.markdown, /\(I1\) Uses diffusion models/);
  assert.match(m.markdown, /A single reviewer screened/);
  assert.ok(m.warnings.some((w) => /one reviewer/.test(w)));
  const bare = svc.createReview({ title: 'Bare' }).id;
  load(bare, [molecule(1)], 'Scopus');
  db.prepare('UPDATE review_searches SET query_confirmed = 0 WHERE review_id = ?').run(bare);
  const m2 = svc.methodsText(bare);
  assert.ok(m2.warnings.some((w) => /Query unconfirmed/.test(w)));
  assert.match(m2.markdown, /CHECK: the query for Scopus/);
});

// ------------------------------------------------------------------------------------------------ REST
test('REST: rank, full-text, chart and chart.csv round trip', async () => {
  const { rid, a } = chartedReview();
  const j = async (path, method = 'GET', body) => {
    const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  assert.equal((await j(`/reviews/${rid}/rank`, 'POST')).body.ready, false);
  const f = (await j(`/reviews/${rid}/chart-fields`, 'POST', { name: 'Country' })).body[0];
  assert.equal((await j(`/records/${a}/chart/${f.id}`, 'PUT', { value: 'Kenya, East Africa' })).status, 200);
  assert.equal((await j(`/records/${a}/fulltext`, 'PUT', { decision: 'keep' })).status, 200);
  assert.equal((await j(`/records/99999/fulltext`, 'PUT', { decision: 'keep' })).status, 404);
  const bytes = Buffer.from(await (await fetch(`${base}/api/reviews/${rid}/chart.csv`)).arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 BOM so Excel reads accents');
  const csv = bytes.toString('utf8');
  assert.ok(csv.includes('id,title'));
  assert.match(csv, /"Kenya, East Africa"/);
  assert.equal((await j(`/reviews/${rid}/prisma`)).body.included, 1);
  assert.equal((await j(`/reviews/${rid}/methods`)).status, 200);
  assert.equal((await j(`/reviews/${rid}/duplicate-candidates`)).status, 200);
});
