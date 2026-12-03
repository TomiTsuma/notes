/**
 * Parsing and normalising bibliographic records. Pure functions, no database, no dependencies.
 *
 *   parseRecords(text, filename)  ->  [{ title, abstract, authors, year, doi, venue, url, keywords, source, sourceId }]
 *
 * CSV headers are matched by alias, so the exports of the search scripts (ACM, OpenAlex/Europe PMC,
 * PubMed, Scopus), Rayyan CSV exports and generic CSVs all load without configuration.
 */

/** RFC 4180 CSV -> array of rows (handles quotes, doubled quotes, CRLF, embedded newlines, BOM). */
export function parseCsv(input) {
  const s = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) {
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }
  return rows;
}

const ALIASES = {
  title: ['title', 'article title', 'article_title', 'ti', 'primary title'],
  abstract: ['abstract', 'ab', 'abstract note', 'n2'],
  authors: ['authors', 'author', 'au', 'creators'],
  year: ['year', 'py', 'publication year', 'publication_year'],
  date: ['publication_date', 'publication date', 'date', 'pubdate'],
  doi: ['doi', 'di'],
  venue: ['publication', 'journal', 'journal_or_server', 'venue', 'source title', 'journal/book', 'jo'],
  url: ['url', 'link', 'acm_url', 'pubmed_url', 'scopus_url'],
  keywords: ['keywords', 'author keywords', 'kw'],
  source: ['source', 'database'],
  sourceId: ['source_id', 'acm_id', 'pmid', 'scopus_eid', 'eid', 'id', 'key', 'openalex_id'],
};

const clean = (v) => {
  const t = String(v ?? '').replace(/\s+/g, ' ').trim();
  return /^(nan|none|null|n\/a)$/i.test(t) ? '' : t;
};

/** Lower-case DOI without URL prefix, or ''. */
export function normDoi(v) {
  const t = clean(v)
    .toLowerCase()
    .replace(/^(https?:\/\/)?(dx\.)?doi\.org\//, '')
    .replace(/^doi:\s*/, '');
  return /^10\.\d{4,9}\/\S+$/.test(t) ? t.replace(/[.,;]+$/, '') : '';
}

/** Title reduced to lower-case letters and digits so formatting differences do not hide a duplicate. */
export function normTitle(v) {
  return clean(v)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function yearOf(...vals) {
  for (const v of vals) {
    const m = clean(v).match(/\b(19|20)\d{2}\b/);
    if (m) return parseInt(m[0], 10);
  }
  return null;
}

function toRecord(get) {
  const title = clean(get('title'));
  const doi = normDoi(get('doi'));
  let url = clean(get('url'));
  if (!url || /api\.elsevier\.com/.test(url)) url = doi ? `https://doi.org/${doi}` : '';
  return {
    title,
    abstract: String(get('abstract') ?? '').replace(/\s+/g, ' ').trim().replace(/^(nan|none|null)$/i, ''),
    authors: clean(get('authors')),
    year: yearOf(get('year'), get('date')),
    doi,
    venue: clean(get('venue')),
    url,
    keywords: clean(get('keywords')),
    source: clean(get('source')),
    sourceId: clean(get('sourceId')),
  };
}

/** Cleans one record given as an object (e.g. typed in by an AI client) exactly like a parsed export row. */
export const recordFromFields = (fields) => toRecord((f) => fields[f] ?? '');

export function parseCsvRecords(text) {
  const rows = parseCsv(text);
  if (rows.length < 2) return [];
  const header = rows[0].map((h) => clean(h).toLowerCase());
  // The first alias (in the order listed above) that exists in the file wins.
  const col = {};
  for (const [field, names] of Object.entries(ALIASES)) {
    col[field] = names.map((n) => header.indexOf(n)).find((i) => i >= 0) ?? -1;
  }
  if (col.title < 0) throw new Error(`No title column found. Headers: ${header.join(', ')}`);
  return rows
    .slice(1)
    .map((r) => toRecord((f) => (col[f] >= 0 ? r[col[f]] : '')))
    .filter((r) => r.title);
}

/** RIS (PubMed, Scopus, EndNote, Zotero exports). */
export function parseRis(text) {
  const out = [];
  let cur = null;
  const flush = () => {
    if (cur) out.push(cur);
    cur = null;
  };
  for (const line of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const m = line.match(/^([A-Z][A-Z0-9])  - ?(.*)$/);
    if (!m) {
      if (cur && cur._last && line.trim()) cur[cur._last] = `${cur[cur._last] || ''} ${line.trim()}`;
      continue;
    }
    const [, tag, val] = m;
    if (tag === 'TY') {
      flush();
      cur = { _authors: [], _kw: [] };
      continue;
    }
    if (!cur) continue;
    if (tag === 'ER') {
      flush();
      continue;
    }
    cur._last = null;
    if (tag === 'TI' || tag === 'T1') {
      cur.title = val;
      cur._last = 'title';
    } else if (tag === 'AB' || tag === 'N2') {
      cur.abstract = val;
      cur._last = 'abstract';
    } else if (tag === 'AU' || tag === 'A1') cur._authors.push(val.trim());
    else if (tag === 'PY' || tag === 'Y1' || tag === 'DA') cur.date = cur.date || val;
    else if (tag === 'DO') cur.doi = val;
    else if (tag === 'JO' || tag === 'JF' || tag === 'T2' || tag === 'JA') cur.venue = cur.venue || val;
    else if (tag === 'UR') cur.url = cur.url || val;
    else if (tag === 'KW') cur._kw.push(val.trim());
    else if (tag === 'ID' || tag === 'AN') cur.sourceId = cur.sourceId || val;
  }
  flush();
  return out
    .map((r) =>
      toRecord((f) => {
        if (f === 'authors') return r._authors.join('; ');
        if (f === 'keywords') return r._kw.join('; ');
        if (f === 'year' || f === 'date') return r.date;
        return r[f] ?? '';
      })
    )
    .filter((r) => r.title);
}

/** Minimal BibTeX: one `@type{key, field = {value}, ...}` entry per record. */
export function parseBibtex(text) {
  const out = [];
  const entryRe = /@(\w+)\s*\{\s*([^,\s]+)\s*,([\s\S]*?)(?=\n@\w+\s*\{|\s*$)/g;
  let m;
  while ((m = entryRe.exec(text))) {
    const fields = {};
    const fieldRe = /(\w+)\s*=\s*(\{((?:[^{}]|\{[^{}]*\})*)\}|"([^"]*)"|(\d+))/g;
    let f;
    while ((f = fieldRe.exec(m[3]))) fields[f[1].toLowerCase()] = (f[3] ?? f[4] ?? f[5] ?? '').replace(/[{}]/g, '');
    const authors = (fields.author || '').split(/\s+and\s+/).join('; ');
    out.push(
      toRecord((k) => {
        if (k === 'authors') return authors;
        if (k === 'venue') return fields.journal || fields.booktitle || '';
        if (k === 'sourceId') return m[2];
        return fields[k] ?? '';
      })
    );
  }
  return out.filter((r) => r.title);
}

/** Picks the parser from the file name, falling back to sniffing the content. */
export function parseRecords(text, filename = '') {
  const ext = filename.toLowerCase().split('.').pop();
  if (ext === 'ris' || /^TY {2}- /m.test(text.slice(0, 2000))) return parseRis(text);
  if (ext === 'bib' || ext === 'bibtex' || /^@\w+\s*\{/m.test(text.slice(0, 500))) return parseBibtex(text);
  return parseCsvRecords(text);
}
