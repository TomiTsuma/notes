/**
 * Ranking service: trains the ranker (ranker.js) on the researcher's keep/drop decisions and stores a score for
 * every record that has no decision yet. Scores only order the list ("most likely keep first"); nothing else uses them.
 */
import { rank } from './ranker.js';

const textOf = (r) => `${r.title} ${r.title} ${r.keywords} ${r.abstract}`;

export function createRanking({ db, tx, requireReview }) {
  function computeRanking(reviewId) {
    const review = requireReview(reviewId);
    const rows = db
      .prepare('SELECT id, title, keywords, abstract, decision FROM review_records WHERE review_id = ? AND dup_of IS NULL')
      .all(review.id);
    const labeled = rows.filter((r) => r.decision === 'keep' || r.decision === 'drop').map((r) => ({ id: r.id, text: textOf(r), label: r.decision === 'keep' ? 1 : 0 }));
    const unlabeled = rows.filter((r) => r.decision !== 'keep' && r.decision !== 'drop').map((r) => ({ id: r.id, text: textOf(r) }));
    const out = rank({ labeled, unlabeled });
    if (!out.ready) return { ready: false, reason: out.reason, nKeep: out.nKeep, nDrop: out.nDrop };
    const info = { computedAt: new Date().toISOString(), nKeep: out.nKeep, nDrop: out.nDrop, auc: out.auc, scored: out.scores.size, decidedAtTraining: labeled.length };
    tx(() => {
      db.prepare('DELETE FROM review_rank WHERE review_id = ?').run(review.id);
      const ins = db.prepare('INSERT INTO review_rank (record_id, review_id, score) VALUES (?, ?, ?)');
      for (const [id, score] of out.scores) ins.run(id, review.id, score);
      db.prepare("UPDATE reviews SET rank_info = ?, updated_at = datetime('now') WHERE id = ?").run(JSON.stringify(info), review.id);
    })();
    return { ready: true, ...info };
  }
  return { computeRanking };
}
