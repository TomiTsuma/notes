/**
 * MCP tools for the paper writing planner (group `writing`, opt-in: /mcp?groups=writing).
 *
 * Claude plans, the researcher writes. For every section Claude produces a detailed multi-line `plan` (what to cover, in
 * order, with the evidence, citations and transitions) and the figures/diagrams the section needs. The researcher reads
 * that plan next to the section's writing area in Chlio and writes the prose; Claude can read that draft to give feedback
 * but cannot change it. Paragraph and sentence breakdowns remain available when the researcher asks for that depth.
 * Claude never invents references: a citation either points at something that exists in Chlio (reading list, screened
 * record), carries a Zotero key or DOI the user's own sources gave, or is marked as a gap ("needed").
 */
import { ServiceError } from '../screening/service.js';
import { ROLES, CITE_KINDS, FIGURE_KINDS } from '../writing/service.js';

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
  const figure = z.object({
    kind: z.enum(FIGURE_KINDS).optional().describe('figure, diagram, table, chart, equation or other'),
    title: z.string().max(300).optional().describe('Caption-style title'),
    description: z.string().max(3000).optional().describe('What it must show: axes, boxes and arrows, columns, which data or result it comes from, and how to build it'),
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
    purpose: z.string().max(1000).optional().describe('One or two sentences: what this section must achieve for the paper\'s argument'),
    plan: z.string().max(20000).optional().describe('THE PLAN, multi-line markdown, typically 8-25 lines: an ordered outline of what to write. For each step say what to cover and why, which evidence, data or analysis to use, which sources to cite (name each as "Author Year, short title", NEVER by its paper-… id, which the researcher cannot read; attach the id only through the structured `citations`), and how it connects to the next step. Put figures in `figures`, not here. Do not write the final prose.'),
    figures: z.array(figure).max(12).optional().describe('Figures, diagrams, tables this section needs'),
    guidance: z.string().max(2000).optional(),
    wordTarget: z.number().int().min(1).max(100000).optional(),
    notes: z.string().max(4000).optional(),
    citations: z.array(citation).max(20).optional(),
    paragraphs: z.array(paragraph).max(40).optional().describe('Optional paragraph-by-paragraph breakdown; only when the researcher asks for that depth'),
    children: z.array(section).max(30).optional(),
  }));

  const fmtFigs = (fs) => fs.map((f) => `  - [${f.id}] ${f.kind}${f.status === 'made' ? ' (made)' : ''}: ${f.title ? `${esc(f.title)}. ` : ''}${esc(f.description)}`).join('\n');
  const fmtCites = (cs) => (cs.length ? ` [${cs.map((c) => `#${c.id} ${c.status === 'needed' ? `NEEDED: ${esc(c.label)}` : c.resolved ? `${esc(c.resolved.title.slice(0, 60))} (${c.kind} ${esc(c.ref)})` : `${c.kind} ${esc(c.ref || c.label)}${c.missing ? ' MISSING' : ''}`}`).join('; ')}]` : '');

  tool(G, 'writing_templates', {
    title: 'List paper templates',
    description: 'List the structures a writing space can start from: built-in (research article, scoping review, journal templates) and Word templates the user imported in Chlio.',
  }, run(async () => text(svc.listTemplates().map((t) => `- ${t.id}: ${t.name} (${t.source})`).join('\n'))));

  tool(G, 'writing_docs', {
    title: 'List writing spaces',
    description: 'List the papers being planned, with how many sections have a plan or a draft, word counts, figures and open citation gaps.',
  }, run(async () => {
    const docs = svc.listDocs();
    if (!docs.length) return text('No writing spaces yet. Create one with writing_create.');
    return text(docs.map((d) => `- [${d.id}] ${esc(d.title)} · ${d.counts.sections} sections (${d.counts.planned} planned, ${d.counts.drafted} drafted, ${d.counts.words} words written), ${d.counts.figures} figures (${d.counts.figuresMade} made), ${d.counts.neededCitations} citation gaps${d.reviewId ? ` · review ${d.reviewId}` : ''}`).join('\n'));
  }));

  tool(G, 'writing_create', {
    title: 'Create a writing space', write: true,
    description: 'Create a writing space for a paper, optionally from a template (see writing_templates). Then give every section a detailed plan with writing_plan. Link a literature review so its screened records can be cited.',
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
    description: 'Read a writing space. Without section_id: the outline (ids, status, whether each section has a plan, figures and how many words the researcher has written). With section_id: that section in full: plan, figures, citations, any paragraph breakdown, and the researcher\'s draft (include_draft=true to read all of it, for feedback only). Read the outline first, then the sections you will change.',
    input: { doc_id: DOC, section_id: z.number().int().optional(), include_draft: z.boolean().optional().describe('Include the full draft text of the section') },
  }, run(async ({ doc_id, section_id, include_draft }) => {
    const d = svc.getDoc(doc_id);
    const head = `[${d.id}] ${esc(d.title)}\nPaper type: ${d.paperType || '-'} · venue: ${esc(d.venue) || '-'} · style: ${esc(d.citationStyle) || '-'}\nAudience: ${esc(d.audience) || '(not set)'}\nCentral argument: ${esc(d.thesis) || '(not set)'}${d.reviewId ? `\nLinked literature review: ${d.reviewId}` : ''}`;
    if (section_id == null) {
      const lines = [];
      const walk = (ss, depth) => ss.forEach((s) => {
        lines.push(`${'  '.repeat(depth)}- [${s.id}] ${esc(s.title)} · ${s.status} · ${s.plan ? `plan ${s.plan.split(/\s+/).length}w` : 'NO PLAN'}${s.figures.length ? ` · ${s.figures.length} fig` : ''}${s.paragraphs.length ? ` · ${s.paragraphs.length}¶` : ''} · written ${s.draftWords}${s.wordTarget ? `/${s.wordTarget}` : ''}w${s.purpose ? ` · ${esc(s.purpose.slice(0, 70))}` : ''}`);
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
    out.push(`Plan:\n${s.plan ? esc(s.plan) : '(none yet: write it with writing_plan or writing_edit)'}`);
    if (s.figures.length) out.push(`Figures and diagrams:\n${fmtFigs(s.figures)}`);
    if (s.notes) out.push(`Notes: ${esc(s.notes)}`);
    out.push(`Researcher's draft: ${s.draftWords} word(s)${s.draftWords && !include_draft ? ' (pass include_draft=true to read it)' : ''}`);
    if (include_draft && s.draft) out.push(esc(s.draft));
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
    description: 'Add sections, each with a detailed multi-line `plan` (the ordered outline of what to write), its `figures`, and citations (at most 400 nodes; send big papers one section at a time). Plan what the researcher will write; never write their prose. Cite only what exists (kind=reading or record) or mark a gap with needed=true; do not invent references. parent_section_id places the plan under that section, otherwise at the top level. mode=append (default) keeps what is there; mode=replace first DELETES what is under that place and is refused if the researcher has written text there. To fill in sections that already exist (for example from a template), prefer writing_edit with op=section and plan.',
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
    return text(`Added ${r.sections} section(s)${r.figures ? `, ${r.figures} figure(s)` : ''}${r.paragraphs ? `, ${r.paragraphs} paragraph plan(s)` : ''}${r.sentences ? `, ${r.sentences} sentence plan(s)` : ''}. Run writing_check to see what is still thin.`);
  }));

  tool(G, 'writing_edit', {
    title: 'Edit a paper plan', write: true, destructive: true,
    description: 'Apply up to 100 edits in one all-or-nothing call. ops, each with "op": doc {title,thesis,audience,venue,paperType,citationStyle,wordTarget}; section {id,title,purpose,plan,guidance,wordTarget,status,notes} (use this to write the multi-line plan of an existing section; the researcher\'s draft cannot be set); add_section {parentId,title,plan,figures,...}; move_section {id,parentId,position}; delete_section {id} (refused if the researcher wrote text there); add_figure {sectionId,kind,title,description}; figure {id,kind,title,description,status}; delete_figure {id}; move_figure {id,position}; add_paragraphs {sectionId,paragraphs}; add_sentences {paragraphId,sentences}; unit {id,role,point,text,evidence,status}; move_unit {id,position}; delete_unit {id}; cite {unitId or sectionId,citations}; uncite {id}; resolve_citation {id,kind,ref,label} to fill a gap. Only delete when asked.',
    input: { doc_id: DOC, ops: z.array(z.object({ op: z.enum(['doc', 'section', 'add_section', 'move_section', 'delete_section', 'add_figure', 'figure', 'delete_figure', 'move_figure', 'add_paragraphs', 'add_sentences', 'unit', 'move_unit', 'delete_unit', 'cite', 'uncite', 'resolve_citation']) }).passthrough()).min(1).max(100) },
  }, run(async ({ doc_id, ops }) => text(`Applied ${svc.applyEdits(doc_id, ops).applied} edit(s).`)));

  tool(G, 'writing_check', {
    title: 'Check what is missing in a plan',
    description: 'List what is still thin: missing central argument, sections with no plan or a plan too short to be useful, planned figures not made, open citation gaps, dangling references, sections marked done with nothing written. Use it to decide what to plan next.',
    input: { doc_id: DOC },
  }, run(async ({ doc_id }) => {
    const r = svc.check(doc_id);
    const head = `${r.counts.sections} sections (${r.counts.planned} planned, ${r.counts.drafted} drafted) · ${r.counts.figures} figures · ${r.neededCitations} citation gaps · ${r.ready ? 'READY: no high or medium issues' : `${r.issues.filter((i) => i.severity === 'high').length} high, ${r.issues.filter((i) => i.severity === 'medium').length} medium`}`;
    return text(`${head}\n${r.issues.slice(0, 60).map((i) => `- [${i.severity}] ${esc(i.where)}: ${esc(i.message)}`).join('\n')}${r.issues.length > 60 ? `\n… and ${r.issues.length - 60} more` : ''}`);
  }));

  tool(G, 'writing_export', {
    title: 'Export a paper plan as Markdown',
    description: 'Export as Markdown. mode=plan (default): each section\'s plan, figures and citations. mode=draft: the researcher\'s prose so far, in order. The Word file built on the paper\'s template is downloaded by the researcher in Chlio.',
    input: { doc_id: DOC, mode: z.enum(['plan', 'draft']).optional() },
  }, run(async ({ doc_id, mode }) => text(svc.exportMarkdown(doc_id, mode || 'plan'))));
}
