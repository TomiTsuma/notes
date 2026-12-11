/**
 * Screening service: every rule about reviews, records, decisions, tags, criteria and AI suggestions lives
 * here. The REST routes (routes.js), the MCP tools (../mcp/screening.js) and the CLI are thin wrappers, so
 * they cannot disagree.
 *
 * Invariants worth knowing:
 *  - There is one human reviewer. A decision (keep / drop / maybe) is set only by the human (REST/UI) and is
 *    stored on the record, with every change appended to `decision_log`.
 *  - AI output (MCP) goes to Claude's own list (aiList.js). It never changes a human decision, tag, note or count.
 *  - Duplicates are linked (`dup_of`), never deleted, so "records identified" and "duplicates removed" stay countable.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { normTitle, parseRecords, recordFromFields } from './parse.js';
import { stars } from './ranker.js';
import { createRanking } from './rankingService.js';
import { createCharting } from './charting.js';
import { createDedupe } from './dedupe.js';
import { createReport } from './report.js';
import { createReadingSync } from './readingSync.js';
import { createAiList } from './aiList.js';
import { createExport } from './export.js';
import { createFullText } from './fulltext/service.js';

export class ServiceError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const DECISIONS = ['keep', 'drop', 'maybe'];
const VIEWS = ['all', 'undecided', 'keep', 'drop', 'maybe', 'keep_or_maybe', 'duplicates', 'ft-todo', 'ft-keep', 'ft-maybe', 'ft-drop'];
const MAX_PAGE = 200;
const TAG_COLORS = ['rose', 'sky', 'sage', 'amber', 'lilac', 'stone'];

const nowIso = () => new Date().toISOString();
const asArray = (json) => {
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};
const likeEscape = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * @param {object} db
 * @param {object} [options] uploadsDir for retrieved PDFs; get / resolve replace the network in tests
 */
export function createScreeningService(db, { uploadsDir = process.env.CLIO_DATA_DIR ? path.join(process.env.CLIO_DATA_DIR, 'uploads') : null, get, resolve } = {}) {
  const tx = (fn) => db.transaction(fn);

  // ------------------------------------------------------------------------------------------ reviews
  function requireReview(reviewId) {
    const r = db.prepare('SELECT * FROM reviews WHERE id = ?').get(Number(reviewId));
    if (!r) throw new ServiceError(`No review with id ${reviewId}. Call screening_reviews to list them.`, 404);
    return r;
  }

  function requireRecord(recordId) {
    const r = db.prepare('SELECT * FROM review_records WHERE id = ?').get(Number(recordId));
    if (!r) throw new ServiceError(`No record with id ${recordId}.`, 404);
    return r;
  }

  const shapeReview = (r) => ({
    id: r.id,
    projectId: r.project_id,
    title: r.title,
    protocol: r.protocol,
    includeTerms: asArray(r.include_terms),
    excludeTerms: asArray(r.exclude_terms),
    criteriaVersion: r.criteria_version,
    allowAi: !!r.allow_ai,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });

  function createReview({ title, projectId = null, protocol = '' }) {
    const t = String(title || '').trim();
    if (!t) throw new ServiceError('A review needs a title.');
    const project = projectId ? reading.findProject(projectId).id : null; // fail before anything is created
    const id = db.prepare('INSERT INTO reviews (title, protocol) VALUES (?, ?)').run(t, String(protocol)).lastInsertRowid;
    if (project) reading.linkProject(id, project);
    return getReview(id);
  }

  function updateReview(reviewId, patch) {
    const r = requireReview(reviewId);
    const next = {
      title: patch.title !== undefined ? String(patch.title).trim() || r.title : r.title,
      protocol: patch.protocol !== undefined ? String(patch.protocol) : r.protocol,
      include_terms: patch.includeTerms !== undefined ? JSON.stringify(cleanTerms(patch.includeTerms)) : r.include_terms,
      exclude_terms: patch.excludeTerms !== undefined ? JSON.stringify(cleanTerms(patch.excludeTerms)) : r.exclude_terms,
      allow_ai: patch.allowAi !== undefined ? (patch.allowAi ? 1 : 0) : r.allow_ai,
    };
    if (patch.projectId !== undefined) reading.linkProject(r.id, patch.projectId);
    db.prepare(
      `UPDATE reviews SET title=@title, protocol=@protocol, include_terms=@include_terms, exclude_terms=@exclude_terms,
       allow_ai=@allow_ai, updated_at=datetime('now') WHERE id=@id`
    ).run({ ...next, id: r.id });
    return getReview(r.id);
  }

  function deleteReview(reviewId) {
    const r = requireReview(reviewId);
    tx(() => {
      db.prepare('DELETE FROM decision_log WHERE record_id IN (SELECT id FROM review_records WHERE review_id = ?)').run(r.id);
      db.prepare('DELETE FROM review_record_tags WHERE record_id IN (SELECT id FROM review_records WHERE review_id = ?)').run(r.id);
      db.prepare('DELETE FROM review_ai_record_tags WHERE record_id IN (SELECT id FROM review_records WHERE review_id = ?)').run(r.id);
      for (const t of ['review_ai_notes', 'review_reading_links', 'review_suggestions', 'review_records', 'review_searches', 'review_tags', 'review_criteria', 'review_criteria_log', 'review_dup_proposals', 'review_fulltext', 'review_ft_suggestions']) {
        db.prepare(`DELETE FROM ${t} WHERE review_id = ?`).run(r.id);
      }
      db.prepare('DELETE FROM reviews WHERE id = ?').run(r.id);
    })();
    return { deleted: r.id };
  }

  function listReviews() {
    return db
      .prepare('SELECT id FROM reviews ORDER BY updated_at DESC, id DESC')
      .all()
      .map(({ id }) => {
        const r = shapeReview(requireReview(id));
        const c = counts(id);
        return { ...r, counts: { ...c, ai: ai.aiCounts(id) } };
      });
  }

  function getReview(reviewId) {
    const r = requireReview(reviewId);
    return { ...shapeReview(r), criteria: listCriteria(r.id), tags: listTags(r.id), counts: { ...counts(r.id), ai: ai.aiCounts(r.id) }, reading: reading.readingInfo(r) };
  }

  function counts(reviewId) {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(dup_of IS NOT NULL) AS duplicates,
                SUM(dup_of IS NULL AND decision IS NULL) AS undecided,
                SUM(dup_of IS NULL AND decision = 'keep') AS keep,
                SUM(dup_of IS NULL AND decision = 'drop') AS drop_,
                SUM(dup_of IS NULL AND decision = 'maybe') AS maybe,
                SUM(dup_of IS NULL AND decision = 'keep' AND ft_decision IS NULL) AS ft_todo,
                SUM(dup_of IS NULL AND ft_decision = 'keep') AS ft_keep,
                SUM(dup_of IS NULL AND ft_decision = 'maybe') AS ft_maybe,
                SUM(dup_of IS NULL AND ft_decision = 'drop') AS ft_drop
         FROM review_records WHERE review_id = ?`
      )
      .get(Number(reviewId));
    return {
      identified: row.total || 0,
      duplicates: row.duplicates || 0,
      unique: (row.total || 0) - (row.duplicates || 0),
      undecided: row.undecided || 0,
      keep: row.keep || 0,
      drop: row.drop_ || 0,
      maybe: row.maybe || 0,
      ftTodo: row.ft_todo || 0,
      ftKeep: row.ft_keep || 0,
      ftMaybe: row.ft_maybe || 0,
      ftDrop: row.ft_drop || 0,
    };
  }

  const cleanTerms = (arr) =>
    [...new Set((Array.isArray(arr) ? arr : String(arr || '').split(/[\n,;]/)).map((s) => String(s).trim()).filter(Boolean))].slice(0, 200);

  // ------------------------------------------------------------------------------------------ criteria
  function listCriteria(reviewId) {
    return db
      .prepare('SELECT code, kind, text FROM review_criteria WHERE review_id = ? AND retired = 0 ORDER BY kind DESC, position, id')
      .all(Number(reviewId));
  }

  const bumpCriteria = (reviewId) =>
    db.prepare("UPDATE reviews SET criteria_version = criteria_version + 1, updated_at = datetime('now') WHERE id = ?").run(reviewId);

  function addCriterion(reviewId, { kind, text }) {
    const r = requireReview(reviewId);
    if (!['inclusion', 'exclusion'].includes(kind)) throw new ServiceError('kind must be "inclusion" or "exclusion".');
    const body = String(text || '').trim();
    if (!body) throw new ServiceError('A criterion needs text.');
    return tx(() => {
      const prefix = kind === 'inclusion' ? 'I' : 'E';
      const used = db.prepare('SELECT code FROM review_criteria WHERE review_id = ? AND code LIKE ?').all(r.id, `${prefix}%`);
      const n = Math.max(0, ...used.map((u) => parseInt(u.code.slice(1), 10) || 0)) + 1; // counts retired rows too: codes are never reused
      const position = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM review_criteria WHERE review_id = ?').get(r.id).p;
      db.prepare('INSERT INTO review_criteria (review_id, kind, code, text, position) VALUES (?, ?, ?, ?, ?)').run(r.id, kind, `${prefix}${n}`, body, position);
      bumpCriteria(r.id);
      logCriterion(r.id, 'add', { code: `${prefix}${n}`, kind }, '', body);
      return getReview(r.id);
    })();
  }

  /** Kept so "what changed between version 24 and 25" has an answer. Call after bumpCriteria. */
  function logCriterion(reviewId, op, { code, kind }, oldText, newText) {
    db.prepare(
      `INSERT INTO review_criteria_log (review_id, version, code, kind, op, old_text, new_text)
       VALUES (?, (SELECT criteria_version FROM reviews WHERE id = ?), ?, ?, ?, ?, ?)`
    ).run(reviewId, reviewId, code, kind, op, oldText, newText);
  }

  const liveCriterion = (reviewId, code) => {
    const c = db.prepare('SELECT id, code, kind, text FROM review_criteria WHERE review_id = ? AND code = ? AND retired = 0').get(reviewId, String(code).toUpperCase());
    if (!c) throw new ServiceError(`No criterion ${code} in review ${reviewId}.`, 404);
    return c;
  };

  function updateCriterion(reviewId, code, { text }) {
    const r = requireReview(reviewId);
    const body = String(text || '').trim();
    if (!body) throw new ServiceError('A criterion needs text.');
    return tx(() => {
      const c = liveCriterion(r.id, code);
      db.prepare('UPDATE review_criteria SET text = ? WHERE id = ?').run(body, c.id);
      bumpCriteria(r.id);
      logCriterion(r.id, 'update', c, c.text, body);
      return getReview(r.id);
    })();
  }

  function removeCriterion(reviewId, code) {
    const r = requireReview(reviewId);
    return tx(() => {
      const c = liveCriterion(r.id, code);
      db.prepare('UPDATE review_criteria SET retired = 1 WHERE id = ?').run(c.id);
      bumpCriteria(r.id);
      logCriterion(r.id, 'remove', c, c.text, '');
      return getReview(r.id);
    })();
  }

  /** Changes made after version `from`, up to version `to` (default: now). Versions before the log existed are not in it. */
  function criteriaHistory(reviewId, { from = 0, to } = {}) {
    const r = requireReview(reviewId);
    const upTo = to ?? r.criteria_version;
    const changes = db
      .prepare(
        `SELECT version, code, kind, op, old_text AS oldText, new_text AS newText, created_at AS at
         FROM review_criteria_log WHERE review_id = ? AND version > ? AND version <= ? ORDER BY id`
      )
      .all(r.id, Number(from), Number(upTo));
    const loggedSince = db.prepare('SELECT MIN(version) AS v FROM review_criteria_log WHERE review_id = ?').get(r.id).v;
    return { currentVersion: r.criteria_version, from: Number(from), to: Number(upTo), loggedSince, changes };
  }

  // ------------------------------------------------------------------------------------------ tags
  function listTags(reviewId) {
    return db
      .prepare(
        `SELECT t.id, t.name, t.color,
                (SELECT COUNT(*) FROM review_record_tags rt JOIN review_records rr ON rr.id = rt.record_id
                  WHERE rt.tag_id = t.id AND rr.dup_of IS NULL) AS count,
                (SELECT COUNT(*) FROM review_ai_record_tags at JOIN review_records rr ON rr.id = at.record_id
                  WHERE at.tag_id = t.id AND rr.dup_of IS NULL) AS aiCount
         FROM review_tags t WHERE t.review_id = ? ORDER BY t.name`
      )
      .all(Number(reviewId));
  }

  function createTag(reviewId, { name, color = null }) {
    const r = requireReview(reviewId);
    const n = String(name || '').trim().slice(0, 60);
    if (!n) throw new ServiceError('A tag needs a name.');
    const existing = db.prepare('SELECT id FROM review_tags WHERE review_id = ? AND name = ?').get(r.id, n);
    if (existing) return db.prepare('SELECT id, name, color FROM review_tags WHERE id = ?').get(existing.id);
    const id = db.prepare('INSERT INTO review_tags (review_id, name, color) VALUES (?, ?, ?)').run(r.id, n, color).lastInsertRowid;
    return db.prepare('SELECT id, name, color FROM review_tags WHERE id = ?').get(id);
  }

  function updateTag(reviewId, tagId, { name, color }) {
    const t = db.prepare('SELECT * FROM review_tags WHERE id = ? AND review_id = ?').get(Number(tagId), Number(reviewId));
    if (!t) throw new ServiceError(`No tag ${tagId} in review ${reviewId}.`, 404);
    const n = name !== undefined ? String(name).trim().slice(0, 60) : t.name;
    if (!n) throw new ServiceError('A tag needs a name.');
    try {
      db.prepare('UPDATE review_tags SET name = ?, color = ? WHERE id = ?').run(n, color !== undefined ? color : t.color, t.id);
    } catch (e) {
      if (/UNIQUE/i.test(e.message)) throw new ServiceError(`A tag named "${n}" already exists.`, 409);
      throw e;
    }
    return db.prepare('SELECT id, name, color FROM review_tags WHERE id = ?').get(t.id);
  }

  function deleteTag(reviewId, tagId) {
    const t = db.prepare('SELECT id FROM review_tags WHERE id = ? AND review_id = ?').get(Number(tagId), Number(reviewId));
    if (!t) throw new ServiceError(`No tag ${tagId} in review ${reviewId}.`, 404);
    tx(() => {
      db.prepare('DELETE FROM review_record_tags WHERE tag_id = ?').run(t.id);
      db.prepare('DELETE FROM review_ai_record_tags WHERE tag_id = ?').run(t.id);
      db.prepare('DELETE FROM review_tags WHERE id = ?').run(t.id);
    })();
    return { deleted: t.id };
  }

  /** Accepts tag ids or names. Unknown names are created only when `create` is true. */
  function resolveTag(reviewId, ref, create) {
    const byId = typeof ref === 'number' || /^\d+$/.test(String(ref));
    if (byId) {
      const t = db.prepare('SELECT id FROM review_tags WHERE id = ? AND review_id = ?').get(Number(ref), reviewId);
      if (t) return t.id;
    }
    const name = String(ref).trim();
    const t = db.prepare('SELECT id FROM review_tags WHERE review_id = ? AND name = ?').get(reviewId, name);
    if (t) return t.id;
    if (create) return createTag(reviewId, { name }).id;
    throw new ServiceError(`No tag "${ref}" in review ${reviewId}. Create it first.`, 404);
  }

  function setRecordTags(recordId, { add = [], remove = [], create = true } = {}) {
    const rec = requireRecord(recordId);
    tx(() => {
      for (const ref of add) {
        db.prepare('INSERT OR IGNORE INTO review_record_tags (record_id, tag_id) VALUES (?, ?)').run(rec.id, resolveTag(rec.review_id, ref, create));
      }
      for (const ref of remove) {
        db.prepare('DELETE FROM review_record_tags WHERE record_id = ? AND tag_id = ?').run(rec.id, resolveTag(rec.review_id, ref, false));
      }
    })();
    return tagsFor([rec.id]).get(rec.id) || [];
  }

  /** Creates a list of tags in one go; names that already exist (any case) are reported, not duplicated. */
  function createTags(reviewId, items) {
    const r = requireReview(reviewId);
    return tx(() => {
      const created = [];
      const existing = [];
      for (const { name, color } of items) {
        const before = listTags(r.id);
        const t = createTag(r.id, { name, color: color || TAG_COLORS[before.length % TAG_COLORS.length] });
        (before.some((x) => x.id === t.id) ? existing : created).push(t.name);
      }
      return { created, existing };
    })();
  }

  /** Adds and removes several tags (by name) on several records of one list ('mine' or 'ai'). All or nothing. */
  function assignTags(reviewId, assignments, { createMissing = true, list = 'mine' } = {}) {
    const r = list === 'ai' ? ai.writable(reviewId) : requireReview(reviewId);
    const table = list === 'ai' ? 'review_ai_record_tags' : 'review_record_tags';
    return tx(() => {
      const known = () => new Map(listTags(r.id).map((t) => [t.name.toLowerCase(), t.id]));
      const created = [];
      const touched = new Set();
      let added = 0;
      let removed = 0;
      const idOf = (name, create) => {
        const found = known().get(String(name).trim().toLowerCase());
        if (found) return found;
        if (!create) throw new ServiceError(`No tag "${name}" in review ${r.id}. Nothing was changed.`, 404);
        const t = createTags(r.id, [{ name }]);
        created.push(...t.created);
        return known().get(t.created[0].toLowerCase());
      };
      for (const { recordIds, add = [], remove = [] } of assignments) {
        for (const recordId of recordIds) {
          const rec = requireRecord(recordId);
          if (rec.review_id !== r.id) throw new ServiceError(`Record ${recordId} is not in review ${r.id}. Nothing was changed.`);
          for (const name of add) added += db.prepare(`INSERT OR IGNORE INTO ${table} (record_id, tag_id) VALUES (?, ?)`).run(rec.id, idOf(name, createMissing)).changes;
          for (const name of remove) removed += db.prepare(`DELETE FROM ${table} WHERE record_id = ? AND tag_id = ?`).run(rec.id, idOf(name, false)).changes;
          touched.add(rec.id);
        }
      }
      return { records: touched.size, added, removed, created };
    })();
  }

  const tagsFor = (ids) => {
    const map = new Map();
    if (!ids.length) return map;
    const rows = db
      .prepare(
        `SELECT rt.record_id, t.id, t.name, t.color FROM review_record_tags rt JOIN review_tags t ON t.id = rt.tag_id
         WHERE rt.record_id IN (${ids.map(() => '?').join(',')}) ORDER BY t.name`
      )
      .all(...ids);
    for (const r of rows) {
      if (!map.has(r.record_id)) map.set(r.record_id, []);
      map.get(r.record_id).push({ id: r.id, name: r.name, color: r.color });
    }
    return map;
  };

  // ------------------------------------------------------------------------------------------ import
  /**
   * Imports parsed records as one search. Idempotent per file content (same bytes -> error), and each record is
   * linked to an earlier one when it has the same DOI, or the same normalised title and a year within 1.
   */
  function importRecords(reviewId, records, search = {}) {
    const r = requireReview(reviewId);
    const database = String(search.database || '').trim();
    if (!database) throw new ServiceError('The search needs a database name (e.g. "Scopus").');
    if (!records.length) throw new ServiceError('No records found in that file.');
    if (search.fileSha256) {
      const seen = db.prepare('SELECT id, database FROM review_searches WHERE review_id = ? AND file_sha256 = ?').get(r.id, search.fileSha256);
      if (seen) throw new ServiceError(`This exact file or record set was already imported as search ${seen.id} (${seen.database}).`, 409);
    }

    const findDoi = db.prepare('SELECT id, abstract, doi FROM review_records WHERE review_id = ? AND doi = ? AND dup_of IS NULL ORDER BY id LIMIT 1');
    const findTitle = db.prepare(
      `SELECT id, year, abstract, doi FROM review_records WHERE review_id = ? AND norm_title = ? AND dup_of IS NULL ORDER BY id LIMIT 10`
    );
    const insert = db.prepare(
      `INSERT INTO review_records (review_id, search_id, source, source_id, doi, title, authors, year, venue, abstract, keywords, url, norm_title, dup_of, dup_reason)
       VALUES (@review_id, @search_id, @source, @source_id, @doi, @title, @authors, @year, @venue, @abstract, @keywords, @url, @norm_title, @dup_of, @dup_reason)`
    );

    return tx(() => {
      if (search.appendTo) {
        db.prepare('UPDATE review_searches SET retrieved_count = retrieved_count + ?, database = ?, run_at = ? WHERE id = ?')
          .run(records.length, database, search.runAt || null, search.appendTo);
      }
      const searchId = search.appendTo || db
        .prepare(
          `INSERT INTO review_searches (review_id, database, query_text, query_confirmed, run_at, reported_count, retrieved_count, status, error, source_file, file_sha256, meta_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          r.id,
          database,
          String(search.queryText || ''),
          search.queryConfirmed ? 1 : 0,
          search.runAt || null,
          Number.isFinite(search.reportedCount) ? search.reportedCount : null,
          records.length,
          search.status || 'ok',
          search.error || null,
          search.sourceFile || null,
          search.fileSha256 || null,
          // method: how the records were identified (PRISMA reports databases and other methods separately)
          JSON.stringify({ ...search.meta, method: search.method === 'other' ? 'other' : 'database', ...(search.via ? { via: search.via } : {}) })
        ).lastInsertRowid;

      const report = { searchId, database, rows: records.length, added: 0, ids: [], duplicates: { doi: 0, title: 0 }, missingDoi: 0, missingAbstract: 0 };
      for (const rec of records) {
        const nt = normTitle(rec.title);
        let dupOf = null;
        let dupReason = null;
        if (rec.doi) {
          const hit = findDoi.get(r.id, rec.doi);
          if (hit) {
            dupOf = hit.id;
            dupReason = 'doi';
          }
        }
        if (!dupOf && nt.length >= 15) {
          const hit = findTitle.all(r.id, nt).find((h) => h.year == null || rec.year == null || Math.abs(h.year - rec.year) <= 1);
          if (hit) {
            dupOf = hit.id;
            dupReason = 'title';
          }
        }
        if (dupOf) {
          report.duplicates[dupReason]++;
          // fill gaps on the surviving record from the duplicate
          db.prepare(
            `UPDATE review_records SET abstract = CASE WHEN abstract = '' THEN @abstract ELSE abstract END,
               doi = CASE WHEN doi IS NULL OR doi = '' THEN NULLIF(@doi, '') ELSE doi END WHERE id = @id`
          ).run({ id: dupOf, abstract: rec.abstract || '', doi: rec.doi || '' });
        }
        if (!rec.doi) report.missingDoi++;
        if (!rec.abstract) report.missingAbstract++;
        const { lastInsertRowid } = insert.run({
          review_id: r.id,
          search_id: searchId,
          source: rec.source || database,
          source_id: rec.sourceId || null,
          doi: rec.doi || null,
          title: rec.title,
          authors: rec.authors || '',
          year: rec.year,
          venue: rec.venue || '',
          abstract: rec.abstract || '',
          keywords: rec.keywords || '',
          url: rec.url || '',
          norm_title: nt,
          dup_of: dupOf,
          dup_reason: dupReason,
        });
        report.ids.push(Number(lastInsertRowid));
        report.added++;
      }
      db.prepare("UPDATE reviews SET updated_at = datetime('now') WHERE id = ?").run(r.id);
      return report;
    })();
  }

  /** Parses file text (CSV / RIS / BibTeX) and imports it. */
  function importFile(reviewId, { filename = '', text, expectedCount, ...search }) {
    let records;
    try {
      records = parseRecords(text, filename);
    } catch (e) {
      throw new ServiceError(`Could not read ${filename || 'the file'}: ${e.message}`);
    }
    // guards against a file that was truncated or altered on its way here
    if (expectedCount != null && records.length !== expectedCount) {
      throw new ServiceError(`Expected ${expectedCount} records but read ${records.length}. Nothing was imported.`);
    }
    return importRecords(reviewId, records, {
      ...search,
      sourceFile: search.sourceFile || filename,
      // same bytes under the same database label = the same search imported twice; a different label is a different search
      fileSha256: crypto.createHash('sha256').update(`${search.database || ''}\0${text}`).digest('hex'),
    });
  }

  /** Imports records supplied as objects rather than as an export file. Sending the same set twice is refused. */
  function addRecords(reviewId, items, search = {}) {
    const records = items.map(recordFromFields);
    const untitled = records.findIndex((r) => !r.title);
    if (untitled >= 0) throw new ServiceError(`Record ${untitled + 1} has no title. Nothing was imported.`);
    const badDoi = items.filter((it, i) => String(it.doi || '').trim() && !records[i].doi).length;
    const fileSha256 = crypto.createHash('sha256').update(`${search.database || ''}\0records\0${JSON.stringify(records)}`).digest('hex');
    return { ...importRecords(reviewId, records, { ...search, fileSha256 }), badDoi };
  }

  /** Lets the researcher correct a search's provenance and confirm that the recorded query is the one that was run. */
  function updateSearch(reviewId, searchId, { queryText, queryConfirmed, runAt } = {}) {
    const s = db.prepare('SELECT * FROM review_searches WHERE id = ? AND review_id = ?').get(Number(searchId), Number(reviewId));
    if (!s) throw new ServiceError(`No search ${searchId} in review ${reviewId}.`, 404);
    const query = queryText === undefined ? s.query_text : String(queryText);
    // an edited query has to be confirmed again
    const confirmed = queryConfirmed === undefined ? s.query_confirmed && query === s.query_text : queryConfirmed;
    if (confirmed && !query.trim()) throw new ServiceError('There is no query to confirm. Record the search string first.');
    db.prepare('UPDATE review_searches SET query_text = ?, query_confirmed = ?, run_at = ? WHERE id = ?')
      .run(query, confirmed ? 1 : 0, runAt === undefined ? s.run_at : runAt || null, s.id);
    return listSearches(reviewId).find((x) => x.id === s.id);
  }

  function listSearches(reviewId) {
    requireReview(reviewId);
    return db
      .prepare(
        `SELECT s.id, s.database, s.query_text AS queryText, s.query_confirmed AS queryConfirmed, s.run_at AS runAt,
                s.reported_count AS reportedCount, s.retrieved_count AS retrieved, s.status, s.error, s.source_file AS sourceFile,
                COALESCE(json_extract(s.meta_json, '$.method'), 'database') AS method, json_extract(s.meta_json, '$.via') AS via,
                (SELECT COUNT(*) FROM review_records WHERE search_id = s.id AND dup_of IS NOT NULL) AS duplicates
         FROM review_searches s WHERE s.review_id = ? ORDER BY s.id`
      )
      .all(Number(reviewId))
      .map((s) => ({ ...s, queryConfirmed: !!s.queryConfirmed }));
  }

  /** Undo a wrong automatic merge. */
  function unmerge(recordId) {
    const rec = requireRecord(recordId);
    if (rec.dup_of == null) throw new ServiceError('That record is not marked as a duplicate.');
    db.prepare('UPDATE review_records SET dup_of = NULL, dup_reason = NULL WHERE id = ?').run(rec.id);
    return getRecord(rec.id);
  }

  // ------------------------------------------------------------------------------------------ records
  const latestSuggestion = db.prepare(
    `SELECT s.record_id, s.source, s.decision, s.reason, s.criteria_json, s.rationale, s.confidence, s.criteria_version, s.created_at
     FROM review_suggestions s
     WHERE s.record_id IN (SELECT value FROM json_each(?))
       AND s.id = (SELECT MAX(id) FROM review_suggestions x WHERE x.record_id = s.record_id)`
  );

  /** Exclusion criteria that are met and inclusion criteria that are not. */
  const failedCodes = (criteria) => criteria.filter((c) => (c.code?.startsWith('E') ? c.met === 'yes' : c.met === 'no')).map((c) => c.code);

  function suggestionsFor(ids, currentVersion) {
    const map = new Map();
    for (const s of latestSuggestion.all(JSON.stringify(ids))) {
      map.set(s.record_id, {
        source: s.source,
        decision: s.decision,
        reason: s.decision === 'drop' ? s.reason || failedCodes(asArray(s.criteria_json)).join(', ') : '',
        criteria: asArray(s.criteria_json),
        rationale: s.rationale,
        confidence: s.confidence,
        criteriaVersion: s.criteria_version,
        stale: s.criteria_version < currentVersion,
        createdAt: s.created_at,
      });
    }
    return map;
  }

  /** Sources a record was found in: its own plus those of the duplicates merged into it. */
  function alsoIn(ids) {
    const map = new Map();
    if (!ids.length) return map;
    const rows = db
      .prepare(`SELECT dup_of AS id, source FROM review_records WHERE dup_of IN (${ids.map(() => '?').join(',')})`)
      .all(...ids);
    for (const r of rows) {
      if (!map.has(r.id)) map.set(r.id, new Set());
      if (r.source) map.get(r.id).add(r.source);
    }
    return map;
  }

  const LATEST = '(SELECT decision FROM review_suggestions s WHERE s.record_id = rr.id ORDER BY s.id DESC LIMIT 1)';

  /**
   * @param {object} q list ('mine'|'ai': whose decisions and tags `view`, `tag` and `missingTag` refer to), view, tag,
   *   missingTag, q, searchId, source, ai ('none'|'any'|decision), aiDisagrees, afterId (keyset paging), order, limit,
   *   offset, abstractChars
   */
  function listRecords(reviewId, q = {}) {
    const review = requireReview(reviewId);
    const view = VIEWS.includes(q.view) ? q.view : 'all';
    const claude = q.list === 'ai';
    const tagTable = claude ? 'review_ai_record_tags' : 'review_record_tags';
    if (claude && !['all', 'undecided', 'keep_or_maybe', ...DECISIONS].includes(view)) throw new ServiceError("Claude's list has the views undecided, keep, drop, maybe, keep_or_maybe and all.");
    const where = ['rr.review_id = @rid'];
    const p = { rid: review.id };

    if (view === 'duplicates') where.push('rr.dup_of IS NOT NULL');
    else {
      where.push('rr.dup_of IS NULL');
      if (view === 'keep_or_maybe') where.push(`${claude ? LATEST : 'rr.decision'} IN ('keep', 'maybe')`);
      else if (claude && view === 'undecided') where.push(`${LATEST} IS NULL`);
      else if (claude && DECISIONS.includes(view)) {
        where.push(`${LATEST} = @view`);
        p.view = view;
      } else if (view === 'undecided') where.push('rr.decision IS NULL');
      else if (DECISIONS.includes(view)) {
        where.push('rr.decision = @view');
        p.view = view;
      } else if (view.startsWith('ft-')) {
        // full-text stage: only records kept at title/abstract level
        where.push("rr.decision = 'keep'");
        const k = view.slice(3);
        if (k === 'todo') where.push('rr.ft_decision IS NULL');
        else {
          where.push('rr.ft_decision = @ftv');
          p.ftv = k;
        }
      }
    }
    if (q.tag !== undefined && q.tag !== '' && q.tag !== null) {
      if (q.tag === 'untagged') where.push(`NOT EXISTS (SELECT 1 FROM ${tagTable} x WHERE x.record_id = rr.id)`);
      else {
        where.push(`EXISTS (SELECT 1 FROM ${tagTable} x WHERE x.record_id = rr.id AND x.tag_id = @tag)`);
        p.tag = resolveTag(review.id, q.tag, false);
      }
    }
    if (q.missingTag) {
      where.push(`NOT EXISTS (SELECT 1 FROM ${tagTable} x WHERE x.record_id = rr.id AND x.tag_id = @missing)`);
      p.missing = resolveTag(review.id, q.missingTag, false);
    }
    if (q.afterId) {
      where.push('rr.id > @after');
      p.after = Number(q.afterId);
    }
    if (q.q && String(q.q).trim()) {
      const notes = claude
        ? "EXISTS (SELECT 1 FROM review_ai_notes an WHERE an.record_id = rr.id AND an.notes LIKE @like ESCAPE '\\')"
        : "rr.notes LIKE @like ESCAPE '\\'";
      where.push("(rr.title LIKE @like ESCAPE '\\' OR rr.abstract LIKE @like ESCAPE '\\' OR rr.authors LIKE @like ESCAPE '\\' OR rr.keywords LIKE @like ESCAPE '\\' OR " + notes + ')');
      p.like = `%${likeEscape(String(q.q).trim())}%`;
    }
    if (q.searchId) {
      where.push('rr.search_id = @sid');
      p.sid = Number(q.searchId);
    }
    if (q.source) {
      where.push('rr.source = @source');
      p.source = String(q.source);
    }
    if (q.ai === 'none') where.push('NOT EXISTS (SELECT 1 FROM review_suggestions s WHERE s.record_id = rr.id)');
    else if (q.ai === 'stale') {
      // undecided records whose AI suggestion was made under older criteria (they need re-assessing).
      // In Claude's own list every stale entry counts, whatever the human decided.
      where.push((claude ? '' : 'rr.decision IS NULL AND ') + 'EXISTS (SELECT 1 FROM review_suggestions s WHERE s.record_id = rr.id AND s.criteria_version < @cv)');
      p.cv = review.criteria_version;
    } else if (q.ai === 'any') where.push('EXISTS (SELECT 1 FROM review_suggestions s WHERE s.record_id = rr.id)');
    else if (DECISIONS.includes(q.ai)) {
      where.push('(SELECT decision FROM review_suggestions s WHERE s.record_id = rr.id ORDER BY s.id DESC LIMIT 1) = @ai');
      p.ai = q.ai;
    }
    if (q.aiDisagrees) {
      where.push(
        `rr.decision IS NOT NULL AND (SELECT decision FROM review_suggestions s WHERE s.record_id = rr.id ORDER BY s.id DESC LIMIT 1) IS NOT NULL
         AND (SELECT decision FROM review_suggestions s WHERE s.record_id = rr.id ORDER BY s.id DESC LIMIT 1) <> rr.decision`
      );
    }

    const order =
      q.order === 'year_desc' ? 'rr.year DESC, rr.id'
      : q.order === 'title' ? 'rr.norm_title, rr.id'
      : q.order === 'rank' ? 'COALESCE((SELECT score FROM review_rank rk WHERE rk.record_id = rr.id), -1) DESC, rr.id'
      : 'rr.id';
    const limit = Math.min(Math.max(parseInt(q.limit, 10) || 50, 1), q.maxPage || MAX_PAGE); // maxPage: export only
    const offset = Math.max(parseInt(q.offset, 10) || 0, 0);
    const base = `FROM review_records rr WHERE ${where.join(' AND ')}`;
    const total = db.prepare(`SELECT COUNT(*) AS n ${base}`).get(p).n;
    const rows = db.prepare(`SELECT rr.* ${base} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`).all(p);
    const ids = rows.map((r) => r.id);
    const tags = tagsFor(ids);
    const sugg = suggestionsFor(ids, review.criteria_version);
    const also = alsoIn(ids);
    const ranks = rankFor(ids);
    const extra = ai.aiExtras(ids);
    const chars = q.abstractChars === undefined ? Infinity : Number(q.abstractChars);
    return {
      total,
      offset,
      limit,
      records: rows.map((r) => shapeRecord(r, { aiTags: extra.tags.get(r.id) || [], aiNotes: extra.notes.get(r.id) || '', tags: tags.get(r.id) || [], suggestion: sugg.get(r.id) || null, alsoIn: [...(also.get(r.id) || [])], chars, rank: ranks.get(r.id) ?? null })),
    };
  }

  const rankFor = (ids) => {
    const map = new Map();
    if (!ids.length) return map;
    for (const r of db.prepare(`SELECT record_id, score FROM review_rank WHERE record_id IN (${ids.map(() => '?').join(',')})`).all(...ids)) map.set(r.record_id, r.score);
    return map;
  };

  function shapeRecord(r, { tags, suggestion, alsoIn: also, chars = Infinity, rank = null, aiTags = [], aiNotes = '' }) {
    const abstract = r.abstract.length > chars ? `${r.abstract.slice(0, Math.max(0, chars))}…` : r.abstract;
    return {
      id: r.id,
      reviewId: r.review_id,
      title: r.title,
      authors: r.authors,
      year: r.year,
      venue: r.venue,
      doi: r.doi,
      url: r.url,
      keywords: r.keywords,
      source: r.source,
      searchId: r.search_id,
      abstract,
      hasAbstract: !!r.abstract,
      decision: r.decision,
      decisionReason: r.decision_reason,
      decisionAt: r.decision_at,
      notes: r.notes,
      ftDecision: r.ft_decision,
      ftReason: r.ft_reason,
      ftAt: r.ft_at,
      pdfFileId: r.pdf_file_id,
      rank: rank === null ? null : Number(rank.toFixed(3)),
      stars: rank === null ? null : stars(rank),
      dupOf: r.dup_of,
      dupReason: r.dup_reason,
      tags,
      suggestion,
      aiTags,
      aiNotes,
      alsoIn: also,
    };
  }

  function getRecord(recordId) {
    const rec = requireRecord(recordId);
    const review = requireReview(rec.review_id);
    const extra = ai.aiExtras([rec.id]);
    const out = shapeRecord(rec, {
      aiTags: extra.tags.get(rec.id) || [],
      aiNotes: extra.notes.get(rec.id) || '',
      tags: tagsFor([rec.id]).get(rec.id) || [],
      suggestion: suggestionsFor([rec.id], review.criteria_version).get(rec.id) || null,
      alsoIn: [...(alsoIn([rec.id]).get(rec.id) || [])],
      rank: rankFor([rec.id]).get(rec.id) ?? null,
    });
    out.log = db.prepare('SELECT decision, reason, created_at AS at FROM decision_log WHERE record_id = ? ORDER BY id DESC LIMIT 20').all(rec.id);
    out.fulltext = fulltext.retrievalSummary(rec.id);
    out.claudeFulltext = fulltext.claudeDecision(rec.id);
    out.mergedDuplicates = db
      .prepare('SELECT id, source, source_id AS sourceId, doi, dup_reason AS reason FROM review_records WHERE dup_of = ?')
      .all(rec.id);
    return out;
  }

  // ------------------------------------------------------------------------------------------ decisions, notes
  /** The human's decision. `decision: null` clears it (back to undecided). */
  function setDecision(recordId, { decision, reason = '' }) {
    const rec = requireRecord(recordId);
    if (rec.dup_of != null) throw new ServiceError(`Record ${rec.id} is a merged duplicate of ${rec.dup_of}. Decide on that one, or unmerge it first.`);
    if (decision !== null && !DECISIONS.includes(decision)) throw new ServiceError('decision must be keep, drop, maybe or null.');
    const why = decision === null ? '' : String(reason || '').trim().slice(0, 300);
    tx(() => {
      db.prepare('UPDATE review_records SET decision = ?, decision_reason = ?, decision_at = ? WHERE id = ?').run(decision, why, decision ? nowIso() : null, rec.id);
      db.prepare('INSERT INTO decision_log (record_id, decision, reason) VALUES (?, ?, ?)').run(rec.id, decision, why);
    })();
    return getRecord(rec.id);
  }

  function setNotes(recordId, notes) {
    const rec = requireRecord(recordId);
    db.prepare('UPDATE review_records SET notes = ? WHERE id = ?').run(String(notes ?? '').slice(0, 20000), rec.id);
    return { id: rec.id, notes: String(notes ?? '').slice(0, 20000) };
  }

  /**
   * Full-text stage decision, only for records kept at title/abstract level. `decision: null` clears it.
   * Same vocabulary as the first stage: keep / drop (with a reason) / maybe.
   */
  function setFulltextDecision(recordId, { decision, reason = '' }) {
    const rec = requireRecord(recordId);
    if (rec.dup_of != null) throw new ServiceError(`Record ${rec.id} is a merged duplicate of ${rec.dup_of}.`);
    if (rec.decision !== 'keep') throw new ServiceError('Only records kept at title/abstract level go to full-text screening.');
    if (decision !== null && !DECISIONS.includes(decision)) throw new ServiceError('decision must be keep, drop, maybe or null.');
    const why = decision === null ? '' : String(reason || '').trim().slice(0, 300);
    tx(() => {
      db.prepare('UPDATE review_records SET ft_decision = ?, ft_reason = ?, ft_at = ? WHERE id = ?').run(decision, why, decision ? nowIso() : null, rec.id);
      db.prepare('INSERT INTO decision_log (record_id, decision, reason) VALUES (?, ?, ?)').run(rec.id, decision === null ? null : `full-text ${decision}`, why);
    })();
    return getRecord(rec.id);
  }

  /** Links a record to one of Chlio's own PDF files (the id the app uses), or clears the link with null. */
  function setPdf(recordId, fileId) {
    const rec = requireRecord(recordId);
    const id = fileId === null || fileId === '' ? null : String(fileId).slice(0, 200);
    tx(() => {
      db.prepare('UPDATE review_records SET pdf_file_id = ? WHERE id = ?').run(id, rec.id);
      // having the PDF means it was retrieved; its text is extracted when first read
      if (id) {
        db.prepare(
          `INSERT INTO review_fulltext (record_id, review_id, status, route, file_id, updated_by) VALUES (?, ?, 'retrieved', 'linked-pdf', ?, 'researcher')
           ON CONFLICT (record_id) DO UPDATE SET status = 'retrieved', route = 'linked-pdf', file_id = excluded.file_id, content_json = NULL,
             chars = 0, pages = 0, note = '', updated_by = 'researcher', updated_at = datetime('now')`
        ).run(rec.id, rec.review_id, id);
      } else db.prepare("DELETE FROM review_fulltext WHERE record_id = ? AND route = 'linked-pdf'").run(rec.id);
    })();
    return { id: rec.id, pdfFileId: id };
  }

  /** Turns the AI suggestion on a record into the human's decision (the human clicked "accept"). */
  function acceptSuggestion(recordId) {
    const rec = requireRecord(recordId);
    const s = suggestionsFor([rec.id], requireReview(rec.review_id).criteria_version).get(rec.id);
    if (!s) throw new ServiceError('That record has no AI suggestion.', 404);
    return setDecision(rec.id, { decision: s.decision, reason: s.reason });
  }

  // ------------------------------------------------------------------------------------------ AI suggestions
  /**
   * Stores decisions in Claude's list (shown to the researcher as suggestions). It cannot alter a human
   * decision. `criteriaVersion`, when given, must be current so suggestions made against old criteria are refused.
   */
  function suggest(reviewId, items, { source = 'claude-desktop', criteriaVersion, createMissingTags = false } = {}) {
    const review = requireReview(reviewId);
    if (!review.allow_ai) throw new ServiceError('AI suggestions are switched off for this review.', 403);
    if (criteriaVersion !== undefined && Number(criteriaVersion) !== review.criteria_version) {
      throw new ServiceError(`The criteria changed (now version ${review.criteria_version}, you used ${criteriaVersion}). Call screening_get_review again and re-assess.`, 409);
    }
    if (!Array.isArray(items) || !items.length) throw new ServiceError('No suggestions given.');
    if (items.length > 25) throw new ServiceError('At most 25 suggestions per call.');
    const codes = new Set(listCriteria(review.id).map((c) => c.code));
    const upsert = db.prepare(
      `INSERT INTO review_suggestions (review_id, record_id, source, decision, reason, criteria_json, rationale, confidence, criteria_version)
       VALUES (@review_id, @record_id, @source, @decision, @reason, @criteria_json, @rationale, @confidence, @criteria_version)
       ON CONFLICT (record_id, source) DO UPDATE SET decision = excluded.decision, reason = excluded.reason, criteria_json = excluded.criteria_json,
         rationale = excluded.rationale, confidence = excluded.confidence, criteria_version = excluded.criteria_version, created_at = datetime('now')`
    );
    const saved = [];
    const rejected = [];
    const createdTags = [];
    tx(() => {
      const known = new Set(listTags(review.id).map((t) => t.name.toLowerCase()));
      for (const it of items) {
        const rec = db.prepare('SELECT id, review_id, dup_of FROM review_records WHERE id = ?').get(Number(it.recordId));
        if (!rec || rec.review_id !== review.id) {
          rejected.push({ recordId: it.recordId, error: 'record not in this review' });
          continue;
        }
        if (rec.dup_of != null) {
          rejected.push({ recordId: rec.id, error: `merged duplicate of ${rec.dup_of}` });
          continue;
        }
        if (!DECISIONS.includes(it.decision)) {
          rejected.push({ recordId: rec.id, error: 'decision must be keep, drop or maybe' });
          continue;
        }
        const crit = (Array.isArray(it.criteria) ? it.criteria : [])
          .map((c) => ({ code: String(c.code || '').toUpperCase(), met: ['yes', 'no', 'unclear'].includes(c.met) ? c.met : 'unclear' }))
          .filter((c) => codes.has(c.code));
        const reason = it.decision === 'drop' ? String(it.reason || '').trim().toUpperCase() : '';
        if (reason && !codes.has(reason)) {
          rejected.push({ recordId: rec.id, error: `reason must be one criterion code of this review, not "${it.reason}"` });
          continue;
        }
        // checked before anything is written, so a mistyped tag does not leave a half-recorded record
        const tags = (Array.isArray(it.tags) ? it.tags : []).map((t) => String(t).trim()).filter(Boolean);
        const unknown = createMissingTags ? undefined : tags.find((t) => !known.has(t.toLowerCase()));
        if (unknown) {
          rejected.push({ recordId: rec.id, error: `unknown tag "${unknown}": use an existing tag or set create_missing_tags` });
          continue;
        }
        upsert.run({
          reason,
          review_id: review.id,
          record_id: rec.id,
          source,
          decision: it.decision,
          criteria_json: JSON.stringify(crit),
          rationale: String(it.rationale || '').slice(0, 600),
          confidence: Number.isFinite(it.confidence) ? Math.min(1, Math.max(0, it.confidence)) : null,
          criteria_version: review.criteria_version,
        });
        if (tags.length) createdTags.push(...assignTags(review.id, [{ recordIds: [rec.id], add: tags }], { list: 'ai' }).created);
        saved.push(rec.id);
      }
    })();
    return { saved: saved.length, savedIds: saved, rejected, createdTags };
  }

  /** One record of Claude's list, changed in one transaction (used by the REST API). */
  function updateAiEntry(reviewId, recordId, { decision, reason, rationale, confidence, criteria, notes, addTags = [], removeTags = [] }) {
    return tx(() => {
      const review = ai.writable(reviewId);
      const rec = ai.requireOwn(review, recordId);
      if (decision === null) ai.clearAiDecisions(review.id, [rec.id]);
      else if (decision !== undefined) {
        const out = suggest(review.id, [{ recordId: rec.id, decision, reason, rationale, confidence, criteria }]);
        if (out.rejected.length) throw new ServiceError(out.rejected[0].error);
      }
      if (notes !== undefined) ai.writeNote(review, rec, notes, 'replace');
      if (addTags.length || removeTags.length) assignTags(review.id, [{ recordIds: [rec.id], add: addTags, remove: removeTags }], { list: 'ai' });
      return getRecord(rec.id);
    })();
  }

  // ------------------------------------------------------------------------------------------ stats
  function stats(reviewId) {
    const review = requireReview(reviewId);
    const c = counts(review.id);
    const searches = listSearches(review.id);
    const dropReasons = db
      .prepare(
        `SELECT decision_reason AS reason, COUNT(*) AS n FROM review_records
         WHERE review_id = ? AND dup_of IS NULL AND decision = 'drop' GROUP BY decision_reason ORDER BY n DESC`
      )
      .all(review.id)
      .map((r) => ({ reason: r.reason || '(none given)', count: r.n }));

    const pairs = db
      .prepare(
        `SELECT rr.decision AS human, (SELECT decision FROM review_suggestions s WHERE s.record_id = rr.id ORDER BY s.id DESC LIMIT 1) AS ai
         FROM review_records rr WHERE rr.review_id = ? AND rr.dup_of IS NULL AND rr.decision IS NOT NULL`
      )
      .all(review.id)
      .filter((p) => p.ai);
    const suggested = db
      .prepare('SELECT COUNT(DISTINCT s.record_id) AS n FROM review_suggestions s JOIN review_records r ON r.id = s.record_id WHERE s.review_id = ? AND r.dup_of IS NULL')
      .get(review.id).n;
    const stale = db
      .prepare(
        `SELECT COUNT(DISTINCT s.record_id) AS n FROM review_suggestions s JOIN review_records r ON r.id = s.record_id
         WHERE s.review_id = ? AND r.dup_of IS NULL AND s.criteria_version < ?`
      )
      .get(review.id, review.criteria_version).n;

    return {
      criteriaVersion: review.criteria_version,
      flow: {
        identifiedBySearch: searches.map((s) => ({ searchId: s.id, database: s.database, retrieved: s.retrieved, reported: s.reportedCount, queryConfirmed: s.queryConfirmed, status: s.status, method: s.method, via: s.via })),
        identified: c.identified,
        duplicatesRemoved: c.duplicates,
        screened: c.unique,
        keep: c.keep,
        drop: c.drop,
        maybe: c.maybe,
        undecided: c.undecided,
        dropReasons,
        fulltext: {
          toAssess: c.keep, // records kept at title/abstract level
          pending: c.ftTodo,
          keep: c.ftKeep,
          maybe: c.ftMaybe,
          drop: c.ftDrop,
          // the researcher's keeps that were looked for and could not be had, and are not already decided
          notRetrieved: db
            .prepare(
              `SELECT COUNT(*) AS n FROM review_records r JOIN review_fulltext f ON f.record_id = r.id
               WHERE r.review_id = ? AND r.dup_of IS NULL AND r.decision = 'keep' AND r.ft_decision IS NULL AND f.status <> 'retrieved'`
            )
            .get(review.id).n,
          dropReasons: db
            .prepare(
              `SELECT ft_reason AS reason, COUNT(*) AS n FROM review_records
               WHERE review_id = ? AND dup_of IS NULL AND ft_decision = 'drop' GROUP BY ft_reason ORDER BY n DESC`
            )
            .all(review.id)
            .map((r) => ({ reason: r.reason || '(none given)', count: r.n })),
        },
      },
      ranking: (() => {
        try {
          return JSON.parse(review.rank_info || '{}');
        } catch {
          return {};
        }
      })(),
      tags: listTags(review.id).map((t) => ({ name: t.name, count: t.count })),
      ai: { suggested, withoutSuggestion: c.unique - suggested, stale, counts: ai.aiCounts(review.id), dropReasons: ai.aiDropReasons(review.id), ...agreement(pairs) },
    };
  }

  /** Agreement between the human decision and the latest AI suggestion, over records that have both. */
  function agreement(pairs) {
    const n = pairs.length;
    if (!n) return { compared: 0, agreement: null, kappa: null, aiDropHumanKeep: 0, aiKeepHumanDrop: 0 };
    const agree = pairs.filter((p) => p.ai === p.human).length;
    const po = agree / n;
    let pe = 0;
    for (const d of DECISIONS) {
      pe += (pairs.filter((p) => p.ai === d).length / n) * (pairs.filter((p) => p.human === d).length / n);
    }
    return {
      compared: n,
      agreement: Number(po.toFixed(3)),
      kappa: pe === 1 ? null : Number(((po - pe) / (1 - pe)).toFixed(3)),
      aiDropHumanKeep: pairs.filter((p) => p.ai === 'drop' && p.human === 'keep').length,
      aiKeepHumanDrop: pairs.filter((p) => p.ai === 'keep' && p.human === 'drop').length,
    };
  }

  const api = {
    createReview, updateReview, deleteReview, listReviews, getReview,
    addCriterion, updateCriterion, removeCriterion, criteriaHistory,
    listTags, createTag, createTags, updateTag, deleteTag, setRecordTags, assignTags,
    importRecords, importFile, addRecords, listSearches, updateSearch, unmerge,
    listRecords, getRecord, setDecision, setNotes, acceptSuggestion,
    setFulltextDecision, setPdf,
    suggest, updateAiEntry, stats,
  };
  // Later additions live in their own modules; they share the helpers above.
  const ai = createAiList({ db, tx, requireReview, requireRecord, getRecord, ServiceError });
  Object.assign(api, { setAiNotes: ai.setAiNotes, clearAiDecisions: ai.clearAiDecisions, resetAiEntry: ai.resetAiEntry });
  const reading = createReadingSync({ db, requireReview, importRecords, ServiceError });
  Object.assign(api, { linkProject: reading.linkProject, syncReadingLists: reading.syncReadingLists });

  const ctx = { writableByAi: ai.writable, db, tx, requireReview, requireRecord, getReview, getRecord, listRecords, listCriteria, listSearches, stats, counts, ServiceError, DECISIONS };
  Object.assign(api, createRanking(ctx), createCharting(ctx), createDedupe(ctx), createExport(ctx), createReport({ ...ctx, api }));
  const fulltext = createFullText({ ...ctx, uploadsDir, ...(get ? { get } : {}), ...(resolve ? { resolve } : {}) });
  Object.assign(api, fulltext);
  return api;
}
