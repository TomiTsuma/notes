/**
 * Full-text stage: retrieve a copy, keep its text, log what could not be had, and keep Claude's full-text decisions.
 * See docs/design/111226-050000_screening_export_fulltext_design.md (release 2).
 *
 * Invariants:
 *  - Retrieval is a fact about a record, shared by both lists. PRISMA counts it only for records the researcher kept.
 *  - Claude's full-text decisions live in their own table and never touch ft_decision (the researcher's) or Claude's
 *    title/abstract decision.
 *  - Text is stored in the database, which is what the standby replicates. PDFs are files that can be fetched again.
 */
import fs from 'node:fs';
import path from 'node:path';
import { safeGet } from './net.js';
import { resolveFullText } from './resolve.js';
import { pdfPages, sectionsFromJats, sectionsFromPages, titleMatches, SECTION_KINDS } from './extract.js';

export const RETRIEVAL_STATUSES = ['retrieved', 'oa_not_found', 'paywalled', 'ill_requested', 'author_requested', 'unavailable'];
// someone is already chasing these by hand, or has given up: an automatic run leaves them alone
const MANUAL = new Set(['ill_requested', 'author_requested', 'unavailable']);
const MIN_CHARS = 2000; // less than this is a cover page, an abstract, or a scan with no text layer
const latestTa = '(SELECT decision FROM review_suggestions s WHERE s.record_id = rr.id ORDER BY s.id DESC LIMIT 1)';

export function createFullText({ db, tx, requireReview, requireRecord, listCriteria, writableByAi, ServiceError, DECISIONS, uploadsDir, get = safeGet, resolve = resolveFullText }) {
  const row = (recordId) => db.prepare('SELECT * FROM review_fulltext WHERE record_id = ?').get(recordId);

  function ownRecord(reviewId, recordId) {
    const rec = requireRecord(recordId);
    if (rec.review_id !== Number(reviewId)) throw new ServiceError(`Record ${recordId} is not in review ${reviewId}.`);
    if (rec.dup_of != null) throw new ServiceError(`Record ${rec.id} is a merged duplicate of ${rec.dup_of}.`);
    return rec;
  }

  function save(rec, fields) {
    const next = { status: 'oa_not_found', route: '', source_url: '', license: '', oa_status: '', file_id: null, content_json: null, chars: 0, pages: 0, note: '', updated_by: 'system', ...fields };
    db.prepare(
      `INSERT INTO review_fulltext (record_id, review_id, status, route, source_url, license, oa_status, file_id, content_json, chars, pages, note, updated_by)
       VALUES (@record_id, @review_id, @status, @route, @source_url, @license, @oa_status, @file_id, @content_json, @chars, @pages, @note, @updated_by)
       ON CONFLICT (record_id) DO UPDATE SET status = excluded.status, route = excluded.route, source_url = excluded.source_url,
         license = excluded.license, oa_status = excluded.oa_status, file_id = excluded.file_id, content_json = excluded.content_json,
         chars = excluded.chars, pages = excluded.pages, note = excluded.note, updated_by = excluded.updated_by, updated_at = datetime('now')`
    ).run({ ...next, note: String(next.note).slice(0, 500), record_id: rec.id, review_id: rec.review_id });
  }

  function storePdf(rec, buffer) {
    if (!uploadsDir) return null;
    const fileId = `ft-${rec.review_id}-${rec.id}`;
    const target = path.join(uploadsDir, `${fileId}.pdf`);
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.writeFileSync(target, buffer);
    db.prepare(
      `INSERT INTO file_blobs (file_id, mime_type, storage_path) VALUES (?, 'application/pdf', ?)
       ON CONFLICT (file_id) DO UPDATE SET storage_path = excluded.storage_path`
    ).run(fileId, target);
    return fileId;
  }

  const summary = (recordId) => {
    const r = row(recordId);
    if (!r) return null;
    return { recordId, status: r.status, route: r.route, sourceUrl: r.source_url, license: r.license, oaStatus: r.oa_status, fileId: r.file_id, chars: r.chars, pages: r.pages, note: r.note, updatedBy: r.updated_by, updatedAt: r.updated_at };
  };

  // ------------------------------------------------------------------------------------------ retrieval
  /** Turns one candidate URL into content, or throws saying why it is no use. */
  async function fetchCandidate(rec, candidate, { checkTitle = true } = {}) {
    let res = await get(candidate.url, { accept: candidate.kind === 'jats' ? 'application/xml' : 'application/pdf,text/html;q=0.8,application/xml;q=0.7' });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    const isPdf = (r) => r.body.subarray(0, 5).toString('latin1') === '%PDF-';

    // recognised by content, so a pasted XML link works whatever it ends in
    if (candidate.kind === 'jats' || /<article[\s>]/.test(res.body.subarray(0, 3000).toString('utf8'))) {
      const sections = sectionsFromJats(res.body.toString('utf8'));
      const chars = sections.reduce((n, s) => n + s.text.length, 0);
      // an XML record with only the abstract is not the full text
      if (chars < MIN_CHARS || !sections.some((s) => s.kind !== 'abstract')) throw new Error('XML has no body text');
      return { content: { format: 'jats', sections }, chars, pages: 0, pdf: null, finalUrl: res.url };
    }

    if (!isPdf(res)) {
      // landing pages usually name their PDF for indexers
      const html = res.body.subarray(0, 300_000).toString('utf8');
      const link = html.match(/<meta[^>]+name=["']citation_pdf_url["'][^>]+content=["']([^"']+)["']/i)?.[1]
        || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']citation_pdf_url["']/i)?.[1];
      if (!link) throw new Error('not a PDF');
      res = await get(new URL(link.replace(/&amp;/g, '&'), res.url).href, { accept: 'application/pdf' });
      if (res.status !== 200 || !isPdf(res)) throw new Error(`PDF link did not give a PDF (HTTP ${res.status})`);
    }
    const pages = await pdfPages(res.body);
    const chars = pages.reduce((n, p) => n + p.length, 0);
    if (chars < MIN_CHARS) throw new Error('PDF has no usable text (a scan, or only a cover page)');
    const matches = titleMatches(rec.title, pages.slice(0, 2).join('\n'));
    if (checkTitle && !matches) throw new Error('PDF does not look like this paper (title not found)');
    return { content: { format: 'pdf', pages }, chars, pages: pages.length, pdf: res.body, finalUrl: res.url, titleOk: matches };
  }

  function keep(rec, got, candidate, extra) {
    save(rec, {
      status: 'retrieved', route: candidate.route, source_url: got.finalUrl, license: candidate.license,
      file_id: got.pdf ? storePdf(rec, got.pdf) : null, content_json: JSON.stringify(got.content), chars: got.chars, pages: got.pages, ...extra,
    });
  }

  /** Looks up where one record can be had and, unless fetch is false, retrieves it. */
  async function retrieveOne(rec, { fetch = true, force = false, by = 'system' } = {}) {
    const existing = row(rec.id);
    if (existing && !force && (existing.status === 'retrieved' || MANUAL.has(existing.status))) return { ...summary(rec.id), skipped: true };
    const found = await resolve(rec, get);
    const best = found.candidates[0] || null;
    if (!fetch) return { recordId: rec.id, oaStatus: found.oaStatus, bestUrl: best?.url || null, route: best?.route || null, license: best?.license || '', candidates: found.candidates.length, lookupFailed: found.lookupFailed };

    const failures = [];
    for (const candidate of found.candidates.slice(0, 6)) {
      try {
        const got = await fetchCandidate(rec, candidate);
        keep(rec, got, candidate, { oa_status: found.oaStatus, updated_by: by });
        return summary(rec.id);
      } catch (e) {
        failures.push(`${candidate.route}: ${e.message}`);
      }
    }
    // nothing answered at all: record nothing, so a later run tries again
    if (found.lookupFailed && !failures.length) return { recordId: rec.id, status: null, note: 'no index answered; try again later' };
    save(rec, {
      status: found.oaStatus === 'closed' && !failures.length ? 'paywalled' : 'oa_not_found',
      oa_status: found.oaStatus,
      source_url: best?.url || '',
      note: failures.length ? `open copy listed but not usable: ${failures.join('; ')}` : 'no open copy listed',
      updated_by: by,
    });
    return summary(rec.id);
  }

  /**
   * @param {object} [options] concurrency; budgetMs stops starting records after that long (an MCP client will not wait
   *   for ever); onResult is called as each one finishes; the rest goes to retrieveOne
   * @returns results in the order of recordIds
   */
  async function retrieve(reviewId, recordIds, { concurrency = 3, budgetMs = Infinity, onResult, ...options } = {}) {
    writableByAi(reviewId);
    const records = recordIds.map((id) => ownRecord(reviewId, id)); // check all before the first download
    const out = new Array(records.length);
    const deadline = Date.now() + budgetMs;
    let next = 0;
    const worker = async () => {
      while (next < records.length) {
        const i = next++;
        const rec = records[i];
        if (Date.now() >= deadline) {
          out[i] = { recordId: rec.id, status: null, note: 'not started, out of time: call again with this id' };
        } else {
          try {
            out[i] = await retrieveOne(rec, options);
          } catch (e) {
            out[i] = { recordId: rec.id, status: null, note: `error: ${e.message}` }; // one bad record must not stop the rest
          }
        }
        onResult?.(out[i]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, records.length) }, worker));
    return out;
  }

  /** Records of Claude's list kept or unsure at title/abstract level that still have no text and no manual status. */
  function pendingRetrieval(reviewId, { includeFailed = false } = {}) {
    requireReview(reviewId);
    return db
      .prepare(
        `SELECT rr.id FROM review_records rr LEFT JOIN review_fulltext f ON f.record_id = rr.id
         WHERE rr.review_id = ? AND rr.dup_of IS NULL AND ${latestTa} IN ('keep','maybe')
           AND (f.record_id IS NULL ${includeFailed ? "OR f.status IN ('oa_not_found','paywalled')" : ''})
         ORDER BY rr.id`
      )
      .all(Number(reviewId))
      .map((r) => r.id);
  }

  /** A URL someone found, or a status someone wants logged. */
  async function attach(reviewId, recordId, { url, status, note = '', by = 'claude' } = {}) {
    if (by === 'claude') writableByAi(reviewId);
    const rec = ownRecord(reviewId, recordId);
    if (url) {
      let got;
      try {
        got = await fetchCandidate(rec, { url }, { checkTitle: false });
      } catch (e) {
        throw new ServiceError(`Could not use that URL: ${e.message}. Nothing was changed.`);
      }
      const warning = got.titleOk === false ? 'the title was not found in the text: check this is the right paper' : '';
      keep(rec, got, { route: 'attached', license: '' }, { updated_by: by, note: [warning, note].filter(Boolean).join('; ') });
      return summary(rec.id);
    }
    if (!RETRIEVAL_STATUSES.includes(status)) throw new ServiceError(`Give a url, or a status: ${RETRIEVAL_STATUSES.join(', ')}.`);
    const existing = row(rec.id);
    if (status === 'retrieved' && !existing?.content_json && !rec.pdf_file_id) throw new ServiceError('There is no text for this record: attach a url, or upload and link the PDF in Chlio.');
    if (existing) {
      db.prepare("UPDATE review_fulltext SET status = ?, note = ?, updated_by = ?, updated_at = datetime('now') WHERE record_id = ?").run(status, String(note).slice(0, 500), by, rec.id);
    } else save(rec, { status, note, updated_by: by });
    return summary(rec.id);
  }

  // ------------------------------------------------------------------------------------------ reading
  /** A PDF the researcher linked by hand is extracted the first time it is read. */
  async function fromLinkedPdf(rec) {
    if (!rec.pdf_file_id) return null;
    const blob = db.prepare('SELECT storage_path FROM file_blobs WHERE file_id = ?').get(rec.pdf_file_id);
    if (!blob || !fs.existsSync(blob.storage_path)) return null;
    let pages;
    try {
      pages = await pdfPages(fs.readFileSync(blob.storage_path));
    } catch (e) {
      throw new ServiceError(`The linked PDF could not be read: ${e.message}`);
    }
    save(rec, { status: 'retrieved', route: 'linked-pdf', file_id: rec.pdf_file_id, content_json: JSON.stringify({ format: 'pdf', pages }), chars: pages.reduce((n, p) => n + p.length, 0), pages: pages.length, updated_by: 'researcher' });
    return row(rec.id);
  }

  function sectionsOf(content) {
    const sections = content.format === 'jats' ? content.sections : sectionsFromPages(content.pages);
    return sections.map((s, i) => ({ n: i + 1, ...s }));
  }

  /**
   * @param {object} q sections: kinds ("methods"), numbers ("3") or parts of a heading; pages: "3" or "3-5" (PDF only);
   *   offset and maxChars page through whatever was selected. Without a selection: everything but the references.
   */
  async function getText(reviewId, recordId, { sections: wanted, pages, offset = 0, maxChars = 20_000 } = {}) {
    const rec = ownRecord(reviewId, recordId);
    let stored = row(rec.id);
    if (!stored?.content_json) stored = (await fromLinkedPdf(rec)) || stored;
    if (!stored?.content_json) throw new ServiceError(`No full text for record ${rec.id}${stored ? ` (${stored.status}: ${stored.note || 'no note'})` : ''}. Use screening_fulltext_resolve or screening_fulltext_attach.`, 404);
    const content = JSON.parse(stored.content_json);
    const all = sectionsOf(content);
    const outline = all.map((s) => ({ n: s.n, title: s.title, kind: s.kind, page: s.page, chars: s.text.length }));

    let body;
    let missing = [];
    if (pages) {
      if (content.format !== 'pdf') throw new ServiceError('This copy has real sections and no pages: ask for sections.');
      const m = /^(\d+)(?:-(\d+))?$/.exec(String(pages).trim());
      if (!m) throw new ServiceError('pages must look like "3" or "3-5".');
      const first = Number(m[1]);
      body = content.pages.slice(first - 1, Number(m[2] || first)).map((p, i) => `[page ${first + i}]\n${p}`).join('\n\n');
    } else {
      let chosen = all.filter((s) => s.kind !== 'references');
      if (wanted?.length) {
        const matches = (s, w) => (/^\d+$/.test(w) ? s.n === Number(w) : SECTION_KINDS.includes(w) ? s.kind === w : s.title.toLowerCase().includes(w));
        const asked = wanted.map((w) => String(w).trim().toLowerCase()).filter(Boolean);
        chosen = all.filter((s) => asked.some((w) => matches(s, w)));
        missing = asked.filter((w) => !all.some((s) => matches(s, w)));
      }
      body = chosen.map((s) => `## ${s.n}. ${s.title}\n${s.text}`).join('\n\n');
    }
    const size = Math.min(Math.max(Number(maxChars) || 20_000, 500), 60_000);
    const start = Math.max(Number(offset) || 0, 0);
    const end = start + size;
    return { recordId: rec.id, title: rec.title, ...summary(rec.id), outline, missing, total: body.length, nextOffset: end < body.length ? end : null, text: body.slice(start, end) };
  }

  /** Claude's counterpart of screening_next for full texts. */
  async function nextToScreen(reviewId, { only = 'unscreened', n = 5 } = {}) {
    const review = requireReview(reviewId);
    // PDFs linked by hand have no text yet
    const unread = db.prepare('SELECT record_id FROM review_fulltext WHERE review_id = ? AND route = ? AND content_json IS NULL').all(review.id, 'linked-pdf');
    for (const { record_id } of unread) await fromLinkedPdf(requireRecord(record_id)).catch(() => null);
    const state = only === 'stale' ? 'd.criteria_version < @cv' : 'd.record_id IS NULL';
    const base = `FROM review_records rr JOIN review_fulltext f ON f.record_id = rr.id AND f.content_json IS NOT NULL
      LEFT JOIN review_ft_suggestions d ON d.record_id = rr.id
      WHERE rr.review_id = @rid AND rr.dup_of IS NULL AND ${latestTa} IN ('keep','maybe') AND ${state}`;
    const params = { rid: review.id, ...(only === 'stale' ? { cv: review.criteria_version } : {}) };
    const total = db.prepare(`SELECT COUNT(*) AS n ${base}`).get(params).n;
    const records = db
      .prepare(`SELECT rr.id, rr.title, rr.year, rr.abstract, f.content_json, f.chars ${base} ORDER BY rr.id LIMIT ${Math.min(Math.max(Number(n) || 5, 1), 10)}`)
      .all(params)
      .map((r) => ({ id: r.id, title: r.title, year: r.year, abstract: r.abstract, chars: r.chars, outline: sectionsOf(JSON.parse(r.content_json)).map((s) => ({ n: s.n, title: s.title, kind: s.kind })) }));
    return { total, criteriaVersion: review.criteria_version, records };
  }

  // ------------------------------------------------------------------------------------------ Claude's decisions
  function suggest(reviewId, items, { criteriaVersion } = {}) {
    const review = writableByAi(reviewId);
    if (criteriaVersion !== undefined && Number(criteriaVersion) !== review.criteria_version) {
      throw new ServiceError(`The criteria changed (now version ${review.criteria_version}, you used ${criteriaVersion}). Call screening_get_review again and re-assess.`, 409);
    }
    const codes = new Set(listCriteria(review.id).map((c) => c.code));
    return tx(() => {
      let saved = 0;
      const rejected = [];
      for (const it of items) {
        const rec = db.prepare('SELECT id FROM review_records WHERE id = ? AND review_id = ? AND dup_of IS NULL').get(Number(it.recordId), review.id);
        const reason = it.decision === 'drop' ? String(it.reason || '').trim().toUpperCase() : '';
        let error = null;
        if (!rec) error = 'not an unmerged record of this review';
        else if (!DECISIONS.includes(it.decision)) error = 'decision must be keep, drop or maybe';
        else if (it.decision === 'drop' && !codes.has(reason)) error = 'a full-text exclusion needs one criterion code as its reason';
        else if (!row(rec.id)?.content_json) error = 'no full text has been retrieved, so it cannot be assessed';
        if (error) {
          rejected.push({ recordId: it.recordId, error });
          continue;
        }
        db.prepare(
          `INSERT INTO review_ft_suggestions (record_id, review_id, decision, reason, criteria_json, rationale, confidence, criteria_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (record_id) DO UPDATE SET decision = excluded.decision, reason = excluded.reason, criteria_json = excluded.criteria_json,
             rationale = excluded.rationale, confidence = excluded.confidence, criteria_version = excluded.criteria_version, created_at = datetime('now')`
        ).run(rec.id, review.id, it.decision, reason, JSON.stringify((it.criteria || []).filter((c) => codes.has(c.code))), String(it.rationale || '').slice(0, 600),
          Number.isFinite(it.confidence) ? Math.min(1, Math.max(0, it.confidence)) : null, review.criteria_version);
        saved++;
      }
      return { saved, rejected };
    })();
  }

  const claudeDecision = (recordId) =>
    db.prepare('SELECT decision, reason, rationale, confidence, criteria_version AS criteriaVersion FROM review_ft_suggestions WHERE record_id = ?').get(recordId) || null;

  /** Counts over the retrieval set (Claude's keep and maybe), plus Claude's full-text decisions. */
  function fulltextStats(reviewId) {
    requireReview(reviewId);
    const rows = db
      .prepare(
        `SELECT COALESCE(f.status, 'not_tried') AS status, COUNT(*) AS n FROM review_records rr LEFT JOIN review_fulltext f ON f.record_id = rr.id
         WHERE rr.review_id = ? AND rr.dup_of IS NULL AND ${latestTa} IN ('keep','maybe') GROUP BY 1`
      )
      .all(Number(reviewId));
    const decisions = db
      .prepare(
        `SELECT d.decision, COUNT(*) AS n FROM review_ft_suggestions d JOIN review_records r ON r.id = d.record_id
         WHERE d.review_id = ? AND r.dup_of IS NULL GROUP BY d.decision`
      )
      .all(Number(reviewId));
    return {
      set: rows.reduce((n, r) => n + r.n, 0),
      status: Object.fromEntries(rows.map((r) => [r.status, r.n])),
      claude: Object.fromEntries(decisions.map((r) => [r.decision, r.n])),
    };
  }

  return { retrieve, retrieveOne, pendingRetrieval, attach, getText, nextToScreen, suggestFulltext: suggest, claudeDecision, retrievalSummary: summary, fulltextStats };
}
