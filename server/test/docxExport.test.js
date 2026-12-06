/**
 * The Word exporter on its own: zip round trip, style detection, section-break handling, and (when the files are on
 * this machine) the real journal templates. No database.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readZipEntries, writeZip, crc32 } from '../writing/zip.js';
import { detectStyleProfile, renderDocx, wordsIn } from '../writing/docxExport.js';

const sec = (title, draft = '', children = [], figures = []) => ({ title, draft, children, figures });
const paragraphs = (buf) => {
  const xml = readZipEntries(buf).find((e) => e.name === 'word/document.xml').data.toString('utf8');
  return {
    xml,
    paras: [...xml.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)].map((m) => ({
      style: /<w:pStyle w:val="([^"]+)"/.exec(m[0])?.[1] || '',
      sect: m[0].includes('<w:sectPr'),
      text: [...m[0].matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((t) => t[1]).join(''),
    })),
  };
};

test('zip: entries survive a write/read round trip byte for byte, including non-ASCII names and stored files', () => {
  const entries = [
    { name: 'a.txt', data: Buffer.from('hello hello hello hello hello hello') },
    { name: 'dir/ünï.xml', data: Buffer.from('<x>é</x>') },
    { name: 'tiny', data: Buffer.from('z') },
    { name: 'empty', data: Buffer.alloc(0) },
    { name: 'bin', data: Buffer.from([0, 255, 1, 254, 2, 253]) },
  ];
  const back = readZipEntries(writeZip(entries));
  assert.deepEqual(back.map((e) => e.name), entries.map((e) => e.name));
  entries.forEach((e, i) => assert.ok(back[i].data.equals(e.data), e.name));
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926, 'standard CRC-32 check value');
  assert.throws(() => readZipEntries(Buffer.from('not a zip')), /not a Word file/);
});

test('words are counted the way an author counts them', () => {
  assert.equal(wordsIn(''), 0);
  assert.equal(wordsIn(null), 0);
  assert.equal(wordsIn('  one   two\nthree\t four '), 4);
});

/** Front matter, then a section break (single column), then a two-column body: the shape of the JCIM template. */
function twoPartTemplate() {
  const P = (style, text = '') => `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr>${text ? `<w:r><w:t>${text}</w:t></w:r>` : ''}</w:p>`;
  const style = (id, name) => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/></w:style>`;
  return writeZip([
    { name: '[Content_Types].xml', data: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml"/></Types>' },
    { name: 'word/styles.xml', data: `<w:styles>${[style('PTitle', 'Paper Title'), style('Heading1', 'heading 1'), style('PBodyFirst', 'Paper Body First'), style('PBody', 'Paper Body'), style('PAbstract', 'Paper Abstract'), style('PRef', 'Paper Reference')].join('')}</w:styles>` },
    {
      name: 'word/document.xml',
      data: '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
        P('PTitle', '[Title]') + P('PAbstract', '') +
        '<w:p><w:pPr><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:cols w:num="1"/></w:sectPr></w:pPr></w:p>' +
        P('Heading1', 'Introduction') + P('PBodyFirst') + P('Heading1', 'Methods') + P('PBodyFirst') +
        P('Heading1', 'Acknowledgments') + P('PBody', 'TEMPLATE-LEFTOVER-TEXT') + P('Heading1', 'References') + P('PRef') +
        '<w:sectPr w:rsidR="00FC693F"><w:type w:val="continuous"/><w:pgSz w:w="12240" w:h="15840"/><w:cols w:num="2" w:space="360"/></w:sectPr></w:body></w:document>',
    },
  ]);
}

test('a template with a section break keeps it: front matter before it, body after, final layout last; no template text leaks', () => {
  const tpl = twoPartTemplate();
  const profile = detectStyleProfile(tpl);
  assert.equal(profile.title, 'PTitle');
  assert.equal(profile.bodyFirst, 'PBodyFirst');
  assert.equal(profile.body, 'PBody', 'the sibling of "...First" is used for the paragraphs after the first');
  assert.equal(profile.abstract, 'PAbstract');
  assert.equal(profile.reference, 'PRef');
  const doc = { title: 'T', sections: [sec('Introduction', 'One.\n\nTwo.'), sec('Abstract', 'Short abstract.'), sec('Methods', 'M.'), sec('References')] };
  const { xml, paras } = paragraphs(renderDocx({ doc, template: tpl, profile, references: ['Ref A.'] }));
  assert.doesNotMatch(xml, /TEMPLATE-LEFTOVER-TEXT/, 'regression: the final section settings were once matched from the FIRST sectPr, dragging the template body back in');
  assert.deepEqual(paras.map((p) => p.style || (p.sect ? '(section break)' : '')), [
    'PTitle', 'Heading1', 'PAbstract', '(section break)',                  // front matter, then the break
    'Heading1', 'PBodyFirst', 'PBody', 'Heading1', 'PBodyFirst', 'Heading1', 'PRef',
  ]);
  assert.equal(paras[1].text, 'Abstract', 'the Abstract section moved in front of the section break');
  assert.equal((xml.match(/<w:sectPr[ >]/g) || []).length, 2, 'exactly the break and the final layout');
  assert.match(xml, /<w:cols w:num="1"\/>[\s\S]*<w:cols w:num="2" w:space="360"\/><\/w:sectPr><\/w:body>/);
  assert.match(xml, /w:rsidR="00FC693F"/, 'the final section properties are copied intact');
});

test('text is escaped, control characters dropped, tabs and line breaks kept; styles the template lacks are simply omitted', () => {
  const doc = { title: 'A & B <C>', sections: [sec('S', 'x < y & z\u0007\tafter tab\nnew line')] };
  const { paras, xml } = paragraphs(renderDocx({ doc, template: null, profile: null }));
  assert.equal(paras[0].text, 'A &amp; B &lt;C&gt;');
  assert.match(xml, /x &lt; y &amp; z<\/w:t><w:tab\/>/);
  assert.match(xml, /<w:br\/>/);
  assert.doesNotMatch(xml, /\u0007/);
  // a minimal template with no body style at all: paragraphs carry no pStyle instead of a dangling one
  const bare = writeZip([
    { name: 'word/styles.xml', data: '<w:styles><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>' },
    { name: 'word/document.xml', data: '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>H</w:t></w:r></w:p></w:body></w:document>' },
  ]);
  const out = paragraphs(renderDocx({ doc: { title: 'T', sections: [sec('S', 'body')] }, template: bare }));
  assert.ok(out.paras.every((p) => p.style === '' || p.style === 'Heading1'));
  assert.equal(out.paras.find((p) => p.text === 'body').style, '');
  assert.throws(() => renderDocx({ doc, template: writeZip([{ name: 'x.txt', data: 'no body here' }]) }), /no document body/);
});

test('figures are numbered per kind and shown as caption plus a highlighted placeholder', () => {
  const doc = { title: 'T', sections: [sec('Results', 'Text.', [], [
    { kind: 'figure', title: 'A', description: 'a' }, { kind: 'diagram', title: 'B', description: 'b' }, { kind: 'table', title: 'C', description: 'c' }, { kind: 'chart', title: '', description: 'd' },
  ])] };
  const { paras } = paragraphs(renderDocx({ doc, template: null }));
  const captions = paras.filter((p) => p.style === 'Caption').map((p) => p.text);
  assert.deepEqual(captions, ['Figure 1. A', 'Figure 2. B', 'Table 1. C', 'Figure 3.'], 'figures, diagrams and charts share one count; tables have their own');
});

// ------------------------------------------------------------------------------------------ the real journal templates
const DIR = process.env.CHLIO_TEMPLATE_DIR || 'C:/Users/tsuma.thomas/Documents/Custom Office Templates';
const real = (name) => (fs.existsSync(`${DIR}/${name}`) ? fs.readFileSync(`${DIR}/${name}`) : null);
const REAL_DOC = { title: 'Steering activations for safety', sections: [
  sec('Abstract', 'We study steering.'), sec('Introduction', 'First.\n\nSecond.', [sec('Background', 'Bg.')]), sec('Methods', '', [], [{ kind: 'diagram', title: 'Pipeline', description: 'boxes' }]), sec('References'),
] };

test('real template: Briefings in Bioinformatics', { skip: !real('Briefings_in_Bioinformatics_template.dotx') && 'template not on this machine' }, () => {
  const tpl = real('Briefings_in_Bioinformatics_template.dotx');
  const p = detectStyleProfile(tpl);
  assert.deepEqual([p.title, p.bodyFirst, p.abstract, p.reference, p.caption], ['Title', 'BIBBody', 'BIBAbstract', 'BIBReference', 'Caption']);
  const { paras, xml } = paragraphs(renderDocx({ doc: REAL_DOC, template: tpl, profile: p, references: ['Smith (2020). A.'] }));
  assert.ok(paras.some((x) => x.style === 'BIBAbstract' && x.text === 'We study steering.'));
  assert.ok(paras.some((x) => x.style === 'BIBBody' && x.text === 'First.'));
  assert.ok(paras.some((x) => x.style === 'BIBReference' && x.text === 'Smith (2020). A.'));
  assert.doesNotMatch(xml, /TEMPLATE GUIDANCE|Metric 1/, 'the journal\'s grey guidance and sample table are gone');
  assert.match(xml, /<w:footerReference/, 'the footer wiring is kept');
  assert.match(xml, /<w:lnNumType/, 'the template\'s line numbering is kept');
});

test('real template: JCIM keeps single-column front matter and two-column body', { skip: !real('jcim.dotx') && 'template not on this machine' }, () => {
  const tpl = real('jcim.dotx');
  const p = detectStyleProfile(tpl);
  assert.deepEqual([p.title, p.bodyFirst, p.body, p.abstract, p.reference], ['JCIMTitle', 'JCIMBodyFirst', 'JCIMBody', 'JCIMAbstract', 'JCIMReference']);
  const { paras, xml } = paragraphs(renderDocx({ doc: REAL_DOC, template: tpl, profile: p, references: ['Smith (2020). A.'] }));
  assert.doesNotMatch(xml, /Associated Content|Author Information|Corresponding author/i, 'regression: the template body used to leak into the output');
  const breakAt = paras.findIndex((x) => x.sect);
  assert.ok(breakAt > 0 && paras.slice(0, breakAt).some((x) => x.text === 'We study steering.'), 'the abstract sits in the single-column front matter');
  assert.equal((xml.match(/<w:sectPr[ >]/g) || []).length, 2);
  assert.match(xml.slice(xml.lastIndexOf('<w:sectPr')), /<w:cols w:num="2"/);
});
