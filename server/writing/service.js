/**
 * Paper writing planner: a paper is a tree of sections; each section holds paragraph plans; each paragraph holds
 * sentence plans; any of them can carry citations. The browser, the REST API and the MCP tools all use this service.
 *
 * Plans, not prose: a paragraph has a `point` (what it must establish), a `role`, the `evidence` it needs and,
 * optionally, draft `text`. Citations point at a reading-list paper, a screened record of a literature review,
 * a Zotero item key, a DOI, or are a marked gap ("citation needed").
 */
import { createStateStore } from '../stateStore.js';
import { ServiceError } from '../screening/service.js';
import { parseDocxTemplate } from './docxTemplate.js';
import { BUILTIN_TEMPLATES } from './templates.js';

export const ROLES = ['context', 'definition', 'claim', 'evidence', 'method', 'result', 'comparison', 'counterpoint', 'limitation', 'transition', 'summary'];
export const SECTION_STATUS = ['planned', 'drafting', 'done'];
export const CITE_KINDS = ['reading', 'record', 'zotero', 'doi', 'other'];
/** Roles whose point needs a source behind it. */
const NEEDS_SOURCE = new Set(['claim', 'evidence', 'result', 'comparison', 'counterpoint']);
const MAX_NODES_PER_CALL = 400;
const MAX_OPS = 100;

const clip = (v, n) => String(v ?? '').trim().slice(0, n);
const opt = (v, n) => (v === undefined ? undefined : clip(v, n));
const one = (v, list, what) => {
  if (!list.includes(v)) throw new ServiceError(`${what} must be one of: ${list.join(', ')}.`);
  return v;
};

export function createWritingService(db) {
  const tx = (fn) => db.transaction(fn);
  const readState = () => createStateStore(db).loadStatePayload() || {};

  // ------------------------------------------------------------------------------------------ lookups
  function requireDoc(id) {
    const d = db.prepare('SELECT * FROM writing_docs WHERE id = ?').get(Number(id));
    if (!d) throw new ServiceError(`No writing space with id ${id}. Call writing_docs to list them.`, 404);
    return d;
  }
  function requireSection(docId, id) {
    const s = db.prepare('SELECT * FROM writing_sections WHERE id = ? AND doc_id = ?').get(Number(id), Number(docId));
    if (!s) throw new ServiceError(`No section ${id} in writing space ${docId}.`, 404);
    return s;
  }
  function requireUnit(docId, id, level) {
    const u = db.prepare('SELECT * FROM writing_units WHERE id = ? AND doc_id = ?').get(Number(id), Number(docId));
    if (!u || (level && u.level !== level)) throw new ServiceError(`No ${level || 'paragraph or sentence'} ${id} in writing space ${docId}.`, 404);
    return u;
  }
  const touch = (docId) => db.prepare("UPDATE writing_docs SET updated_at = datetime('now') WHERE id = ?").run(docId);
  const nextPos = (table, where, args) => (db.prepare(`SELECT COALESCE(MAX(position), 0) + 1 AS p FROM ${table} WHERE ${where}`).get(...args).p);

  // ------------------------------------------------------------------------------------------ templates
  const parseTree = (json) => { try { return JSON.parse(json); } catch { return []; } };
  function listTemplates() {
    const own = db.prepare('SELECT id, name, source FROM writing_templates ORDER BY id DESC').all().map((t) => ({ id: `t${t.id}`, name: t.name, source: t.source || 'imported' }));
    return [...BUILTIN_TEMPLATES.map((t) => ({ id: t.id, name: t.name, source: 'built-in' })), ...own];
  }
  function templateById(id) {
    const b = BUILTIN_TEMPLATES.find((t) => t.id === id);
    if (b) return b;
    const m = /^t(\d+)$/.exec(String(id || ''));
    const row = m && db.prepare('SELECT * FROM writing_templates WHERE id = ?').get(Number(m[1]));
    if (!row) throw new ServiceError(`No template "${id}". Call writing_templates to list them.`, 404);
    return { id, name: row.name, tree: parseTree(row.tree_json), ...parseTree(row.meta_json || '{}') };
  }
  /** Imports a Word template (base64 of the .docx / .dotx bytes). */
  function importTemplate({ name, filename, base64 }) {
    if (typeof base64 !== 'string' || !base64) throw new ServiceError('Send the file as base64.');
    let parsed;
    try {
      parsed = parseDocxTemplate(Buffer.from(base64, 'base64'));
    } catch (e) {
      throw new ServiceError(`Could not read ${filename || 'the template'}: ${e.message}`);
    }
    const label = clip(name || filename || 'Imported template', 120).replace(/\.(docx|dotx)$/i, '');
    const id = db.prepare('INSERT INTO writing_templates (name, source, tree_json, meta_json) VALUES (?, ?, ?, ?)').run(label, clip(filename, 200), JSON.stringify(parsed.tree), '{}').lastInsertRowid;
    return { id: `t${id}`, name: label, sections: countTree(parsed.tree) };
  }
  const countTree = (tree) => tree.reduce((n, s) => n + 1 + countTree(s.children || []), 0);

  // ------------------------------------------------------------------------------------------ documents
  function createDoc({ title, template, paperType, venue, audience, thesis, wordTarget, citationStyle, projectId, reviewId }) {
    const t = clip(title, 300);
    if (!t) throw new ServiceError('A writing space needs a title.');
    if (reviewId && !db.prepare('SELECT 1 FROM reviews WHERE id = ?').get(Number(reviewId))) throw new ServiceError(`No review ${reviewId}.`, 404);
    const tpl = template ? templateById(template) : null;
    return tx(() => {
      const id = db
        .prepare(
          `INSERT INTO writing_docs (title, project_id, review_id, template_name, paper_type, venue, audience, thesis, word_target, citation_style)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(t, projectId || null, reviewId ? Number(reviewId) : null, tpl?.name || '', clip(paperType || tpl?.paperType, 80), clip(venue || tpl?.venue, 200), clip(audience, 500), clip(thesis, 2000), Number(wordTarget) > 0 ? Number(wordTarget) : null, clip(citationStyle || tpl?.citationStyle, 200)).lastInsertRowid;
      if (tpl) addTemplateSections(id, null, tpl.tree);
      return getDoc(id);
    })();
  }
  function addTemplateSections(docId, parentId, tree) {
    tree.forEach((s) => {
      const sid = db
        .prepare('INSERT INTO writing_sections (doc_id, parent_id, position, title, guidance, purpose, word_target) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(docId, parentId, nextPos('writing_sections', 'doc_id = ? AND parent_id IS ?', [docId, parentId]), clip(s.title, 200), clip(s.guidance, 2000), clip(s.purpose, 1000), Number(s.wordTarget) > 0 ? Number(s.wordTarget) : null).lastInsertRowid;
      addTemplateSections(docId, sid, s.children || []);
    });
  }
  function listDocs() {
    return db.prepare('SELECT id FROM writing_docs ORDER BY updated_at DESC, id DESC').all().map(({ id }) => docSummary(requireDoc(id)));
  }
  function docSummary(d) {
    const c = db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM writing_sections WHERE doc_id = @d) AS sections,
                (SELECT COUNT(*) FROM writing_units WHERE doc_id = @d AND level = 'paragraph') AS paragraphs,
                (SELECT COUNT(*) FROM writing_units WHERE doc_id = @d AND level = 'sentence') AS sentences,
                (SELECT COUNT(*) FROM writing_citations WHERE doc_id = @d AND status = 'needed') AS neededCitations`
      )
      .get({ d: d.id });
    return shapeDoc(d, c);
  }
  const shapeDoc = (d, counts) => ({
    id: d.id, title: d.title, projectId: d.project_id, reviewId: d.review_id, template: d.template_name, paperType: d.paper_type,
    venue: d.venue, audience: d.audience, thesis: d.thesis, wordTarget: d.word_target, citationStyle: d.citation_style,
    createdAt: d.created_at, updatedAt: d.updated_at, counts,
  });
  function deleteDoc(id) {
    const d = requireDoc(id);
    tx(() => {
      for (const t of ['writing_citations', 'writing_units', 'writing_sections']) db.prepare(`DELETE FROM ${t} WHERE doc_id = ?`).run(d.id);
      db.prepare('DELETE FROM writing_docs WHERE id = ?').run(d.id);
    })();
    return { deleted: d.id };
  }
  function updateDoc(d, f) {
    const set = { title: f.title !== undefined ? clip(f.title, 300) || d.title : d.title, paper_type: opt(f.paperType, 80) ?? d.paper_type, venue: opt(f.venue, 200) ?? d.venue, audience: opt(f.audience, 500) ?? d.audience, thesis: opt(f.thesis, 2000) ?? d.thesis, citation_style: opt(f.citationStyle, 200) ?? d.citation_style, word_target: f.wordTarget === undefined ? d.word_target : Number(f.wordTarget) > 0 ? Number(f.wordTarget) : null, project_id: f.projectId === undefined ? d.project_id : f.projectId || null, review_id: f.reviewId === undefined ? d.review_id : f.reviewId ? Number(f.reviewId) : null };
    db.prepare("UPDATE writing_docs SET title=@title, paper_type=@paper_type, venue=@venue, audience=@audience, thesis=@thesis, citation_style=@citation_style, word_target=@word_target, project_id=@project_id, review_id=@review_id, updated_at=datetime('now') WHERE id=@id").run({ ...set, id: d.id });
  }

  // ------------------------------------------------------------------------------------------ citations
  /** Title and authors of what a citation points at, so the plan shows a real reference instead of an id. */
  function resolveCitation(c, state) {
    const base = { id: c.id, kind: c.kind, ref: c.ref, label: c.label, supports: c.supports, status: c.status, unitId: c.unit_id, sectionId: c.section_id };
    if (c.kind === 'reading') {
      const item = (state.readingList || []).find((r) => r.id === c.ref);
      return { ...base, resolved: item ? { title: item.title, authors: item.authors, year: item.year ?? null, doi: item.doi ?? null } : null, missing: !item };
    }
    if (c.kind === 'record') {
      const r = db.prepare('SELECT title, authors, year, doi FROM review_records WHERE id = ?').get(Number(c.ref));
      return { ...base, resolved: r || null, missing: !r };
    }
    return base;
  }
  function validCitation(cit, state) {
    const kind = cit.kind || 'other';
    one(kind, CITE_KINDS, 'Citation kind');
    const status = cit.needed || cit.status === 'needed' ? 'needed' : 'cited';
    const ref = clip(cit.ref, 300);
    const label = clip(cit.label, 300);
    if (status === 'cited' && !ref && !label) throw new ServiceError('A citation needs a ref (or a label describing it). Mark it needed if the source is still to be found.');
    if (status === 'needed' && !label) throw new ServiceError('A "needed" citation needs a label saying what source is missing.');
    if (kind === 'reading' && status === 'cited' && !(state.readingList || []).some((r) => r.id === ref)) throw new ServiceError(`No reading-list paper with id "${ref}". Call papers_list to see ids.`, 404);
    if (kind === 'record' && status === 'cited' && !db.prepare('SELECT 1 FROM review_records WHERE id = ?').get(Number(ref))) throw new ServiceError(`No review record ${ref}.`, 404);
    return { kind, ref, label, supports: clip(cit.supports, 500), status };
  }
  function addCitations(docId, owner, cites) {
    if (!cites?.length) return 0;
    const state = readState();
    const ins = db.prepare('INSERT INTO writing_citations (doc_id, unit_id, section_id, kind, ref, label, supports, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (const raw of cites) {
      const c = validCitation(raw, state);
      ins.run(docId, owner.unitId ?? null, owner.sectionId ?? null, c.kind, c.ref, c.label, c.supports, c.status);
    }
    return cites.length;
  }

  // ------------------------------------------------------------------------------------------ reading the tree
  function getDoc(id) {
    const d = requireDoc(id);
    const state = readState();
    const sections = db.prepare('SELECT * FROM writing_sections WHERE doc_id = ? ORDER BY parent_id IS NOT NULL, parent_id, position, id').all(d.id);
    const units = db.prepare('SELECT * FROM writing_units WHERE doc_id = ? ORDER BY position, id').all(d.id);
    const cites = db.prepare('SELECT * FROM writing_citations WHERE doc_id = ? ORDER BY id').all(d.id).map((c) => resolveCitation(c, state));
    const citesOf = (key, v) => cites.filter((c) => c[key] === v);
    const shapeUnit = (u) => ({ id: u.id, sectionId: u.section_id, parentId: u.parent_id, level: u.level, position: u.position, role: u.role, point: u.point, text: u.text, evidence: u.evidence, status: u.status, citations: citesOf('unitId', u.id) });
    const kids = new Map();
    for (const u of units) {
      if (u.level === 'sentence') {
        if (!kids.has(u.parent_id)) kids.set(u.parent_id, []);
        kids.get(u.parent_id).push(shapeUnit(u));
      }
    }
    const paras = new Map();
    for (const u of units) {
      if (u.level !== 'paragraph') continue;
      if (!paras.has(u.section_id)) paras.set(u.section_id, []);
      paras.get(u.section_id).push({ ...shapeUnit(u), sentences: kids.get(u.id) || [] });
    }
    const byParent = new Map();
    for (const s of sections) {
      const key = s.parent_id ?? 0;
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key).push(s);
    }
    const build = (s) => ({
      id: s.id, parentId: s.parent_id, position: s.position, title: s.title, purpose: s.purpose, guidance: s.guidance, wordTarget: s.word_target, status: s.status, notes: s.notes,
      citations: citesOf('sectionId', s.id), paragraphs: paras.get(s.id) || [], children: (byParent.get(s.id) || []).map(build),
    });
    return { ...docSummary(d), sections: (byParent.get(0) || []).map(build) };
  }

  // ------------------------------------------------------------------------------------------ writing the tree
  function insertUnit(d, sectionId, parentId, level, u) {
    const role = u.role === undefined || u.role === '' ? null : one(u.role, ROLES, 'role');
    const point = clip(u.point, 1500);
    const text = clip(u.text, 6000);
    if (!point && !text) throw new ServiceError(`A ${level} needs a point (what it must establish) or draft text.`);
    const pos = nextPos('writing_units', 'section_id = ? AND level = ? AND parent_id IS ?', [sectionId, level, parentId]);
    const id = db
      .prepare('INSERT INTO writing_units (doc_id, section_id, parent_id, level, position, role, point, text, evidence, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(d.id, sectionId, parentId, level, pos, role, point, text, clip(u.evidence, 1500), one(u.status || 'planned', SECTION_STATUS, 'status')).lastInsertRowid;
    addCitations(d.id, { unitId: id }, u.citations);
    return id;
  }

  /** Counts every node in a nested plan so one call cannot flood the database. */
  function planSize(sections) {
    let n = 0;
    for (const s of sections) {
      n += 1 + (s.citations?.length || 0) + planSize(s.children || []);
      for (const p of s.paragraphs || []) n += 1 + (p.citations?.length || 0) + (p.sentences || []).reduce((m, x) => m + 1 + (x.citations?.length || 0), 0);
    }
    return n;
  }
  function insertSections(d, parentId, sections, counter) {
    for (const s of sections) {
      const title = clip(s.title, 200);
      if (!title) throw new ServiceError('Every section needs a title.');
      const sid = db
        .prepare('INSERT INTO writing_sections (doc_id, parent_id, position, title, purpose, guidance, word_target, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(d.id, parentId, nextPos('writing_sections', 'doc_id = ? AND parent_id IS ?', [d.id, parentId]), title, clip(s.purpose, 1000), clip(s.guidance, 2000), Number(s.wordTarget) > 0 ? Number(s.wordTarget) : null, clip(s.notes, 4000)).lastInsertRowid;
      counter.sections++;
      addCitations(d.id, { sectionId: sid }, s.citations);
      for (const p of s.paragraphs || []) {
        const pid = insertUnit(d, sid, null, 'paragraph', p);
        counter.paragraphs++;
        for (const x of p.sentences || []) { insertUnit(d, sid, pid, 'sentence', x); counter.sentences++; }
      }
      insertSections(d, sid, s.children || [], counter);
    }
  }
  /**
   * Adds a nested plan under a section (or at the top level). mode 'replace' first deletes what is under that
   * place. All or nothing.
   */
  function applyPlan(docId, { parentSectionId = null, sections, mode = 'append', thesis, audience }) {
    const d = requireDoc(docId);
    if (!Array.isArray(sections) || !sections.length) throw new ServiceError('The plan has no sections.');
    if (planSize(sections) > MAX_NODES_PER_CALL) throw new ServiceError(`At most ${MAX_NODES_PER_CALL} nodes (sections, paragraphs, sentences, citations) per call. Send the plan in parts, one section at a time.`);
    if (!['append', 'replace'].includes(mode)) throw new ServiceError('mode must be append or replace.');
    return tx(() => {
      if (parentSectionId !== null) requireSection(d.id, parentSectionId);
      if (mode === 'replace') {
        const doomed = db.prepare('SELECT id FROM writing_sections WHERE doc_id = ? AND parent_id IS ?').all(d.id, parentSectionId);
        for (const s of doomed) removeSection(d.id, s.id);
        if (parentSectionId !== null) removeParagraphs(d.id, parentSectionId);
      }
      if (thesis !== undefined || audience !== undefined) updateDoc(d, { thesis, audience });
      const counter = { sections: 0, paragraphs: 0, sentences: 0 };
      insertSections(d, parentSectionId, sections, counter);
      touch(d.id);
      return counter;
    })();
  }
  function removeParagraphs(docId, sectionId) {
    const ids = db.prepare('SELECT id FROM writing_units WHERE section_id = ?').all(sectionId).map((u) => u.id);
    for (const id of ids) db.prepare('DELETE FROM writing_citations WHERE unit_id = ?').run(id);
    db.prepare('DELETE FROM writing_units WHERE section_id = ?').run(sectionId);
  }
  function removeSection(docId, sectionId) {
    for (const c of db.prepare('SELECT id FROM writing_sections WHERE parent_id = ?').all(sectionId)) removeSection(docId, c.id);
    removeParagraphs(docId, sectionId);
    db.prepare('DELETE FROM writing_citations WHERE section_id = ?').run(sectionId);
    db.prepare('DELETE FROM writing_sections WHERE id = ?').run(sectionId);
  }
  const renumber = (table, where, args) => {
    db.prepare(`SELECT id FROM ${table} WHERE ${where} ORDER BY position, id`).all(...args).forEach((r, i) => db.prepare(`UPDATE ${table} SET position = ? WHERE id = ?`).run(i + 1, r.id));
  };
  function moveTo(table, where, args, id, position) {
    const ids = db.prepare(`SELECT id FROM ${table} WHERE ${where} AND id <> ? ORDER BY position, id`).all(...args, id).map((r) => r.id);
    ids.splice(Math.max(0, Math.min(ids.length, Number(position) - 1)), 0, id);
    ids.forEach((x, i) => db.prepare(`UPDATE ${table} SET position = ? WHERE id = ?`).run(i + 1, x));
  }

  /** One edit. Used by the browser and by writing_edit; every id is checked against the writing space. */
  function applyOp(d, o) {
    switch (o.op) {
      case 'doc': updateDoc(d, o); return;
      case 'section': {
        const s = requireSection(d.id, o.id);
        db.prepare('UPDATE writing_sections SET title=?, purpose=?, guidance=?, word_target=?, status=?, notes=? WHERE id=?').run(
          o.title !== undefined ? clip(o.title, 200) || s.title : s.title, opt(o.purpose, 1000) ?? s.purpose, opt(o.guidance, 2000) ?? s.guidance,
          o.wordTarget === undefined ? s.word_target : Number(o.wordTarget) > 0 ? Number(o.wordTarget) : null,
          o.status === undefined ? s.status : one(o.status, SECTION_STATUS, 'status'), opt(o.notes, 4000) ?? s.notes, s.id);
        return;
      }
      case 'add_section': {
        const parent = o.parentId == null ? null : requireSection(d.id, o.parentId).id;
        insertSections(d, parent, [o], { sections: 0, paragraphs: 0, sentences: 0 });
        return;
      }
      case 'move_section': {
        const s = requireSection(d.id, o.id);
        const parent = o.parentId === undefined ? s.parent_id : o.parentId === null ? null : requireSection(d.id, o.parentId).id;
        for (let p = parent; p != null; p = db.prepare('SELECT parent_id FROM writing_sections WHERE id = ?').get(p)?.parent_id) if (p === s.id) throw new ServiceError('A section cannot move into itself.');
        db.prepare('UPDATE writing_sections SET parent_id = ? WHERE id = ?').run(parent, s.id);
        renumber('writing_sections', 'doc_id = ? AND parent_id IS ?', [d.id, s.parent_id]);
        moveTo('writing_sections', 'doc_id = ? AND parent_id IS ?', [d.id, parent], s.id, o.position ?? 9999);
        return;
      }
      case 'delete_section': removeSection(d.id, requireSection(d.id, o.id).id); return;
      case 'add_paragraphs': {
        const s = requireSection(d.id, o.sectionId);
        for (const p of o.paragraphs || []) {
          const pid = insertUnit(d, s.id, null, 'paragraph', p);
          for (const x of p.sentences || []) insertUnit(d, s.id, pid, 'sentence', x);
        }
        return;
      }
      case 'add_sentences': {
        const p = requireUnit(d.id, o.paragraphId, 'paragraph');
        for (const x of o.sentences || []) insertUnit(d, p.section_id, p.id, 'sentence', x);
        return;
      }
      case 'unit': {
        const u = requireUnit(d.id, o.id);
        db.prepare('UPDATE writing_units SET role=?, point=?, text=?, evidence=?, status=? WHERE id=?').run(
          o.role === undefined ? u.role : o.role === '' || o.role === null ? null : one(o.role, ROLES, 'role'), opt(o.point, 1500) ?? u.point, opt(o.text, 6000) ?? u.text, opt(o.evidence, 1500) ?? u.evidence,
          o.status === undefined ? u.status : one(o.status, SECTION_STATUS, 'status'), u.id);
        return;
      }
      case 'move_unit': {
        const u = requireUnit(d.id, o.id);
        moveTo('writing_units', 'section_id = ? AND level = ? AND parent_id IS ?', [u.section_id, u.level, u.parent_id], u.id, o.position);
        return;
      }
      case 'delete_unit': {
        const u = requireUnit(d.id, o.id);
        for (const x of [u, ...db.prepare('SELECT * FROM writing_units WHERE parent_id = ?').all(u.id)]) {
          db.prepare('DELETE FROM writing_citations WHERE unit_id = ?').run(x.id);
          db.prepare('DELETE FROM writing_units WHERE id = ?').run(x.id);
        }
        return;
      }
      case 'cite': {
        if ((o.unitId == null) === (o.sectionId == null)) throw new ServiceError('cite needs exactly one of unitId or sectionId.');
        if (o.unitId != null) requireUnit(d.id, o.unitId);
        else requireSection(d.id, o.sectionId);
        addCitations(d.id, { unitId: o.unitId ?? null, sectionId: o.sectionId ?? null }, o.citations);
        return;
      }
      case 'uncite': {
        const res = db.prepare('DELETE FROM writing_citations WHERE id = ? AND doc_id = ?').run(Number(o.id), d.id);
        if (!res.changes) throw new ServiceError(`No citation ${o.id} in writing space ${d.id}.`, 404);
        return;
      }
      case 'resolve_citation': {
        // a gap that has been filled: give it a real source
        const c = db.prepare('SELECT * FROM writing_citations WHERE id = ? AND doc_id = ?').get(Number(o.id), d.id);
        if (!c) throw new ServiceError(`No citation ${o.id} in writing space ${d.id}.`, 404);
        const v = validCitation({ kind: o.kind, ref: o.ref, label: o.label || c.label, supports: o.supports ?? c.supports }, readState());
        db.prepare("UPDATE writing_citations SET kind=?, ref=?, label=?, supports=?, status='cited' WHERE id=?").run(v.kind, v.ref, v.label, v.supports, c.id);
        return;
      }
      default: throw new ServiceError(`Unknown op "${o.op}".`);
    }
  }
  function applyEdits(docId, ops) {
    const d = requireDoc(docId);
    if (!Array.isArray(ops) || !ops.length) throw new ServiceError('No edits given.');
    if (ops.length > MAX_OPS) throw new ServiceError(`At most ${MAX_OPS} edits per call.`);
    tx(() => {
      for (const [i, o] of ops.entries()) {
        try { applyOp(requireDoc(d.id), o); } catch (e) { if (e instanceof ServiceError) e.message = `Edit ${i + 1} (${o.op}): ${e.message} Nothing was changed.`; throw e; }
      }
      touch(d.id);
    })();
    return { applied: ops.length };
  }

  // ------------------------------------------------------------------------------------------ checks and export
  /** Where the plan is still thin: what Claude (or the researcher) should work on next. */
  function check(docId) {
    const doc = getDoc(docId);
    const issues = [];
    const flag = (severity, where, message) => issues.push({ severity, where, message });
    if (!doc.thesis) flag('high', 'paper', 'No central argument (thesis) is written. Everything else hangs off it.');
    if (!doc.audience) flag('low', 'paper', 'No audience or venue reader described.');
    const walk = (sections, trail) => {
      for (const s of sections) {
        const here = [...trail, s.title].join(' > ');
        const leaf = !s.children.length;
        if (leaf && !s.paragraphs.length) flag('high', here, 'No paragraph plan yet.');
        if (!s.purpose && (leaf || s.paragraphs.length)) flag('medium', here, 'No purpose: what this section must achieve for the argument.');
        for (const p of s.paragraphs) {
          const tag = `${here} > paragraph ${p.position}`;
          if (!p.point) flag('medium', tag, 'Paragraph has draft text but no stated point.');
          if (!p.role) flag('low', tag, 'No role (context, claim, evidence, ...).');
          const cited = p.citations.length + p.sentences.reduce((n, x) => n + x.citations.length, 0);
          if (NEEDS_SOURCE.has(p.role) && !cited) flag('medium', tag, `A ${p.role} paragraph with no citation or marked gap.`);
          if (!p.sentences.length && p.point) flag('info', tag, 'No sentence-level plan.');
          for (const c of [...p.citations, ...p.sentences.flatMap((x) => x.citations)]) if (c.missing) flag('high', tag, `Citation ${c.id} points at ${c.kind} "${c.ref}", which no longer exists.`);
        }
        for (const c of s.citations) if (c.missing) flag('high', here, `Citation ${c.id} points at ${c.kind} "${c.ref}", which no longer exists.`);
        walk(s.children, [...trail, s.title]);
      }
    };
    walk(doc.sections, []);
    const needed = db.prepare("SELECT COUNT(*) AS n FROM writing_citations WHERE doc_id = ? AND status = 'needed'").get(doc.id).n;
    const sev = { high: 0, medium: 1, low: 2, info: 3 };
    issues.sort((a, b) => sev[a.severity] - sev[b.severity]);
    return { counts: doc.counts, neededCitations: needed, issues, ready: !issues.some((i) => i.severity === 'high' || i.severity === 'medium') && !needed };
  }

  const citeText = (c) => (c.resolved ? `${c.resolved.authors?.split(/[,;]/)[0] || 'Unknown'}${c.resolved.year ? ` ${c.resolved.year}` : ''}` : c.status === 'needed' ? `NEEDED: ${c.label}` : c.label || c.ref);
  /** mode 'plan': the full plan with arguments and citations. mode 'draft': the prose written so far, in order. */
  function exportMarkdown(docId, mode = 'plan') {
    const doc = getDoc(docId);
    const out = [`# ${doc.title}`, ''];
    if (mode === 'plan') {
      if (doc.thesis) out.push(`**Central argument:** ${doc.thesis}`, '');
      if (doc.audience) out.push(`**Audience:** ${doc.audience}`, '');
      if (doc.venue || doc.paperType) out.push(`**Target:** ${[doc.paperType, doc.venue].filter(Boolean).join(', ')}`, '');
    }
    const cites = (list) => (list.length ? ` [${list.map(citeText).join('; ')}]` : '');
    const walk = (sections, depth) => {
      for (const s of sections) {
        out.push(`${'#'.repeat(Math.min(6, depth + 1))} ${s.title}`, '');
        if (mode === 'plan') {
          if (s.purpose) out.push(`*Purpose: ${s.purpose}*`, '');
          if (s.wordTarget) out.push(`*Target: about ${s.wordTarget} words*`, '');
          if (s.citations.length) out.push(`Section sources:${cites(s.citations)}`, '');
        }
        s.paragraphs.forEach((p, i) => {
          if (mode === 'draft') {
            const prose = p.text || p.sentences.map((x) => x.text).filter(Boolean).join(' ');
            if (prose) out.push(prose, '');
            return;
          }
          out.push(`${i + 1}. ${p.role ? `**${p.role}**: ` : ''}${p.point || p.text}${cites(p.citations)}`);
          if (p.evidence) out.push(`   - Evidence needed: ${p.evidence}`);
          for (const x of p.sentences) out.push(`   - ${x.role ? `(${x.role}) ` : ''}${x.point || x.text}${cites(x.citations)}`);
          out.push('');
        });
        walk(s.children, depth + 1);
      }
    };
    walk(doc.sections, 1);
    return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
  }

  return { listTemplates, importTemplate, createDoc, listDocs, getDoc, deleteDoc, applyPlan, applyEdits, check, exportMarkdown, ROLES };
}
