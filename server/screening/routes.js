/**
 * REST API for the Chlio UI, mounted at /api (already behind the session/token middleware).
 * Thin wrapper over the screening service; the human's decisions are only ever written here.
 */
import express from 'express';
import { ServiceError } from './service.js';

const csvCell = (v) => {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function createScreeningRouter(svc) {
  const router = express.Router();
  router.use(express.json({ limit: '60mb' })); // an import sends the file text in the body

  const wrap = (fn) => (req, res) => {
    try {
      const out = fn(req, res);
      if (out !== undefined) res.json(out);
    } catch (e) {
      if (e instanceof ServiceError) return res.status(e.status).json({ error: e.message });
      console.error('[screening]', e);
      res.status(500).json({ error: 'Internal error' });
    }
  };

  // reviews
  router.get('/reviews', wrap(() => svc.listReviews()));
  router.post('/reviews', wrap((req, res) => res.status(201).json(svc.createReview(req.body || {}))));
  router.get('/reviews/:id', wrap((req) => svc.getReview(req.params.id)));
  router.patch('/reviews/:id', wrap((req) => svc.updateReview(req.params.id, req.body || {})));
  router.delete('/reviews/:id', wrap((req) => svc.deleteReview(req.params.id)));

  // criteria (the researcher writes these; Claude can too, through MCP)
  router.post('/reviews/:id/criteria', wrap((req) => svc.addCriterion(req.params.id, req.body || {})));
  router.patch('/reviews/:id/criteria/:code', wrap((req) => svc.updateCriterion(req.params.id, req.params.code, req.body || {})));
  router.delete('/reviews/:id/criteria/:code', wrap((req) => svc.removeCriterion(req.params.id, req.params.code)));

  router.get('/reviews/:id/criteria-history', wrap((req) => svc.criteriaHistory(req.params.id, { from: req.query.from, to: req.query.to })));

  // tags
  router.get('/reviews/:id/tags', wrap((req) => svc.listTags(req.params.id)));
  router.post('/reviews/:id/tags', wrap((req, res) => res.status(201).json(svc.createTag(req.params.id, req.body || {}))));
  router.patch('/reviews/:id/tags/:tagId', wrap((req) => svc.updateTag(req.params.id, req.params.tagId, req.body || {})));
  router.delete('/reviews/:id/tags/:tagId', wrap((req) => svc.deleteTag(req.params.id, req.params.tagId)));

  // searches + import
  router.get('/reviews/:id/searches', wrap((req) => svc.listSearches(req.params.id)));
  router.patch('/reviews/:id/searches/:searchId', wrap((req) => svc.updateSearch(req.params.id, req.params.searchId, req.body || {})));
  router.post('/reviews/:id/import', wrap((req) => {
    const { filename, text, database, queryText, queryConfirmed, runAt, reportedCount, method } = req.body || {};
    if (typeof text !== 'string' || !text.trim()) throw new ServiceError('Send the file contents as "text".');
    return svc.importFile(req.params.id, { filename, text, database, method, queryText, queryConfirmed: !!queryConfirmed, runAt, reportedCount: reportedCount == null ? undefined : Number(reportedCount) });
  }));

  router.get('/reviews/:id/stats', wrap((req) => svc.stats(req.params.id)));

  // records
  router.get('/reviews/:id/records', wrap((req) => svc.listRecords(req.params.id, {
    list: req.query.list, view: req.query.view, tag: req.query.tag, q: req.query.q, searchId: req.query.searchId, source: req.query.source,
    ai: req.query.ai, aiDisagrees: req.query.aiDisagrees === '1', order: req.query.order, limit: req.query.limit, offset: req.query.offset,
  })));
  router.get('/records/:rid', wrap((req) => svc.getRecord(req.params.rid)));
  router.put('/records/:rid/decision', wrap((req) => svc.setDecision(req.params.rid, { decision: req.body?.decision ?? null, reason: req.body?.reason })));
  router.put('/records/:rid/notes', wrap((req) => svc.setNotes(req.params.rid, req.body?.notes)));
  router.post('/records/:rid/tags', wrap((req) => svc.setRecordTags(req.params.rid, { add: req.body?.add || [], remove: req.body?.remove || [] })));
  router.post('/records/:rid/accept-suggestion', wrap((req) => svc.acceptSuggestion(req.params.rid)));
  // Claude's own list for a record. Writing here never touches the researcher's decision, tags or notes.
  router.put('/records/:rid/claude', wrap((req) => {
    const { reviewId } = svc.getRecord(req.params.rid);
    const recordId = Number(req.params.rid);
    const { decision, reason, rationale, confidence, criteria, notes, addTags = [], removeTags = [] } = req.body || {};
    return svc.updateAiEntry(reviewId, recordId, { decision, reason, rationale, confidence, criteria, notes, addTags, removeTags });
  }));
  router.delete('/records/:rid/claude', wrap((req) => svc.resetAiEntry(req.params.rid)));
  router.post('/records/:rid/unmerge', wrap((req) => svc.unmerge(req.params.rid)));

  // full-text stage + linking a record to one of Chlio's PDF files
  router.put('/records/:rid/fulltext', wrap((req) => svc.setFulltextDecision(req.params.rid, { decision: req.body?.decision ?? null, reason: req.body?.reason })));
  router.put('/records/:rid/pdf', wrap((req) => svc.setPdf(req.params.rid, req.body?.fileId ?? null)));

  // retrieval log: counts per review, and a status the researcher records by hand (e.g. interlibrary loan requested)
  router.get('/reviews/:id/fulltext', wrap((req) => svc.fulltextStats(req.params.id)));
  router.put('/records/:rid/retrieval', async (req, res) => {
    try {
      const { reviewId } = svc.getRecord(req.params.rid);
      res.json(await svc.attach(reviewId, req.params.rid, { status: req.body?.status, note: req.body?.note, by: 'researcher' }));
    } catch (e) {
      if (e instanceof ServiceError) return res.status(e.status).json({ error: e.message });
      console.error('[screening retrieval]', e);
      res.status(500).json({ error: 'Internal error' });
    }
  });

  // priority ranking and duplicate review
  router.post('/reviews/:id/rank', wrap((req) => svc.computeRanking(req.params.id)));
  router.get('/reviews/:id/duplicate-candidates', wrap((req) => svc.findDuplicateCandidates(req.params.id, { threshold: req.query.threshold ? Number(req.query.threshold) : undefined, limit: req.query.limit ? Number(req.query.limit) : undefined })));
  router.post('/reviews/:id/merge', wrap((req) => svc.mergeRecords(req.params.id, req.body?.into, req.body?.dup)));
  router.post('/reviews/:id/dismiss-duplicate', wrap((req) => svc.dismissDuplicate(req.params.id, req.body?.a, req.body?.b)));

  // data charting
  router.get('/reviews/:id/chart-fields', wrap((req) => svc.listChartFields(req.params.id)));
  router.post('/reviews/:id/chart-fields', wrap((req) => svc.addChartField(req.params.id, req.body || {})));
  router.patch('/reviews/:id/chart-fields/:fid', wrap((req) => svc.updateChartField(req.params.id, req.params.fid, req.body || {})));
  router.delete('/reviews/:id/chart-fields/:fid', wrap((req) => svc.removeChartField(req.params.id, req.params.fid)));
  router.get('/reviews/:id/chart', wrap((req) => svc.getChart(req.params.id, { offset: req.query.offset, limit: req.query.limit })));
  router.put('/records/:rid/chart/:fid', wrap((req) => svc.setChartValue(req.params.rid, req.params.fid, req.body?.value)));

  // reporting
  router.get('/reviews/:id/prisma', wrap((req) => svc.prismaFlow(req.params.id)));
  router.get('/reviews/:id/prisma.svg', (req, res) => {
    try {
      res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
      if (req.query.download === '1') res.setHeader('Content-Disposition', `attachment; filename="prisma-scr-review-${req.params.id}.svg"`);
      res.send(svc.prismaDiagramSvg(req.params.id));
    } catch (e) {
      if (e instanceof ServiceError) return res.status(e.status).json({ error: e.message });
      console.error('[screening prisma svg]', e);
      res.status(500).json({ error: 'Internal error' });
    }
  });
  router.get('/reviews/:id/checklist',wrap((req) => svc.getChecklist(req.params.id)));
  router.put('/reviews/:id/checklist/:item', wrap((req) => svc.setChecklistItem(req.params.id, req.params.item, req.body || {})));
  router.get('/reviews/:id/methods', wrap((req) => svc.methodsText(req.params.id)));

  // CSV of the chart: one row per included record, one column per field
  router.get('/reviews/:id/chart.csv', (req, res) => {
    try {
      const rows = [];
      let fields = [];
      let basis = '';
      for (let offset = 0; ; offset += 200) {
        const page = svc.getChart(req.params.id, { offset, limit: 200 });
        fields = page.fields;
        basis = page.basis;
        rows.push(...page.rows);
        if (offset + 200 >= page.total) break;
      }
      const head = ['id', 'title', 'authors', 'year', 'venue', 'doi', ...fields.map((f) => f.name), 'unconfirmed_ai_drafts'];
      const lines = [head.map(csvCell).join(',')];
      for (const r of rows) {
        const drafts = fields.filter((f) => r.values[f.id]?.source === 'ai-draft').map((f) => f.name);
        lines.push([r.id, r.title, r.authors, r.year ?? '', r.venue, r.doi || '', ...fields.map((f) => r.values[f.id]?.value ?? ''), drafts.join('; ')].map(csvCell).join(','));
      }
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="review-${req.params.id}-chart.csv"`);
      res.setHeader('X-Chart-Basis', basis);
      res.send(`﻿${lines.join('\r\n')}\r\n`);
    } catch (e) {
      if (e instanceof ServiceError) return res.status(e.status).json({ error: e.message });
      console.error('[screening chart export]', e);
      res.status(500).json({ error: 'Internal error' });
    }
  });

  // CSV export of the reviewed records (view=keep|drop|maybe|undecided|all|duplicates)
  router.get('/reviews/:id/export.csv', (req, res) => {
    try {
      const review = svc.getReview(req.params.id);
      const rows = [];
      for (let offset = 0; ; offset += 200) {
        const page = svc.listRecords(review.id, { list: req.query.list, view: req.query.view || 'all', offset, limit: 200 });
        rows.push(...page.records);
        if (offset + 200 >= page.total) break;
      }
      const head = ['id', 'decision', 'reason', 'tags', 'notes', 'title', 'authors', 'year', 'venue', 'doi', 'url', 'source', 'also_in', 'claude_decision', 'claude_reason', 'claude_tags', 'claude_notes', 'claude_rationale'];
      const lines = [head.join(',')];
      for (const r of rows) {
        lines.push([r.id, r.decision || '', r.decisionReason, r.tags.map((t) => t.name).join('; '), r.notes, r.title, r.authors, r.year ?? '', r.venue, r.doi || '', r.url, r.source || '', r.alsoIn.join('; '), r.suggestion?.decision || '', r.suggestion?.reason || '', r.aiTags.map((t) => t.name).join('; '), r.aiNotes, r.suggestion?.rationale || ''].map(csvCell).join(','));
      }
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="review-${review.id}-${req.query.list === 'ai' ? 'claude-' : ''}${req.query.view || 'all'}.csv"`);
      res.send(`﻿${lines.join('\r\n')}\r\n`);
    } catch (e) {
      if (e instanceof ServiceError) return res.status(e.status).json({ error: e.message });
      console.error('[screening export]', e);
      res.status(500).json({ error: 'Internal error' });
    }
  });

  return router;
}
