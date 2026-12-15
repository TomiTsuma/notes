// Run: node --test src/utils/paperRefs.test.ts     (Node 22.6+ strips the types; excluded from tsc, see tsconfig.app.json)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { humanizePaperIds, paperLabel } from './paperRefs.ts';

const papers = [
  { id: 'paper-mx6k2-ab12', title: 'Equivariant diffusion for molecule generation', authors: 'Hoogeboom, E; Satorras, V', year: 2022 },
  { id: 'paper-mx6k2-ab1', title: 'Short', authors: '', year: undefined },
];

test('label is first author, year and a shortened title', () => {
  assert.equal(paperLabel(papers[0]), 'Hoogeboom 2022 (Equivariant diffusion for molecule generation)');
  assert.equal(paperLabel({ ...papers[0], title: 'x'.repeat(80) }), `Hoogeboom 2022 (${'x'.repeat(50)}…)`);
  assert.equal(paperLabel(papers[1]), 'n.a. (Short)');
});

test('known ids are replaced, with or without backticks, and unknown ids are left alone', () => {
  const out = humanizePaperIds('1. Cover `paper-mx6k2-ab12` first\n- then paper-mx6k2-ab1, not paper-zzz', papers);
  assert.match(out, /Cover Hoogeboom 2022 \(Equivariant diffusion for molecule generation\) first/);
  assert.match(out, /then n\.a\. \(Short\), not paper-zzz/);
});

test('an id that is a prefix of another id does not clobber the longer one', () => {
  assert.equal(humanizePaperIds('paper-mx6k2-ab12', papers), paperLabel(papers[0]));
});

test('no papers or no text returns the input unchanged', () => {
  assert.equal(humanizePaperIds('paper-x', []), 'paper-x');
  assert.equal(humanizePaperIds('', papers), '');
});
