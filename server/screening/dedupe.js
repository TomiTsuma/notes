/**
 * Near-duplicate proposals and manual merges. Exact DOI / exact-title matches are merged automatically at import
 * (service.js); this finds the rest (small spelling differences, subtitles, word-order changes) and lets the
 * researcher confirm each pair. Nothing is merged without a click, and a "not a duplicate" answer is remembered.
 * Claude can add pairs it noticed (proposals); they are listed first, in the same panel.
 */
import { tokenize } from './ranker.js';

const words = (normTitle) => [...new Set(tokenize(normTitle).filter((w) => !w.includes('_')))];
const jaccard = (a, b) => {
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter || 1);
};

// With the same first author, a looser title match is still worth showing (retitled preprints, reworded subtitles).
const SAME_AUTHOR_THRESHOLD = 0.6;
// Databases write names differently ("Zhang, Wei" / "Zhang W."), so compare name parts rather than whole strings.
const firstAuthor = (authors) => String(authors || '').split(';')[0].toLowerCase().split(/[^\p{L}]+/u).filter((w) => w.length > 1);
const sameFirstAuthor = (a, b) => firstAuthor(a).some((w) => firstAuthor(b).includes(w));

export function createDedupe({ db, tx, requireReview, requireRecord, getRecord, ServiceError, writableByAi }) {
  function findDuplicateCandidates(reviewId, { threshold = 0.8, limit = 100 } = {}) {
    const review = requireReview(reviewId);
    const rows = db
      .prepare('SELECT id, title, authors, norm_title, year, doi, source, decision FROM review_records WHERE review_id = ? AND dup_of IS NULL ORDER BY id')
      .all(review.id);
    const dismissed = new Set(db.prepare('SELECT a, b FROM review_dup_dismissed WHERE review_id = ?').all(review.id).map((d) => `${d.a}-${d.b}`));
    const sets = rows.map((r) => new Set(words(r.norm_title)));
    const index = new Map(); // word -> row indexes (skip very common words: they make every pair a candidate)
    sets.forEach((set, i) => { for (const w of set) { if (!index.has(w)) index.set(w, []); index.get(w).push(i); } });
    const pairs = [];
    for (let i = 0; i < rows.length; i++) {
      if (sets[i].size < 3) continue;
      const shared = new Map();
      for (const w of sets[i]) {
        const list = index.get(w);
        if (list.length > 60) continue;
        for (const j of list) if (j > i) shared.set(j, (shared.get(j) || 0) + 1);
      }
      for (const [j, n] of shared) {
        const floor = Math.min(threshold, SAME_AUTHOR_THRESHOLD);
        if (n < Math.ceil(floor * Math.min(sets[i].size, sets[j].size) * 0.7)) continue;
        const a = rows[i];
        const b = rows[j];
        if (a.year && b.year && Math.abs(a.year - b.year) > 1) continue;
        if (a.doi && b.doi && a.doi === b.doi) continue;
        if (dismissed.has(`${a.id}-${b.id}`)) continue;
        const sim = jaccard(sets[i], sets[j]);
        if (sim >= threshold || (sim >= floor && sameFirstAuthor(a.authors, b.authors))) pairs.push({ similarity: Number(sim.toFixed(3)), a, b });
      }
    }
    pairs.sort((x, y) => y.similarity - x.similarity || x.a.id - y.a.id);
    const shape = (r) => ({ id: r.id, title: r.title, year: r.year, doi: r.doi, source: r.source, decision: r.decision });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const similarity = (a, b) => Number(jaccard(new Set(words(a.norm_title)), new Set(words(b.norm_title))).toFixed(3));
    const proposed = db
      .prepare('SELECT a, b, reason FROM review_dup_proposals WHERE review_id = ? ORDER BY a, b')
      .all(review.id)
      .filter((p) => byId.has(p.a) && byId.has(p.b) && !dismissed.has(`${p.a}-${p.b}`)) // merged or dismissed ones drop out
      .map((p) => ({ similarity: similarity(byId.get(p.a), byId.get(p.b)), a: byId.get(p.a), b: byId.get(p.b), proposedBy: 'claude', reason: p.reason }));
    const listed = new Set(proposed.map((p) => `${p.a.id}-${p.b.id}`));
    const all = [...proposed, ...pairs.filter((p) => !listed.has(`${p.a.id}-${p.b.id}`))];
    return { total: all.length, pairs: all.slice(0, limit).map((p) => ({ ...p, a: shape(p.a), b: shape(p.b) })) };
  }

  /** Records pairs for the researcher to look at. Changes no record. */
  function proposeDuplicates(reviewId, items) {
    const review = writableByAi(reviewId);
    return tx(() => {
      let proposed = 0;
      const rejected = [];
      for (const it of items) {
        const [lo, hi] = [Number(it.a), Number(it.b)].sort((x, y) => x - y);
        const found = db.prepare('SELECT COUNT(*) AS n FROM review_records WHERE review_id = ? AND dup_of IS NULL AND id IN (?, ?)').get(review.id, lo, hi).n;
        let error = null;
        if (lo === hi) error = 'same record twice';
        else if (found !== 2) error = 'both must be unmerged records of this review';
        else if (db.prepare('SELECT 1 FROM review_dup_dismissed WHERE review_id = ? AND a = ? AND b = ?').get(review.id, lo, hi)) error = 'dismissed by the researcher as not a duplicate';
        if (error) {
          rejected.push({ a: lo, b: hi, error });
          continue;
        }
        db.prepare(
          `INSERT INTO review_dup_proposals (review_id, a, b, reason) VALUES (?, ?, ?, ?)
           ON CONFLICT (review_id, a, b) DO UPDATE SET reason = excluded.reason`
        ).run(review.id, lo, hi, String(it.reason || '').trim().slice(0, 300));
        proposed++;
      }
      return { proposed, rejected };
    })();
  }

  /** Merges `dupId` into `intoId`; decision, notes and tags move across when the survivor has none of its own. */
  function mergeRecords(reviewId, intoId, dupId) {
    const review = requireReview(reviewId);
    const into = requireRecord(intoId);
    const dup = requireRecord(dupId);
    if (into.id === dup.id) throw new ServiceError('Choose two different records.');
    if (into.review_id !== review.id || dup.review_id !== review.id) throw new ServiceError('Both records must belong to this review.');
    if (into.dup_of != null || dup.dup_of != null) throw new ServiceError('One of the records is already merged into another.');
    tx(() => {
      db.prepare(
        `UPDATE review_records SET
           abstract = CASE WHEN abstract = '' THEN @abstract ELSE abstract END,
           doi = CASE WHEN doi IS NULL OR doi = '' THEN NULLIF(@doi, '') ELSE doi END,
           notes = CASE WHEN notes = '' THEN @notes ELSE notes END,
           decision = COALESCE(decision, @decision),
           decision_reason = CASE WHEN decision IS NULL THEN @reason ELSE decision_reason END,
           decision_at = CASE WHEN decision IS NULL THEN @decision_at ELSE decision_at END
         WHERE id = @id`
      ).run({ id: into.id, abstract: dup.abstract, doi: dup.doi || '', notes: dup.notes, decision: dup.decision, reason: dup.decision_reason, decision_at: dup.decision_at });
      db.prepare('INSERT OR IGNORE INTO review_record_tags (record_id, tag_id) SELECT ?, tag_id FROM review_record_tags WHERE record_id = ?').run(into.id, dup.id);
      db.prepare('DELETE FROM review_record_tags WHERE record_id = ?').run(dup.id);
      // Claude's list follows the same rule: the survivor keeps its own entry, otherwise it inherits the duplicate's
      db.prepare('INSERT OR IGNORE INTO review_ai_record_tags (record_id, tag_id) SELECT ?, tag_id FROM review_ai_record_tags WHERE record_id = ?').run(into.id, dup.id);
      db.prepare('DELETE FROM review_ai_record_tags WHERE record_id = ?').run(dup.id);
      db.prepare('UPDATE OR IGNORE review_suggestions SET record_id = ? WHERE record_id = ?').run(into.id, dup.id);
      db.prepare('UPDATE OR IGNORE review_ai_notes SET record_id = ? WHERE record_id = ?').run(into.id, dup.id);
      db.prepare('UPDATE OR IGNORE review_fulltext SET record_id = ? WHERE record_id = ?').run(into.id, dup.id);
      db.prepare('UPDATE OR IGNORE review_ft_suggestions SET record_id = ? WHERE record_id = ?').run(into.id, dup.id);
      db.prepare('UPDATE review_records SET dup_of = ? WHERE dup_of = ?').run(into.id, dup.id); // earlier merges follow
      db.prepare("UPDATE review_records SET dup_of = ?, dup_reason = 'manual', decision = NULL, decision_reason = '', decision_at = NULL WHERE id = ?").run(into.id, dup.id);
      db.prepare('DELETE FROM review_rank WHERE record_id = ?').run(dup.id);
    })();
    return getRecord(into.id);
  }

  function dismissDuplicate(reviewId, a, b) {
    const review = requireReview(reviewId);
    const [lo, hi] = [Number(a), Number(b)].sort((x, y) => x - y);
    db.prepare('INSERT OR IGNORE INTO review_dup_dismissed (review_id, a, b) VALUES (?, ?, ?)').run(review.id, lo, hi);
    return { dismissed: [lo, hi] };
  }

  return { findDuplicateCandidates, proposeDuplicates, mergeRecords, dismissDuplicate };
}
