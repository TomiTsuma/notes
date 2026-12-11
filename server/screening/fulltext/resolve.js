/**
 * Where can an open copy of a record be had? Asks OpenAlex (whose open-access data includes Unpaywall's), Europe PMC,
 * Semantic Scholar and arXiv, none of which need an email address or key for these lookups.
 *
 * Records without a DOI are matched by title, and only an exact match after normalisation counts: a near match is
 * very likely a different paper.
 */
import { normTitle } from '../parse.js';

const enc = encodeURIComponent;
const json = async (get, url) => {
  const res = await get(url, { accept: 'application/json', maxBytes: 4 * 1024 * 1024, timeoutMs: 15_000 });
  if (res.status === 404) return null;
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  return JSON.parse(res.body.toString('utf8'));
};
const arxivIdFrom = (s) => String(s || '').match(/(?:10\.48550\/arxiv\.|arxiv\.org\/(?:abs|pdf)\/)(\d{4}\.\d{4,5}|[a-z-]+\/\d{7})/i)?.[1] || null;
// punctuation in a title breaks the providers' query syntax
const queryWords = (title) => String(title).replace(/[^\p{L}\p{N}]+/gu, ' ').trim().slice(0, 250);

/** Order in which copies are tried: structured text first, then repositories that allow automated download. */
const ROUTE_ORDER = ['europepmc-xml', 'arxiv', 'europepmc', 'openalex', 'semanticscholar', 'publisher'];

/**
 * @param {{doi?:string, title:string, url?:string}} record
 * @param {Function} get safeGet, or a fake in tests
 * @returns {Promise<{oaStatus:string, candidates:{url:string, route:string, kind:'jats'|'pdf', license:string}[], lookupFailed:boolean}>}
 *   lookupFailed: no index answered, so "nothing found" says nothing about the paper
 */
export async function resolveFullText(record, get) {
  const doi = String(record.doi || '').trim();
  const wanted = normTitle(record.title);
  const sameTitle = (t) => normTitle(t || '') === wanted;
  const candidates = [];
  const add = (url, route, license = '', kind = 'pdf') => {
    if (/^https?:\/\//i.test(url || '') && !candidates.some((c) => c.url === url)) candidates.push({ url, route, kind, license: license || '' });
  };
  let oaStatus = '';
  let arxivId = arxivIdFrom(doi) || arxivIdFrom(record.url);
  let answered = 0;
  const ask = async (fn) => {
    try {
      await fn();
      answered++;
    } catch {
      // one index being down or rate limited must not lose what the others know
    }
  };

  const openAlex = ask(async () => {
    const work = doi
      ? await json(get, `https://api.openalex.org/works/https://doi.org/${enc(doi)}`)
      : (await json(get, `https://api.openalex.org/works?filter=title.search:${enc(queryWords(record.title))}&per-page=5`))?.results?.find((w) => sameTitle(w.title));
    if (!work) return;
    oaStatus = work.open_access?.oa_status || '';
    for (const loc of [work.best_oa_location, ...(work.locations || [])].filter(Boolean)) {
      arxivId ||= arxivIdFrom(loc.pdf_url) || arxivIdFrom(loc.landing_page_url);
      if (loc.pdf_url) add(loc.pdf_url, 'openalex', loc.license);
      else if (loc.is_oa) add(loc.landing_page_url, 'publisher', loc.license); // may lead to a PDF link
    }
  });

  const europePmc = ask(async () => {
    const query = doi ? `DOI:"${doi}"` : `TITLE:"${queryWords(record.title)}"`;
    const found = await json(get, `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${enc(query)}&format=json&resultType=core&pageSize=5`);
    const hit = found?.resultList?.result?.find((r) => (doi ? String(r.doi || '').toLowerCase() === doi.toLowerCase() : sameTitle(r.title)));
    if (!hit?.pmcid || hit.isOpenAccess !== 'Y') return;
    add(`https://www.ebi.ac.uk/europepmc/webservices/rest/${hit.pmcid}/fullTextXML`, 'europepmc-xml', hit.license, 'jats');
    add(`https://europepmc.org/backend/ptpmcrender.fcgi?accid=${hit.pmcid}&blobtype=pdf`, 'europepmc', hit.license);
  });

  const semanticScholar = doi && ask(async () => {
    const paper = await json(get, `https://api.semanticscholar.org/graph/v1/paper/DOI:${enc(doi)}?fields=externalIds,openAccessPdf`);
    arxivId ||= paper?.externalIds?.ArXiv || null;
    add(paper?.openAccessPdf?.url, 'semanticscholar', paper?.openAccessPdf?.license);
  });
  await Promise.all([openAlex, europePmc, semanticScholar]);

  // arXiv's title search is slow, so it is the fallback for records nothing else has a copy of
  if (!arxivId && !candidates.length) {
    await ask(async () => {
      const res = await get(`https://export.arxiv.org/api/query?search_query=${enc(`ti:"${queryWords(record.title)}"`)}&max_results=5`, { maxBytes: 2 * 1024 * 1024 });
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      for (const [, entry] of res.body.toString('utf8').matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
        if (!sameTitle(entry.match(/<title>([\s\S]*?)<\/title>/)?.[1]?.replace(/\s+/g, ' '))) continue;
        arxivId = arxivIdFrom(entry.match(/<id>([\s\S]*?)<\/id>/)?.[1]);
        break;
      }
    });
  }
  if (arxivId) {
    add(`https://arxiv.org/pdf/${arxivId}`, 'arxiv');
    if (!oaStatus || oaStatus === 'closed') oaStatus = 'green';
  }

  candidates.sort((a, b) => ROUTE_ORDER.indexOf(a.route) - ROUTE_ORDER.indexOf(b.route));
  return { oaStatus: oaStatus || 'unknown', candidates, lookupFailed: answered === 0 };
}
