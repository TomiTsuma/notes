/**
 * Text and sections from a retrieved copy.
 *
 *   JATS XML (Europe PMC)  real sections, taken as they are
 *   PDF                    per-page text from PDF.js (unpdf); sections are guessed from heading lines
 *
 * Only page text is stored for PDFs. Sections are derived when read, so a better heading rule applies to everything
 * already retrieved without downloading it again.
 */
import { extractText, getDocumentProxy } from 'unpdf';

const MAX_PAGES = 150; // theses and proceedings volumes

export async function pdfPages(buffer) {
  const pdf = await getDocumentProxy(new Uint8Array(buffer), { verbosity: 0 });
  try {
    const { text } = await extractText(pdf, { mergePages: false });
    return text.slice(0, MAX_PAGES).map(tidy);
  } finally {
    await pdf.destroy?.();
  }
}

const tidy = (s) => String(s)
  .normalize('NFKC') // ligatures (ﬁ) to plain letters
  .replace(/(\p{Ll})-\n(\p{Ll})/gu, '$1$2') // words split across lines
  .replace(/[ \t]+/g, ' ')
  .replace(/\n{3,}/g, '\n\n')
  .trim();

// ------------------------------------------------------------------------------------------ section kinds
const KINDS = [
  ['abstract', /^abstract$/],
  ['introduction', /^(introduction|background and motivation)/],
  ['related', /^(related|prior|previous) (work|studies|research)|^background|^preliminar/],
  ['methods', /method|^approach|^model(s| architecture)?$|^proposed|^framework|^materials|^experimental (section|procedures|methods)|^formulation|^implementation/],
  ['results', /result|^experiment|^evaluation|^benchmark|^empirical|^ablation|^case stud/],
  ['discussion', /^discussion|^limitation|^analysis/],
  ['conclusion', /^conclu|^concluding|^summary|^outlook|^future work/],
  ['references', /^(references|bibliography|literature cited)$/],
  ['other', /^(appendix|acknowledg|supplementary|supporting information|data availability|code availability|author contribution|competing interest|conflicts? of interest|funding)/],
];
export const SECTION_KINDS = [...KINDS.map(([k]) => k).filter((k) => k !== 'other'), 'other'];
export const kindOf = (title) => KINDS.find(([, re]) => re.test(String(title).toLowerCase().trim()))?.[0] || null;

const NUMBERED = /^(?<num>\d{1,2}(?:\.\d{1,2}){0,2}|[IVX]{1,4})\.?\s+(?<title>\p{Lu}[^\n]{1,80})$/u;

const ROMAN = { I: 1, V: 5, X: 10 };
const sectionNumber = (num) => (/^\d/.test(num)
  ? parseInt(num, 10)
  : [...num].reduce((total, c, i) => total + (ROMAN[num[i + 1]] > ROMAN[c] ? -ROMAN[c] : ROMAN[c]), 0));

/** Is this line a heading? Returns {title, level, kind} or null. Deliberately strict: a miss only merges two sections. */
function heading(line) {
  const t = line.trim();
  if (t.length < 3 || t.length > 90 || /[.,;:]$/.test(t)) return null;
  const m = NUMBERED.exec(t);
  if (m) {
    const { num, title } = m.groups;
    // table rows and reference entries also start with a number
    if (/\d{3,}|[=|%]|\bet al\b/.test(title) || title.split(' ').length > 10 || Number(num) > 15) return null;
    return { title: t, level: num.split('.').length, number: sectionNumber(num), kind: kindOf(title) };
  }
  // unnumbered: only the usual section names, on a line of their own
  if (t.split(' ').length <= 4 && /^\p{Lu}/u.test(t) && kindOf(t)) return { title: t, level: 1, kind: kindOf(t) };
  return null;
}

/** @returns {{title:string, kind:string, page:number, text:string}[]} */
export function sectionsFromPages(pages) {
  const sections = [];
  let current = { title: '(front matter)', kind: 'abstract', page: 1, lines: [] };
  let parentKind = 'other';
  let last = 0; // number of the latest top-level numbered section
  let inReferences = false;
  pages.forEach((page, i) => {
    for (const line of page.split('\n')) {
      let h = heading(line);
      // numbered lists, captions and reference entries look like headings; real section numbers run in order
      if (h?.number !== undefined) {
        const inOrder = h.level > 1 ? !last || h.number === last : h.number > last && (h.number <= last + 2 || h.kind);
        if (inReferences || !inOrder) h = null;
        else if (h.level === 1) last = h.number;
      }
      if (!h) {
        current.lines.push(line);
        continue;
      }
      // a subsection without a telling name belongs to its parent: "3.1 Noise schedule" is part of "3 Methods"
      const kind = h.kind || (h.level > 1 ? parentKind : 'other');
      if (h.level === 1) parentKind = kind;
      if (kind === 'references') inReferences = true;
      else if (h.level === 1) inReferences = false; // an appendix after the references
      sections.push(current);
      current = { title: h.title, kind, page: i + 1, lines: [] };
    }
  });
  sections.push(current);
  return sections.map(({ lines, ...s }) => ({ ...s, text: lines.join('\n').trim() })).filter((s) => s.text || s.title !== '(front matter)');
}

// ------------------------------------------------------------------------------------------ JATS
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s) => s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, e) => {
  if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? all;
  const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return code <= 0x10ffff ? String.fromCodePoint(code) : all;
});
const SKIP = new Set(['ref-list', 'tex-math', 'fn-group', 'object-id', 'journal-meta', 'contrib-group', 'aff', 'label']);
const BLOCK = new Set(['p', 'title', 'caption', 'list-item', 'tr', 'disp-formula']);

/** A small tag walker: enough for JATS, without an XML library. */
export function sectionsFromJats(xml) {
  const sections = [];
  let current = null;
  let inContent = false; // inside <abstract> or <body>
  let skip = 0;
  let depth = 0; // of <sec>
  let title = null; // collecting the heading of the section just opened
  let wantTitle = false;
  const open = (name, kind) => {
    current = { title: name, kind, page: 0, text: '' };
    sections.push(current);
  };
  for (const [token] of String(xml).replace(/<!--[\s\S]*?-->/g, '').matchAll(/<[^>]*>|[^<]+/g)) {
    if (token[0] !== '<') {
      if (!inContent || skip) continue;
      if (title !== null) title += token;
      else if (current) current.text += decode(token).replace(/\s+/g, ' ');
      continue;
    }
    const closing = token[1] === '/';
    const name = token.slice(closing ? 2 : 1).match(/^[\w:-]+/)?.[0];
    if (!name) continue;
    const selfClosing = token.endsWith('/>');
    if (SKIP.has(name)) {
      if (!selfClosing) skip += closing ? -1 : 1;
      continue;
    }
    if (name === 'abstract' || name === 'body') {
      inContent = !closing;
      if (!closing) open(name === 'abstract' ? 'Abstract' : 'Body', name === 'abstract' ? 'abstract' : 'other');
      continue;
    }
    if (!inContent || skip) continue;
    if (name === 'sec' && !selfClosing) {
      if (closing) depth--;
      else {
        depth++;
        const type = token.match(/sec-type="([^"]+)"/)?.[1] || '';
        const parent = depth > 1 ? current?.kind : null;
        const inAbstract = current?.kind === 'abstract' && depth === 1 && !type;
        if (!inAbstract) {
          open('(untitled)', kindOf(type.split('|')[0]) || parent || 'other');
          wantTitle = true;
        }
      }
    } else if (name === 'title') {
      if (!closing && wantTitle) title = '';
      else if (closing && title !== null) {
        current.title = decode(title).replace(/\s+/g, ' ').trim();
        if (current.kind === 'other') current.kind = kindOf(current.title) || 'other';
        title = null;
        wantTitle = false;
      } else if (closing && current) current.text += '\n';
    } else if (current && BLOCK.has(name) && closing) current.text += '\n';
    else if (current && (name === 'td' || name === 'th') && closing) current.text += ' | ';
  }
  return sections.map((s) => ({ ...s, text: s.text.replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim() })).filter((s) => s.text);
}

// ------------------------------------------------------------------------------------------ is it the right paper?
/** Share of the title's longer words found near the start. A wrong PDF behind a link would otherwise be screened. */
export function titleMatches(title, text) {
  const norm = (s) => String(s).normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const words = String(title).split(/\s+/).map(norm).filter((w) => w.length > 3);
  if (!words.length) return true;
  const head = norm(text.slice(0, 8000));
  return words.filter((w) => head.includes(w)).length / words.length >= 0.7;
}
