/**
 * Keeps a literature review in step with the reading list of the project it is linked to.
 *
 * One way only (reading list -> review) and additive:
 *  - a paper added to the project's list becomes a record (duplicate detection as for any import);
 *  - a paper whose details change updates its record: freely while undecided, only filling blanks once decided;
 *  - a paper removed from the list, or moved away, KEEPS its record, because screening decisions and PRISMA
 *    counts are part of the review's audit trail.
 *
 * It runs inside every save of the app state (see stateStore.js), so it covers the browser and the MCP server alike.
 */
import crypto from 'node:crypto';
import { createStateStore } from '../stateStore.js';
import { normTitle, recordFromFields } from './parse.js';

const FIELDS = ['title', 'authors', 'year', 'doi', 'venue', 'abstract', 'url'];

export function createReadingSync({ db, requireReview, importRecords, ServiceError }) {
  const state = createStateStore(db);
  const readState = () => state.loadStatePayload() || {};
  const list = (s, key) => (Array.isArray(s?.[key]) ? s[key] : []);

  /** Accepts a project id or its name (any case). */
  function findProject(ref, s = readState()) {
    const projects = list(s, 'projects');
    const wanted = String(ref).trim().toLowerCase();
    const byId = projects.find((p) => p.id === ref);
    const matches = byId ? [byId] : projects.filter((p) => String(p.name).trim().toLowerCase() === wanted);
    if (matches.length === 1) return matches[0];
    const known = projects.map((p) => `${p.name} [${p.id}]`).join(', ') || 'none';
    throw new ServiceError(matches.length ? `Several projects are called "${ref}"; use the id. Projects: ${known}` : `No project "${ref}". Projects: ${known}`, 404);
  }

  function toRecord(item) {
    const arxiv = item.arxivId ? `https://arxiv.org/abs/${item.arxivId}` : '';
    const url = /^https?:\/\//i.test(item.url || '') ? item.url : arxiv;
    return recordFromFields({
      title: item.title, authors: item.authors, year: item.year, doi: item.doi, venue: item.venue,
      abstract: item.abstract, url, source: item.source, sourceId: item.id,
    });
  }

  const fingerprint = (rec) => crypto.createHash('sha1').update(JSON.stringify(FIELDS.map((f) => rec[f] ?? ''))).digest('hex');

  function updateRecord(recordId, rec) {
    const cur = db.prepare('SELECT * FROM review_records WHERE id = ?').get(recordId);
    if (!cur) return;
    const decided = cur.decision != null;
    const next = {};
    for (const f of FIELDS) {
      const blank = cur[f] == null || cur[f] === '';
      next[f] = (!decided || blank) && rec[f] != null && rec[f] !== '' ? rec[f] : cur[f];
    }
    db.prepare(
      `UPDATE review_records SET title=@title, authors=@authors, year=@year, doi=@doi, venue=@venue, abstract=@abstract,
       url=@url, norm_title=@norm_title WHERE id=@id`
    ).run({ ...next, doi: next.doi || null, norm_title: normTitle(next.title), id: cur.id });
    // a merged duplicate may carry the abstract or DOI its surviving record lacks
    if (cur.dup_of != null) {
      db.prepare(
        `UPDATE review_records SET abstract = CASE WHEN abstract = '' THEN @abstract ELSE abstract END,
         doi = CASE WHEN doi IS NULL OR doi = '' THEN NULLIF(@doi, '') ELSE doi END WHERE id = @id`
      ).run({ id: cur.dup_of, abstract: next.abstract || '', doi: next.doi || '' });
    }
  }

  function syncOne(review, s) {
    const result = { added: 0, updated: 0, duplicates: 0 };
    const project = list(s, 'projects').find((p) => p.id === review.project_id);
    if (!project) return result;
    const items = list(s, 'readingList').filter((i) => i && i.id && i.projectId === project.id);

    return db.transaction(() => {
      const links = new Map(db.prepare('SELECT * FROM review_reading_links WHERE review_id = ?').all(review.id).map((l) => [l.item_id, l]));
      const fresh = [];
      for (const item of items) {
        const rec = toRecord(item);
        if (!rec.title) continue;
        const fp = fingerprint(rec);
        const link = links.get(item.id);
        if (!link) fresh.push({ item, rec, fp });
        else if (link.fingerprint !== fp) {
          updateRecord(link.record_id, rec);
          db.prepare('UPDATE review_reading_links SET fingerprint = ? WHERE review_id = ? AND item_id = ?').run(fp, review.id, item.id);
          result.updated++;
        }
      }
      if (!fresh.length) return result;

      const search = db
        .prepare("SELECT id FROM review_searches WHERE review_id = ? AND json_extract(meta_json, '$.readingProject') = ?")
        .get(review.id, project.id);
      const report = importRecords(review.id, fresh.map((f) => f.rec), {
        appendTo: search?.id,
        database: `Reading list: ${project.name}`,
        queryText: `Synced from the reading list of the Chlio project "${project.name}".`,
        runAt: new Date().toISOString().slice(0, 10),
        method: 'other',
        via: 'sync',
        meta: { readingProject: project.id },
      });
      const link = db.prepare('INSERT INTO review_reading_links (review_id, item_id, record_id, fingerprint) VALUES (?, ?, ?, ?)');
      fresh.forEach((f, i) => link.run(review.id, f.item.id, report.ids[i], f.fp));
      result.added = report.added;
      result.duplicates = report.duplicates.doi + report.duplicates.title;
      return result;
    })();
  }

  /** Called after every state save. One failing review must not stop the others, or the save itself. */
  function syncReadingLists(s) {
    for (const review of db.prepare("SELECT * FROM reviews WHERE project_id IS NOT NULL AND project_id <> ''").all()) {
      try {
        syncOne(review, s);
      } catch (e) {
        console.error(`[reading-sync] review ${review.id} failed:`, e);
      }
    }
  }

  /** Links (or, with a null/empty ref, unlinks) a project and syncs immediately. */
  function linkProject(reviewId, ref) {
    // IMMEDIATE: the state must not change between reading it and writing the records
    return db.transaction(() => {
      const review = requireReview(reviewId);
      const s = readState();
      const projectId = ref ? findProject(ref, s).id : null;
      db.prepare("UPDATE reviews SET project_id = ?, updated_at = datetime('now') WHERE id = ?").run(projectId, review.id);
      return projectId ? syncOne({ ...review, project_id: projectId }, s) : { added: 0, updated: 0, duplicates: 0 };
    }).immediate();
  }

  /** What the linked project's list and the review currently look like, or null when not linked. */
  function readingInfo(review) {
    if (!review.project_id) return null;
    const s = readState();
    const project = list(s, 'projects').find((p) => p.id === review.project_id);
    const onList = new Set(list(s, 'readingList').filter((i) => i?.projectId === review.project_id).map((i) => i.id));
    const synced = db.prepare('SELECT item_id FROM review_reading_links WHERE review_id = ?').all(review.id);
    return {
      projectName: project?.name ?? null,
      onList: onList.size,
      synced: synced.filter((l) => onList.has(l.item_id)).length,
      noLongerOnList: synced.filter((l) => !onList.has(l.item_id)).length,
    };
  }

  return { findProject, linkProject, syncReadingLists, readingInfo };
}
