/**
 * MCP tools for the paper writing planner (group `writing`, opt-in: /mcp?groups=writing).
 *
 * Claude can build and edit a complete plan: sections, paragraph plans, sentence plans, arguments, citations.
 * It never invents references: a citation either points at something that exists in Chlio (reading list, screened
 * record), carries a Zotero key or DOI the user's own sources gave, or is marked as a gap ("needed").
 */
import { ServiceError } from '../screening/service.js';
import { ROLES, CITE_KINDS } from '../writing/service.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;');

export function registerWritingTools({ tool, z, text, UserError, svc }) {
  const run = (fn) => async (args) => {
    try {
      return await fn(args);
    } catch (e) {
      if (e instanceof ServiceError) throw new UserError(e.message);
      throw e;
    }
  };
  const G = 'writing';
  const DOC = z.number().int().describe('Writing space id from writing_docs');

  const citation = z.object({
    kind: z.enum(CITE_KINDS).optional().describe('reading = reading-list paper id; record = screened review record id; zotero = item key; doi; other'),
    ref: z.string().max(300).optional().describe('The id, key or DOI'),
    label: z.string().max(300).optional().describe('Short human label, or for a gap what source is missing'),
    supports: z.string().max(500).optional().describe('Which claim this source backs'),
    needed: z.boolean().optional().describe('true = a gap: no source chosen yet'),
  });
  const sentence = z.object({
    point: z.string().max(1500).optional().describe('What this sentence must say or do'),
    text: z.string().max(6000).optional().describe('Draft wording, if any'),
    role: z.enum(ROLES).optional(),
    citations: z.array(citation).max(10).optional(),
  });
  const paragraph = z.object({
    point: z.string().max(1500).optional().describe('The one thing this paragraph must establish'),
    role: z.enum(ROLES).optional(),
    evidence: z.string().max(1500).optional().describe('What evidence or analysis it needs'),
    text: z.string().max(6000).optional().describe('Draft prose, if any'),
    citations: z.array(citation).max(10).optional(),
    sentences: z.array(sentence).max(30).optional().describe('Sentence-by-sentence plan'),
  });
  const section = z.lazy(() => z.object({
    title: z.string().min(1).max(200),
    purpose: z.string().max(1000).optional().describe('What this section must achieve for the paper\'s argument'),
    guidance: z.string().max(2000).optional(),
    wordTarget: z.number().int().min(1).max(100000).optional(),
    notes: z.string().max(4000).optional(),
    citations: z.array(citation).max(20).optional(),
    paragraphs: z.array(paragraph).max(40).optional(),
    children: z.array(section).max(30).optional(),
  }));

  const fmtCites = (cs) => (cs.length ? ` [${cs.map((c) => `#${c.id} ${c.status === 'needed' ? `NEEDED: ${esc(c.label)}` : c.resolved ? `${esc(c.resolved.title.slice(0, 60))} (${c.kind} ${esc(c.ref)})` : `${c.kind} ${esc(c.ref || c.label)}${c.missing ? ' MISSING' : ''}`}`).join('; ')}]` : '');

  tool(G, 'writing_templates', {
    title: 'List paper templates',
    description: 'List the structures a writing space can start from: built-in (research article, scoping review, journal templates) and Word templates the user imported in Chlio.',
  }, run(async () => text(svc.listTemplates().map((t) => `- ${t.id}: ${t.name} (${t.source})`).join('\n'))));

  tool(G, 'writing_docs', {
    title: 'List writing spaces',
    description: 'List the papers being planned, with section, paragraph and sentence counts and open citation gaps.',
  }, run(async () => {
    const docs = svc.listDocs();
    if (!docs.length) return text('No writing spaces yet. Create one with writing_create.');
    return text(docs.map((d) => `- [${d.id}] ${esc(d.title)} · ${d.counts.sections} sections, ${d.counts.paragraphs} paragraphs, ${d.counts.sentences} sentences, ${d.counts.neededCitations} citation gaps${d.reviewId ? ` · review ${d.reviewId}` : ''}`).join('\n'));
  }));

  tool(G, 'writing_create', {
    title: 'Create a writing space', write: true,
    description: 'Create a writing space for a paper, optionally from a template (see writing_templates). Then fill the plan with writing_plan. Link a literature review so its screened records can be cited.',
    input: {
      title: z.string().min(1).max(300),
      template: z.string().max(40).optional().describe('Template id, e.g. scoping-review'),
      paper_type: z.string().max(80).optional(), venue: z.string().max(200).optional(), audience: z.string().max(500).optional(),
      thesis: z.string().max(2000).optional().describe('The central argument in one or two sentences'),
      word_target: z.number().int().min(1).optional(),
      review_id: z.number().int().optional().describe('Literature review this paper reports'),
      project: z.string().max(100).optional().describe('Project id'),
    },
  }, run(async (a) => {
    const d = svc.createDoc({ title: a.title, template: a.template, paperType: a.paper_type, venue: a.venue, audience: a.audience, thesis: a.thesis, wordTarget: a.word_target, reviewId: a.review_id, projectId: a.project });
    return text(`Created writing space [${d.id}] "${d.title}" with ${d.counts.sections} section(s). Next: writing_get, then writing_plan.`);
  }));

  tool(G, 'writing_get', {
    title: 'Read a paper plan',
    description: 'Read a writing space. Without section_id: the outline (ids, status, paragraph counts). With section_id: that section in full, with every paragraph, sentence and citation. Read the outline first, then sections you will change.',
    input: { doc_id: DOC, section_id: z.number().int().optional() },
  }, run(async ({ doc_id, section_id }) => {
    const d = svc.getDoc(doc_id);
    const head = `[${d.id}] ${esc(d.title)}\nPaper type: ${d.paperType || '-'} · venue: ${esc(d.venue) || '-'} · style: ${esc(d.citationStyle) || '-'}\nAudience: ${esc(d.audience) || '(not set)'}\nCentral argument: ${esc(d.thesis) || '(not set)'}${d.reviewId ? `\nLinked literature review: ${d.reviewId}` : ''}`;
    if (section_id == null) {
      const lines = [];
      const walk = (ss, depth) => ss.forEach((s) => {
        lines.push(`${'  '.repeat(depth)}- [${s.id}] ${esc(s.title)} · ${s.status} · ${s.paragraphs.length} paragraph(s)${s.wordTarget ? ` · ~${s.wordTarget} words` : ''}${s.purpose ? ` · purpose: ${esc(s.purpose.slice(0, 80))}` : ''}`);
        walk(s.children, depth + 1);
      });
      walk(d.sections, 0);
      return text(`${head}\n\nOutline:\n${lines.join('\n') || '(no sections yet)'}`);
    }
    const find = (ss) => { for (const s of ss) { if (s.id === section_id) return s; const f = find(s.children); if (f) return f; } return null; };
    const s = find(d.sections);
    if (!s) throw new UserError(`No section ${section_id} in writing space ${doc_id}.`);
    const out = [`${head}\n\nSection [${s.id}] ${esc(s.title)} · ${s.status}${s.wordTarget ? ` · ~${s.wordTarget} words` : ''}`, `Purpose: ${esc(s.purpose) || '(not set)'}`];
    if (s.guidance) out.push(`Template guidance: ${esc(s.guidance)}`);
    if (s.notes) out.push(`Notes: ${esc(s.notes)}`);
    if (s.citations.length) out.push(`Section sources:${fmtCites(s.citations)}`);
    for (const p of s.paragraphs) {
      out.push(`\nParagraph [${p.id}] #${p.position}${p.role ? ` (${p.role})` : ''} · ${p.status}: ${esc(p.point || p.text)}${fmtCites(p.citations)}`);
      if (p.evidence) out.push(`  Evidence needed: ${esc(p.evidence)}`);
      if (p.text && p.point) out.push(`  Draft: ${esc(p.text)}`);
      for (const x of p.sentences) out.push(`  - [${x.id}]${x.role ? ` (${x.role})` : ''} ${esc(x.point || x.text)}${fmtCites(x.citations)}`);
    }
    if (s.children.length) out.push(`\nSubsections: ${s.children.map((c) => `[${c.id}] ${esc(c.title)}`).join(', ')}`);
    return text(out.join('\n'));
  }));

  tool(G, 'writing_plan', {
    title: 'Add a nested plan', write: true, destructive: true,
    description: 'Add sections with their paragraph and sentence plans and citations in one call (at most 400 nodes; send big papers one section at a time). parent_section_id places it under that section, otherwise at the top level. mode=append (default) keeps what is there; mode=replace first DELETES what is under that place. Every paragraph needs a point, a role, and a citation or a needed-gap where a source is required. Do not invent references.',
    input: {
      doc_id: DOC,
      sections: z.array(section).min(1).max(30),
      parent_section_id: z.number().int().optional(),
      mode: z.enum(['append', 'replace']).optional(),
      thesis: z.string().max(2000).optional().describe('Also set the paper\'s central argument'),
      audience: z.string().max(500).optional(),
    },
  }, run(async ({ doc_id, sections, parent_section_id, mode, thesis, audience }) => {
    const r = svc.applyPlan(doc_id, { sections, parentSectionId: parent_section_id ?? null, mode, thesis, audience });
    return text(`Added ${r.sections} section(s), ${r.paragraphs} paragraph plan(s), ${r.sentences} sentence plan(s). Run writing_check to see what is still thin.`);
  }));

  tool(G, 'writing_edit', {
    title: 'Edit a paper plan', write: true, destructive: true,
    description: 'Apply up to 100 edits in one all-or-nothing call. ops, each with "op": doc {title,thesis,audience,venue,paperType,citationStyle,wordTarget}; section {id,title,purpose,guidance,wordTarget,status,notes}; add_section {parentId,title,...}; move_section {id,parentId,position}; delete_section {id}; add_paragraphs {sectionId,paragraphs}; add_sentences {paragraphId,sentences}; unit {id,role,point,text,evidence,status}; move_unit {id,position}; delete_unit {id}; cite {unitId or sectionId,citations}; uncite {id}; resolve_citation {id,kind,ref,label} to fill a gap. Only delete when asked.',
    input: { doc_id: DOC, ops: z.array(z.object({ op: z.enum(['doc', 'section', 'add_section', 'move_section', 'delete_section', 'add_paragraphs', 'add_sentences', 'unit', 'move_unit', 'delete_unit', 'cite', 'uncite', 'resolve_citation']) }).passthrough()).min(1).max(100) },
  }, run(async ({ doc_id, ops }) => text(`Applied ${svc.applyEdits(doc_id, ops).applied} edit(s).`)));

  tool(G, 'writing_check', {
    title: 'Check what is missing in a plan',
    description: 'List what is still thin: missing central argument, empty sections, paragraphs without a point, role or citation, open citation gaps, dangling references. Use it to decide what to plan next.',
    input: { doc_id: DOC },
  }, run(async ({ doc_id }) => {
    const r = svc.check(doc_id);
    const head = `${r.counts.sections} sections, ${r.counts.paragraphs} paragraphs, ${r.counts.sentences} sentences · ${r.neededCitations} citation gaps · ${r.ready ? 'READY: no high or medium issues' : `${r.issues.filter((i) => i.severity === 'high').length} high, ${r.issues.filter((i) => i.severity === 'medium').length} medium`}`;
    return text(`${head}\n${r.issues.slice(0, 60).map((i) => `- [${i.severity}] ${esc(i.where)}: ${esc(i.message)}`).join('\n')}${r.issues.length > 60 ? `\n… and ${r.issues.length - 60} more` : ''}`);
  }));

  tool(G, 'writing_export', {
    title: 'Export a paper plan as Markdown',
    description: 'Export as Markdown. mode=plan (default): arguments, roles, evidence and citations. mode=draft: only the prose written so far, in order.',
    input: { doc_id: DOC, mode: z.enum(['plan', 'draft']).optional() },
  }, run(async ({ doc_id, mode }) => text(svc.exportMarkdown(doc_id, mode || 'plan'))));
}
