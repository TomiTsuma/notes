/** REST API for the writing planner, mounted at /api (behind the session/token middleware). */
import express from 'express';
import { ServiceError } from '../screening/service.js';

export function createWritingRouter(svc) {
  const router = express.Router();
  const big = express.json({ limit: '30mb' }); // a Word template arrives as base64
  const wrap = (fn) => (req, res) => {
    try {
      const out = fn(req, res);
      if (out !== undefined && out !== res) res.json(out); // handlers that answer themselves return the response object
    } catch (e) {
      if (e instanceof ServiceError) return res.status(e.status).json({ error: e.message });
      console.error('[writing]', e);
      res.status(500).json({ error: 'Internal error' });
    }
  };

  router.get('/writing/templates', wrap(() => svc.listTemplates()));
  router.post('/writing/templates', big, wrap((req, res) => res.status(201).json(svc.importTemplate(req.body || {}))));
  router.get('/writing/docs', wrap(() => svc.listDocs()));
  router.post('/writing/docs', big, wrap((req, res) => res.status(201).json(svc.createDoc(req.body || {}))));
  router.get('/writing/docs/:id', wrap((req) => svc.getDoc(req.params.id)));
  router.delete('/writing/docs/:id', wrap((req) => svc.deleteDoc(req.params.id)));
  router.post('/writing/docs/:id/plan', big, wrap((req) => svc.applyPlan(req.params.id, req.body || {})));
  // The browser may write a section's draft; the MCP tools call applyEdits without allowDraft and cannot.
  router.post('/writing/docs/:id/edit', big, wrap((req) => svc.applyEdits(req.params.id, req.body?.ops, { allowDraft: true })));
  router.post('/writing/docs/:id/template', express.json(), wrap((req) => svc.attachTemplate(req.params.id, req.body?.templateId || null)));
  router.get('/writing/docs/:id/export.docx', (req, res) => {
    try {
      const { buffer, filename } = svc.exportDocx(req.params.id);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(buffer);
    } catch (e) {
      if (e instanceof ServiceError) return res.status(e.status).json({ error: e.message });
      console.error('[writing docx]', e);
      res.status(500).json({ error: 'Could not build the Word file' });
    }
  });
  router.get('/writing/docs/:id/check', wrap((req) => svc.check(req.params.id)));
  router.get('/writing/docs/:id/export.md', (req, res) => {
    try {
      const doc = svc.getDoc(req.params.id);
      const mode = req.query.mode === 'draft' ? 'draft' : 'plan';
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="paper-${doc.id}-${mode}.md"`);
      res.send(svc.exportMarkdown(doc.id, mode));
    } catch (e) {
      if (e instanceof ServiceError) return res.status(e.status).json({ error: e.message });
      console.error('[writing export]', e);
      res.status(500).json({ error: 'Internal error' });
    }
  });
  return router;
}
