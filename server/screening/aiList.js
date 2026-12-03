/**
 * Claude's own screening list, kept completely apart from the researcher's.
 *
 *   decision, primary reason, per-criterion findings, rationale -> review_suggestions
 *   tags                                                        -> review_ai_record_tags
 *   notes                                                       -> review_ai_notes
 *
 * The tag NAMES are the review's shared vocabulary; which record carries which tag is separate per list.
 * Nothing here writes to a human column (decision, notes, review_record_tags), and none of it is counted in PRISMA.
 */
const MAX_NOTE = 20000;

export function createAiList({ db, tx, requireReview, requireRecord, getRecord, ServiceError }) {
  /** Every write to Claude's list respects the per-review switch. */
  function writable(reviewId) {
    const r = requireReview(reviewId);
    if (!r.allow_ai) throw new ServiceError('AI suggestions are switched off for this review.', 403);
    return r;
  }

  function requireOwn(review, recordId) {
    const rec = requireRecord(recordId);
    if (rec.review_id !== review.id) throw new ServiceError(`Record ${recordId} is not in review ${review.id}. Nothing was changed.`);
    if (rec.dup_of != null) throw new ServiceError(`Record ${rec.id} is a merged duplicate of ${rec.dup_of}. Nothing was changed.`);
    return rec;
  }

  function writeNote(review, rec, note, mode) {
    const cur = db.prepare('SELECT notes FROM review_ai_notes WHERE record_id = ?').get(rec.id)?.notes || '';
    const next = (mode === 'append' ? [cur, String(note).trim()].filter(Boolean).join('\n\n') : String(note ?? '').trim()).slice(0, MAX_NOTE);
    if (!next) db.prepare('DELETE FROM review_ai_notes WHERE record_id = ?').run(rec.id);
    else {
      db.prepare(
        `INSERT INTO review_ai_notes (record_id, review_id, notes) VALUES (?, ?, ?)
         ON CONFLICT (record_id) DO UPDATE SET notes = excluded.notes, updated_at = datetime('now')`
      ).run(rec.id, review.id, next);
    }
  }

  /** `items`: [{recordId, note, mode: 'replace'|'append'}]. All or nothing; an empty replacement deletes the note. */
  function setAiNotes(reviewId, items) {
    const review = writable(reviewId);
    return tx(() => {
      for (const it of items) writeNote(review, requireOwn(review, it.recordId), it.note, it.mode);
      return { records: items.length };
    })();
  }

  /** Removes Claude's decision (and its findings and rationale). Its tags and notes stay. */
  function clearAiDecisions(reviewId, recordIds) {
    const review = writable(reviewId);
    return tx(() => {
      let cleared = 0;
      for (const id of recordIds) cleared += db.prepare('DELETE FROM review_suggestions WHERE record_id = ?').run(requireOwn(review, id).id).changes;
      return { cleared };
    })();
  }

  /** Empties Claude's entry for one record: decision, tags and notes. The researcher may do this even with AI off. */
  function resetAiEntry(recordId) {
    const rec = requireRecord(recordId);
    tx(() => {
      for (const t of ['review_suggestions', 'review_ai_record_tags', 'review_ai_notes']) db.prepare(`DELETE FROM ${t} WHERE record_id = ?`).run(rec.id);
    })();
    return getRecord(rec.id);
  }

  function aiExtras(ids) {
    const tags = new Map();
    const notes = new Map();
    if (!ids.length) return { tags, notes };
    const marks = ids.map(() => '?').join(',');
    for (const r of db
      .prepare(`SELECT x.record_id, t.id, t.name, t.color FROM review_ai_record_tags x JOIN review_tags t ON t.id = x.tag_id WHERE x.record_id IN (${marks}) ORDER BY t.name`)
      .all(...ids)) {
      if (!tags.has(r.record_id)) tags.set(r.record_id, []);
      tags.get(r.record_id).push({ id: r.id, name: r.name, color: r.color });
    }
    for (const r of db.prepare(`SELECT record_id, notes FROM review_ai_notes WHERE record_id IN (${marks})`).all(...ids)) notes.set(r.record_id, r.notes);
    return { tags, notes };
  }

  /** Counts of Claude's list over unique records, plus the reasons behind its drops. */
  function aiCounts(reviewId) {
    const rows = db
      .prepare(
        `SELECT s.decision, COUNT(*) AS n FROM review_records r
         LEFT JOIN review_suggestions s ON s.id = (SELECT MAX(id) FROM review_suggestions x WHERE x.record_id = r.id)
         WHERE r.review_id = ? AND r.dup_of IS NULL GROUP BY s.decision`
      )
      .all(Number(reviewId));
    const of = (d) => rows.find((r) => r.decision === d)?.n || 0;
    const out = { undecided: of(null), keep: of('keep'), drop: of('drop'), maybe: of('maybe') };
    return { ...out, total: out.undecided + out.keep + out.drop + out.maybe };
  }

  function aiDropReasons(reviewId) {
    return db
      .prepare(
        `SELECT s.reason, COUNT(*) AS n FROM review_records r
         JOIN review_suggestions s ON s.id = (SELECT MAX(id) FROM review_suggestions x WHERE x.record_id = r.id)
         WHERE r.review_id = ? AND r.dup_of IS NULL AND s.decision = 'drop' GROUP BY s.reason ORDER BY n DESC`
      )
      .all(Number(reviewId))
      .map((r) => ({ reason: r.reason || '(none given)', count: r.n }));
  }

  return { setAiNotes, clearAiDecisions, resetAiEntry, aiExtras, aiCounts, aiDropReasons, writeNote, requireOwn, writable };
}
