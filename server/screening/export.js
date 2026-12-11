/**
 * Bulk export of one decision list: many records in one response, with the identifiers needed to fetch full text or
 * to load a reference manager. Read-only.
 *
 * Paging is by record id (keyset), not offset: while someone is screening, records move between views, and an offset
 * would then skip or repeat rows.
 */
export const EXPORT_FIELDS = ['id', 'doi', 'title', 'year', 'venue', 'source', 'pmid', 'url', 'authors', 'abstract', 'tags', 'researcher_decision', 'researcher_reason', 'claude_decision', 'claude_reason', 'fulltext_status', 'claude_fulltext_decision'];
const DEFAULT_FIELDS = ['id', 'doi', 'title', 'year'];
const DISAGREEMENT_FIELDS = ['researcher_decision', 'claude_decision', 'claude_reason'];
const MAX_ROWS = 500;
const MAX_CHARS = 60_000; // MCP clients cut off very large tool results

// Record text comes from third-party databases: keep one row per line, and stop it closing the <records> wrapper.
const clean = (v) => String(v ?? '').replace(/[\t\r\n]+/g, ' ').replace(/</g, '&lt;');

export function createExport({ db, listRecords, ServiceError }) {
  /** PubMed ids, from the record itself or from a PubMed duplicate merged into it. */
  function pmids(ids) {
    const rows = db
      .prepare(
        `SELECT COALESCE(dup_of, id) AS id, source_id AS pmid FROM review_records
         WHERE source LIKE '%pubmed%' AND source_id IS NOT NULL AND COALESCE(dup_of, id) IN (SELECT value FROM json_each(?))`
      )
      .all(JSON.stringify(ids));
    return new Map(rows.filter((r) => /^\d+$/.test(r.pmid)).map((r) => [r.id, r.pmid]));
  }

  /** record id -> {status, decision} for the full-text columns. */
  function fulltextOf(ids) {
    const rows = db
      .prepare(
        `SELECT j.value AS id, f.status, d.decision FROM json_each(?) j
         LEFT JOIN review_fulltext f ON f.record_id = j.value LEFT JOIN review_ft_suggestions d ON d.record_id = j.value`
      )
      .all(JSON.stringify(ids));
    return new Map(rows.map((r) => [r.id, r]));
  }

  const tsvValue = (field, r, ctx) => ({
    id: r.id,
    doi: r.doi,
    title: r.title,
    year: r.year,
    venue: r.venue,
    source: r.source,
    pmid: ctx.pmid.get(r.id),
    url: r.url,
    authors: r.authors,
    abstract: r.abstract,
    tags: (ctx.claude ? r.aiTags : r.tags).map((t) => t.name).join('; '),
    researcher_decision: r.decision,
    researcher_reason: r.decisionReason,
    claude_decision: r.suggestion?.decision,
    claude_reason: r.suggestion?.reason,
    fulltext_status: ctx.fulltext.get(r.id)?.status,
    claude_fulltext_decision: ctx.fulltext.get(r.id)?.decision,
  })[field];

  const risEntry = (r) => [
    'TY  - JOUR',
    `TI  - ${clean(r.title)}`,
    ...String(r.authors || '').split(';').map((a) => a.trim()).filter(Boolean).map((a) => `AU  - ${clean(a)}`),
    r.year ? `PY  - ${r.year}` : null,
    r.venue ? `JO  - ${clean(r.venue)}` : null,
    r.doi ? `DO  - ${clean(r.doi)}` : null,
    r.url ? `UR  - ${clean(r.url)}` : null,
    `ID  - ${r.id}`,
    'ER  - ',
  ].filter(Boolean).join('\n');

  /**
   * @param {object} q list ('mine'|'ai'), view (all|undecided|keep|drop|maybe|keep_or_maybe|disagreements), tag,
   *   missingTag, fields, format ('tsv'|'ris'), cursor, limit, maxChars
   * @returns {{total:number, count:number, nextCursor:number|null, body:string}} total ignores the cursor
   */
  function exportRecords(reviewId, { list = 'mine', view = 'all', tag, missingTag, fields, format = 'tsv', cursor, limit = MAX_ROWS, maxChars = MAX_CHARS } = {}) {
    const disagreements = view === 'disagreements';
    const columns = fields?.length ? fields : [...DEFAULT_FIELDS, ...(disagreements ? DISAGREEMENT_FIELDS : [])];
    const unknown = columns.find((f) => !EXPORT_FIELDS.includes(f));
    if (unknown) throw new ServiceError(`Unknown field "${unknown}". Fields: ${EXPORT_FIELDS.join(', ')}.`);

    const filter = { list, view: disagreements ? 'all' : view, aiDisagrees: disagreements, tag, missingTag, maxPage: MAX_ROWS };
    const size = Math.min(Math.max(parseInt(limit, 10) || MAX_ROWS, 1), MAX_ROWS);
    const total = listRecords(reviewId, { ...filter, limit: 1 }).total;
    const page = listRecords(reviewId, { ...filter, afterId: cursor, limit: size });
    const ctx = { claude: list === 'ai', pmid: columns.includes('pmid') ? pmids(page.records.map((r) => r.id)) : new Map(), fulltext: fulltextOf(page.records.map((r) => r.id)) };
    const render = format === 'ris' ? risEntry : (r) => columns.map((f) => clean(tsvValue(f, r, ctx))).join('\t');

    const out = [];
    let chars = 0;
    for (const r of page.records) {
      const entry = render(r);
      if (out.length && chars + entry.length > maxChars) break; // always at least one, so paging advances
      chars += entry.length + 1;
      out.push(entry);
    }
    const more = page.total > out.length; // page.total counts everything after the cursor
    return {
      total,
      count: out.length,
      nextCursor: more ? page.records[out.length - 1].id : null,
      body: (format === 'ris' ? out : [columns.join('\t'), ...out]).join('\n'),
    };
  }

  return { exportRecords };
}
