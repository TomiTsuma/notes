/**
 * Word export for the paper planner: writes the researcher's drafts into a .docx that uses an imported Word template
 * (.dotx / .docx), or into a plain default layout when no template is attached.
 *
 * How it works with a template: the template zip is opened, only the body of word/document.xml is replaced, and
 * everything else is kept (styles, numbering, headers and footers, page size, columns, line numbering, theme). The
 * main part's content type is switched from "template" to "document" so Word opens a normal document, not the template.
 *
 * Journal templates do not use plain "Normal" for body text; they carry their own styles (BIBBody, JCIMBodyFirst, ...).
 * detectStyleProfile() finds which of the template's styles play the roles title / headings / body / abstract / caption,
 * by looking at how the template's own sample text is styled.
 *
 * Text is exported as plain paragraphs: a blank line starts a new paragraph, a single newline becomes a line break.
 * Figures and diagrams are not embedded; each becomes a caption plus a highlighted placeholder to replace in Word.
 */
import { readZipEntries, writeZip } from './zip.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
const unxml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const CT_TEMPLATE = /application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.template\.main\+xml/;
const CT_DOCUMENT = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';

/** style id -> display name, and style id -> "paragraph" | "character" | ... */
function styleNames(stylesXml) {
  const names = new Map();
  const types = new Map();
  for (const m of stylesXml.matchAll(/<w:style\b([^>]*)>\s*<w:name w:val="([^"]+)"/g)) {
    const id = /w:styleId="([^"]+)"/.exec(m[1])?.[1];
    if (!id) continue;
    names.set(id, m[2]);
    types.set(id, /w:type="([^"]+)"/.exec(m[1])?.[1] || 'paragraph');
  }
  return { names, types };
}

const paragraphsOf = (docXml) =>
  [...docXml.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)].map((m) => ({
    xml: m[0],
    style: /<w:pStyle w:val="([^"]+)"/.exec(m[0])?.[1] || '',
    text: unxml([...m[0].matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((t) => t[1]).join('')).replace(/\s+/g, ' ').trim(),
  }));

// styles that follow a heading in a template but are not ordinary body text
const NOT_BODY = /guidance|placement|caption|label|keyword|author|affiliat|correspond|articletype|title|abstract|reference|heading|toc|footnote|header|footer|table|note|biograph|cite|funding|declaration|sidebar|box/i;

/**
 * Which of the template's paragraph styles to use for each role. Every id returned exists in the template's styles.xml;
 * a role the template does not have is null (the exporter then falls back to the body style).
 */
export function detectStyleProfile(templateBuffer) {
  const entries = readZipEntries(templateBuffer);
  const get = (n) => entries.find((e) => e.name === n)?.data.toString('utf8') || '';
  return profileFrom(get('word/document.xml'), get('word/styles.xml'));
}

function profileFrom(docXml, stylesXml) {
  const { names, types } = styleNames(stylesXml);
  const has = (id) => !!id && names.has(id) && types.get(id) === 'paragraph';
  const byName = (re) => [...names].find(([id, n]) => types.get(id) === 'paragraph' && (re.test(n) || re.test(id)))?.[0] || null;
  const headings = [1, 2, 3, 4].map((n) => byName(new RegExp(`^heading\\s*${n}$`, 'i')));
  const isHeading = (id) => headings.includes(id) || /^heading\s*[1-9]$/i.test(names.get(id) || id);
  const paras = paragraphsOf(docXml);

  // What the template puts right after its headings. The sample paragraphs are often empty placeholders that only
  // carry the style, so empty ones count; paragraphs without a style (a bare section break) are skipped.
  const counts = new Map();
  let abstractAfterHeading = null;
  let referenceAfterHeading = null;
  let afterHeading = null; // heading text, until the next styled paragraph
  for (const p of paras) {
    if (isHeading(p.style)) { afterHeading = p.text; continue; }
    if (afterHeading === null || !p.style) continue;
    if (/abstract/i.test(afterHeading) && !abstractAfterHeading) abstractAfterHeading = p.style;
    if (/^references?$|bibliograph/i.test(afterHeading) && !referenceAfterHeading) referenceAfterHeading = p.style;
    const label = `${p.style} ${names.get(p.style) || ''}`;
    if (!NOT_BODY.test(label)) counts.set(p.style, (counts.get(p.style) || 0) + 1);
    afterHeading = null;
  }
  let bodyFirst = null;
  let best = 0;
  for (const [id, n] of counts) {
    const score = n + (/body/i.test(`${id} ${names.get(id) || ''}`) ? 0.5 : 0);
    if (score > best) { best = score; bodyFirst = id; }
  }
  if (!has(bodyFirst)) bodyFirst = byName(/^body text$/i) || (has('Normal') ? 'Normal' : null);
  // "JCIMBodyFirst" is the first paragraph after a heading; its sibling "JCIMBody" is for the paragraphs that follow
  const plain = bodyFirst && /First$/.test(bodyFirst) && has(bodyFirst.replace(/First$/, '')) ? bodyFirst.replace(/First$/, '') : bodyFirst;

  const used = [...new Set(paras.map((p) => p.style).filter(Boolean))];
  const titleId = used.find((id) => /^title$/i.test(names.get(id) || '') || (/title$/i.test(id) && !/sub|label|article|cite|short/i.test(id))) || byName(/^title$/i);
  const abstractId = abstractAfterHeading || used.find((id) => /abstract/i.test(id) && !/label|heading/i.test(id)) || null;
  const referenceId = has(referenceAfterHeading) && !/heading|guidance|placement|caption|footnote|endnote/i.test(`${referenceAfterHeading} ${names.get(referenceAfterHeading)}`)
    ? referenceAfterHeading
    : [...names.keys()].find((id) => types.get(id) === 'paragraph' && /reference|bibliograph/i.test(`${id} ${names.get(id)}`) && !/heading|label|title|footnote|endnote|subtle|toc/i.test(`${id} ${names.get(id)}`)) || null;
  return {
    title: has(titleId) ? titleId : null,
    headings: headings.map((h) => (has(h) ? h : null)),
    bodyFirst: has(bodyFirst) ? bodyFirst : null,
    body: has(plain) ? plain : null,
    abstract: has(abstractId) ? abstractId : null,
    caption: byName(/^caption$/i),
    reference: has(referenceId) ? referenceId : null,
  };
}

// ---------------------------------------------------------------------------------------------------------- default layout
const DEFAULT_PROFILE = { title: 'Title', headings: ['Heading1', 'Heading2', 'Heading3', 'Heading4'], bodyFirst: 'Normal', body: 'Normal', abstract: null, caption: 'Caption', reference: null };
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

function defaultEntries() {
  const head = (id, name, size, before, after) =>
    `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="${before}" w:after="${after}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${size}"/></w:rPr></w:style>`;
  return [
    { name: '[Content_Types].xml', data: `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="${CT_DOCUMENT}"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>` },
    { name: '_rels/.rels', data: `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>` },
    { name: 'word/_rels/document.xml.rels', data: `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    {
      name: 'word/styles.xml',
      data: `${XML_HEAD}<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-GB"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>` +
        `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>` +
        head('Title', 'Title', 40, 0, 240) + head('Heading1', 'heading 1', 32, 360, 120) + head('Heading2', 'heading 2', 28, 240, 80) + head('Heading3', 'heading 3', 24, 200, 60) + head('Heading4', 'heading 4', 22, 160, 40) +
        `<w:style w:type="paragraph" w:styleId="Caption"><w:name w:val="caption"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="80"/></w:pPr><w:rPr><w:b/><w:sz w:val="20"/></w:rPr></w:style></w:styles>`,
    },
    { name: 'word/document.xml', data: `${XML_HEAD}<w:document ${W}><w:body><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>` },
  ];
}

// ---------------------------------------------------------------------------------------------------------- building the body
const run = (text, { bold, italic, highlight } = {}) => {
  const props = `${bold ? '<w:b/>' : ''}${italic ? '<w:i/>' : ''}${highlight ? '<w:highlight w:val="yellow"/>' : ''}`;
  const parts = String(text).split('\n').map((line) => line.split('\t').map((seg) => `<w:t xml:space="preserve">${esc(seg)}</w:t>`).join('<w:tab/>'));
  return `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ''}${parts.join('<w:br/>')}</w:r>`;
};
const para = (text, style, opts) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${esc(style)}"/></w:pPr>` : ''}${run(text, opts)}</w:p>`;
const blocks = (text) => String(text || '').replace(/\r\n?/g, '\n').split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);

const wordsIn = (s) => (String(s || '').trim().match(/\S+/g) || []).length;
export { wordsIn };

const firstInlineSectPr = (docXml) => {
  for (const p of paragraphsOf(docXml)) {
    const m = /<w:pPr>[\s\S]*?(<w:sectPr\b[\s\S]*?<\/w:sectPr>)[\s\S]*?<\/w:pPr>/.exec(p.xml);
    if (m) return m[1];
  }
  return null;
};
const DEFAULT_SECT = '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>';
/** The section settings that close the body (page size, margins, columns, footers): the LAST sectPr, and only if nothing follows it. */
const finalSectPr = (docXml) => {
  const body = /<w:body\b[^>]*>([\s\S]*)<\/w:body>/.exec(docXml)?.[1] || '';
  const closing = '</w:sectPr>';
  const end = body.lastIndexOf(closing);
  if (end >= 0 && body.slice(end + closing.length).trim() === '') {
    let start = -1;
    for (const m of body.matchAll(/<w:sectPr[ >]/g)) if (m.index < end) start = m.index; // the last opening tag before the end
    if (start >= 0) return body.slice(start, end + closing.length);
  }
  return /<w:sectPr\b[^>]*\/>\s*$/.exec(body)?.[0].trim() || DEFAULT_SECT;
};

const FIGURE_LABEL = { figure: 'Figure', diagram: 'Figure', chart: 'Figure', table: 'Table', equation: 'Equation', other: 'Item' };

/**
 * @param doc        the document as returned by the writing service (sections with draft and figures)
 * @param template   Buffer of the .dotx/.docx to use, or null for the default layout
 * @param profile    style roles from detectStyleProfile (detected again when missing)
 * @param references formatted reference lines for a "References" section left empty by the author
 */
export function renderDocx({ doc, template, profile, references = [] }) {
  const entries = template ? readZipEntries(template) : defaultEntries();
  const docEntry = entries.find((e) => e.name === 'word/document.xml');
  if (!docEntry) throw new Error('The Word template has no document body.');
  const originalXml = docEntry.data.toString('utf8');
  const stylesXml = entries.find((e) => e.name === 'word/styles.xml')?.data.toString('utf8') || '';
  const sp = template ? (profile && profile.headings ? profile : profileFrom(originalXml, stylesXml)) : DEFAULT_PROFILE;
  const bodyStyle = sp.body || sp.bodyFirst || null;
  const headingStyle = (depth) => sp.headings[Math.min(depth, 4) - 1] || sp.headings.find(Boolean) || null;
  const counters = { Figure: 0, Table: 0, Equation: 0, Item: 0 };

  const sectionXml = (s, depth) => {
    const out = [para(s.title, headingStyle(depth))];
    const isAbstract = /^abstract$/i.test(s.title.trim()) && sp.abstract;
    const textStyle = (i) => (isAbstract ? sp.abstract : i === 0 ? sp.bodyFirst || bodyStyle : bodyStyle);
    const text = blocks(s.draft);
    text.forEach((b, i) => out.push(para(b, textStyle(i))));
    if (!text.length && /^(references?|bibliography)$/i.test(s.title.trim()) && references.length) {
      references.forEach((r) => out.push(para(r, sp.reference || bodyStyle)));
    } else if (!text.length && !s.children.length) {
      out.push(para(`[Not written yet: ${s.title}]`, bodyStyle, { highlight: true }));
    }
    for (const f of s.figures || []) {
      const label = FIGURE_LABEL[f.kind] || 'Item';
      const n = ++counters[label];
      out.push(para(`${label} ${n}.${f.title ? ` ${f.title}` : ''}`, sp.caption || bodyStyle, sp.caption ? undefined : { bold: true }));
      out.push(para(`[Insert ${f.kind} here${f.description ? `: ${f.description.replace(/\s+/g, ' ').slice(0, 300)}` : ''}]`, bodyStyle, { highlight: true }));
    }
    for (const c of s.children) out.push(sectionXml(c, depth + 1));
    return out.join('');
  };

  // Templates with a section break after the front matter (title, abstract) keep it: the front matter goes before it.
  const inline = template ? firstInlineSectPr(originalXml) : null;
  const abstractIdx = doc.sections.findIndex((s) => /^abstract$/i.test(s.title.trim()));
  const front = inline && abstractIdx >= 0 ? [doc.sections[abstractIdx]] : [];
  const rest = doc.sections.filter((s) => !front.includes(s));
  const body = [
    sp.title ? para(doc.title, sp.title) : para(doc.title, headingStyle(1), { bold: true }),
    ...front.map((s) => sectionXml(s, 1)),
    inline ? `<w:p><w:pPr>${inline}</w:pPr></w:p>` : '',
    ...rest.map((s) => sectionXml(s, 1)),
    finalSectPr(originalXml),
  ].join('');

  const newXml = originalXml.replace(/<w:body\b[^>]*>[\s\S]*<\/w:body>/, () => `<w:body>${body}</w:body>`);
  docEntry.data = Buffer.from(newXml, 'utf8');
  const ct = entries.find((e) => e.name === '[Content_Types].xml');
  if (ct) ct.data = Buffer.from(ct.data.toString('utf8').replace(CT_TEMPLATE, CT_DOCUMENT), 'utf8');
  return writeZip(entries);
}
