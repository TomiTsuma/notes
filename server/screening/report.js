/**
 * Reporting for a scoping review: PRISMA flow numbers, the PRISMA-ScR checklist (Tricco et al., Ann Intern Med 2018),
 * and a methods-section draft written from what Chlio has recorded. Nothing here invents data: anything that is
 * missing or unconfirmed is flagged in `warnings` and in the text itself.
 *
 * The checklist wording is a short paraphrase of the 22 items; check it against the official checklist before
 * citing it in a manuscript.
 */
export const CHECKLIST = [
  [1, 'Title', 'Title', 'Identify the report as a scoping review.'],
  [2, 'Abstract', 'Structured summary', 'Objectives, eligibility criteria, sources, charting methods, results and conclusions.'],
  [3, 'Introduction', 'Rationale', 'Why a scoping review, in the context of what is already known.'],
  [4, 'Introduction', 'Objectives', 'The questions, with key elements (population, concept, context).'],
  [5, 'Methods', 'Protocol and registration', 'Whether a protocol exists and where it can be found; registration if any.'],
  [6, 'Methods', 'Eligibility criteria', 'The characteristics used as criteria for eligibility, with a rationale.'],
  [7, 'Methods', 'Information sources', 'All databases and other sources, with the date each was last searched.'],
  [8, 'Methods', 'Search', 'The full search strategy for at least one database, so it can be repeated.'],
  [9, 'Methods', 'Selection of sources of evidence', 'The process for selecting sources, including screening and eligibility.'],
  [10, 'Methods', 'Data charting process', 'How data were charted, and whether it was independent or in duplicate.'],
  [11, 'Methods', 'Data items', 'The variables for which data were sought, with any assumptions.'],
  [12, 'Methods', 'Critical appraisal of individual sources (optional)', 'If done, the methods and how the information was used.'],
  [13, 'Methods', 'Synthesis of results', 'How the charted data were summarised.'],
  [14, 'Results', 'Selection of sources of evidence', 'Numbers screened, assessed and included, with reasons for exclusion, ideally a flow diagram.'],
  [15, 'Results', 'Characteristics of sources of evidence', 'Characteristics for which data were charted, with citations.'],
  [16, 'Results', 'Critical appraisal within sources (if done)', 'Appraisal data for included sources.'],
  [17, 'Results', 'Results of individual sources of evidence', 'The relevant data charted for each source.'],
  [18, 'Results', 'Synthesis of results', 'Summarise and link the results to the review questions.'],
  [19, 'Discussion', 'Summary of evidence', 'Main findings, relevance to groups, and the review questions.'],
  [20, 'Discussion', 'Limitations', 'Limitations of the scoping review process.'],
  [21, 'Discussion', 'Conclusions', 'A general interpretation and potential implications.'],
  [22, 'Funding', 'Funding', 'Sources of funding and the role of funders.'],
].map(([id, section, title, hint]) => ({ id, section, title, hint }));

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const dateOnly = (s) => (s ? String(s).slice(0, 10) : null);

export function createReport({ db, requireReview, stats, listSearches, listCriteria, ServiceError, api }) {
  function prismaFlow(reviewId) {
    const s = stats(reviewId);
    const f = s.flow;
    const ft = f.fulltext;
    return {
      identification: {
        perDatabase: f.identifiedBySearch.filter((x) => x.method !== 'other').map((x) => ({ database: x.database, retrieved: x.retrieved })),
        otherSources: f.identifiedBySearch.filter((x) => x.method === 'other').map((x) => ({ database: x.database, retrieved: x.retrieved })),
        identified: f.identified,
        duplicatesRemoved: f.duplicatesRemoved,
      },
      screening: { screened: f.screened, excluded: f.drop, excludedReasons: f.dropReasons, pending: f.undecided + f.maybe, maybe: f.maybe, undecided: f.undecided },
      eligibility: {
        sought: ft.toAssess,
        notRetrieved: ft.notRetrieved,
        assessed: ft.keep + ft.maybe + ft.drop,
        excluded: ft.drop,
        excludedReasons: ft.dropReasons,
        pending: ft.pending + ft.maybe,
      },
      included: ft.keep,
    };
  }

  const chartFields = (reviewId) => api.listChartFields(reviewId);

  function autoChecks(review) {
    const searches = listSearches(review.id);
    const criteria = listCriteria(review.id);
    const c = db
      .prepare("SELECT SUM(decision IS NOT NULL) AS decided, SUM(ft_decision IS NOT NULL) AS ft FROM review_records WHERE review_id = ? AND dup_of IS NULL")
      .get(review.id);
    const fields = chartFields(review.id);
    const charted = db
      .prepare('SELECT COUNT(*) AS n FROM charting_values v JOIN review_records r ON r.id = v.record_id WHERE r.review_id = ?')
      .get(review.id).n;
    const databases = searches.filter((s) => s.method !== 'other');
    const unconfirmed = databases.filter((s) => !s.queryText || !s.queryConfirmed);
    return {
      5: review.protocol.trim() ? { met: true, detail: 'A protocol / research question is written in Chlio. Registration is not tracked here.' } : { met: false, detail: 'No protocol text in the review yet.' },
      6: criteria.length ? { met: true, detail: `${criteria.length} criteria recorded.` } : { met: false, detail: 'No eligibility criteria recorded.' },
      7: searches.length ? { met: true, detail: searches.map((s) => `${s.database}${dateOnly(s.runAt) ? ` (${dateOnly(s.runAt)})` : ' (no search date)'}`).join('; ') } : { met: false, detail: 'No searches imported.' },
      8: databases.length && !unconfirmed.length ? { met: true, detail: 'Every database search has its query recorded and confirmed.' } : { met: false, detail: databases.length ? `Unconfirmed or missing query: ${unconfirmed.map((s) => s.database).join(', ')}.` : 'No database searches imported.' },
      9: c.decided ? { met: true, detail: `${c.decided} screening decisions logged${c.ft ? `, ${c.ft} full-text decisions` : ''}.` } : { met: false, detail: 'No screening decisions yet.' },
      10: fields.length ? { met: true, detail: `${fields.length} charting fields defined.` } : { met: false, detail: 'No charting form yet.' },
      11: fields.length ? { met: true, detail: fields.map((f) => f.name).join(', ') } : { met: false, detail: 'No charting fields defined.' },
      14: c.decided ? { met: true, detail: 'Flow numbers are available (Report tab).' } : { met: false, detail: 'Nothing screened yet.' },
      15: charted ? { met: true, detail: `${charted} charted values.` } : { met: false, detail: 'No charted data yet.' },
    };
  }

  function getChecklist(reviewId) {
    const review = requireReview(reviewId);
    let manual = {};
    try { manual = JSON.parse(review.checklist_json || '{}'); } catch { /* keep {} */ }
    const auto = autoChecks(review);
    const items = CHECKLIST.map((it) => {
      const m = manual[it.id] || {};
      const a = auto[it.id] || null;
      return { ...it, manualDone: !!m.done, note: m.note || '', auto: a, status: m.done || a?.met ? 'done' : 'todo' };
    });
    return { items, done: items.filter((i) => i.status === 'done').length, total: items.length };
  }

  function setChecklistItem(reviewId, item, { done, note }) {
    const review = requireReview(reviewId);
    const id = Number(item);
    if (!CHECKLIST.some((c) => c.id === id)) throw new ServiceError('Checklist item must be 1-22.');
    let manual = {};
    try { manual = JSON.parse(review.checklist_json || '{}'); } catch { /* keep {} */ }
    manual[id] = { done: !!done, note: String(note || '').slice(0, 500) };
    db.prepare('UPDATE reviews SET checklist_json = ? WHERE id = ?').run(JSON.stringify(manual), review.id);
    return getChecklist(review.id);
  }

  /** A methods-section draft built only from recorded data. */
  function methodsText(reviewId) {
    const review = requireReview(reviewId);
    const s = stats(review.id);
    const f = s.flow;
    const searches = listSearches(review.id);
    const criteria = listCriteria(review.id);
    const fields = chartFields(review.id);
    const warnings = [];
    const out = [];

    // information sources and search
    out.push('### Information sources and search');
    if (!searches.length) {
      out.push('No searches have been imported yet.');
      warnings.push('No searches imported.');
    } else {
      const databases = searches.filter((x) => x.method !== 'other');
      const others = searches.filter((x) => x.method === 'other');
      const named = (list) => list.map((x) => `${x.database}${dateOnly(x.runAt) ? ` (searched ${dateOnly(x.runAt)})` : ''}`).join('; ');
      if (databases.length) out.push(`We searched ${plural(databases.length, 'source')}: ${named(databases)}. The full search strategies are given in the supplementary material.`);
      if (others.length) out.push(`Further records were identified by other methods: ${others.map((x) => `${x.database} (${plural(x.retrieved, 'record')})${x.queryText ? `: ${x.queryText}` : ''}`).join('; ')}.`);
      const viaAi = searches.filter((x) => x.via === 'mcp');
      if (viaAi.length) {
        const names = viaAi.map((x) => x.database).join(', ');
        out.push(`**[CHECK: records for ${names} were entered through an AI assistant. Verify them against the original source or export.]**`);
        warnings.push(`Records entered through an AI assistant: ${names}.`);
      }
      const synced = searches.filter((x) => x.via === 'sync');
      if (synced.length) warnings.push(`Records synced from a project reading list (${synced.map((x) => x.database).join(', ')}): check how they were found and their bibliographic details.`);
      const bad = databases.filter((x) => !x.queryText || !x.queryConfirmed);
      if (bad.length) {
        const names = bad.map((x) => x.database).join(', ');
        out.push(`**[CHECK: the query for ${names} is not marked as confirmed in Chlio. Verify the exact search string before submission.]**`);
        warnings.push(`Query unconfirmed or missing: ${names}.`);
      }
      const failed = searches.filter((x) => x.status !== 'ok');
      if (failed.length) {
        out.push(`**[CHECK: ${failed.map((x) => `${x.database} (${x.status}${x.error ? `: ${x.error}` : ''})`).join('; ')}]**`);
        warnings.push(`Search problems: ${failed.map((x) => x.database).join(', ')}.`);
      }
      const mismatch = searches.filter((x) => x.reportedCount != null && x.reportedCount !== x.retrieved);
      if (mismatch.length) {
        out.push(`**[CHECK: retrieved counts differ from the counts the database reported: ${mismatch.map((x) => `${x.database} ${x.retrieved} of ${x.reportedCount}`).join('; ')}.]**`);
        warnings.push('Retrieved count differs from reported count.');
      }
    }

    // eligibility
    out.push('', '### Eligibility criteria');
    if (!criteria.length) {
      out.push('No eligibility criteria have been recorded.');
      warnings.push('No eligibility criteria.');
    } else {
      const inc = criteria.filter((c) => c.kind === 'inclusion');
      const exc = criteria.filter((c) => c.kind === 'exclusion');
      if (inc.length) out.push(`Sources were eligible if they met all of the following: ${inc.map((c) => `(${c.code}) ${c.text}`).join('; ')}.`);
      if (exc.length) out.push(`Sources were excluded if any of the following applied: ${exc.map((c) => `(${c.code}) ${c.text}`).join('; ')}.`);
    }

    // selection
    out.push('', '### Selection of sources of evidence');
    out.push(`Records from all sources were combined (${f.identified} records). ${plural(f.duplicatesRemoved, 'duplicate')} were identified by matching normalised DOI, or normalised title with publication years within one year of each other, and merged; merged records were retained so counts could be reported.`);
    out.push(`A single reviewer screened the ${f.screened} unique records by title and abstract against the criteria above, recording each as keep, drop (with a reason) or maybe; ${f.keep} were kept, ${f.drop} dropped and ${f.maybe + f.undecided} remained undecided or uncertain at the time of writing.`);
    if (f.fulltext.toAssess) out.push(`Of the kept records, ${f.fulltext.keep + f.fulltext.maybe + f.fulltext.drop} were assessed at full text, with ${f.fulltext.keep} included and ${f.fulltext.drop} excluded${f.fulltext.dropReasons.length ? ` (${f.fulltext.dropReasons.map((r) => `${r.reason}: ${r.count}`).join('; ')})` : ''}.`);
    out.push('Every decision and reason is time-stamped in the screening log.');
    warnings.push('Screening was done by one reviewer; state this as a limitation.');

    const r = s.ranking || {};
    if (r.computedAt) {
      out.push(`Records still to be screened were ordered by a priority ranking (TF-IDF features and a logistic-regression model trained on the reviewer's own decisions; cross-validated AUC ${r.auc ?? 'n/a'} on ${r.nKeep + r.nDrop} decided records). The ranking only changed the order of screening; no record was excluded or skipped because of its score.`);
    }
    const ai = s.ai;
    if (ai.suggested > 0) {
      out.push(
        `An AI assistant (Claude, connected through Chlio's MCP interface; **[state the model name and version, which Chlio does not record]**) proposed keep/drop/maybe suggestions with per-criterion findings for ${ai.suggested} records. Suggestions were advisory: the reviewer made and recorded every decision.` +
          (ai.compared ? ` Across the ${ai.compared} records with both a reviewer decision and a suggestion, agreement was ${Math.round((ai.agreement ?? 0) * 100)}% (Cohen's kappa ${ai.kappa ?? 'not defined'}); the assistant suggested dropping ${ai.aiDropHumanKeep} records the reviewer kept and keeping ${ai.aiKeepHumanDrop} the reviewer dropped.` : '')
      );
      warnings.push('AI assistance was used: disclose the model, the prompts/criteria version and the measured agreement.');
    }

    // charting
    out.push('', '### Data charting process');
    if (!fields.length) out.push('No charting form has been defined yet.');
    else {
      out.push(`Data were charted for each included source using a form with ${plural(fields.length, 'item')}: ${fields.map((x) => `${x.name}${x.kind === 'select' ? ` (${x.options.join(' / ')})` : ''}`).join('; ')}.`);
      const dr = db
        .prepare("SELECT SUM(v.source = 'ai-draft') AS drafts, SUM(v.source = 'human') AS human FROM charting_values v JOIN review_records r ON r.id = v.record_id WHERE r.review_id = ?")
        .get(review.id);
      if (dr.drafts) {
        out.push(`Values proposed by an AI assistant with a quoted supporting passage were treated as drafts: ${dr.drafts} values were still unconfirmed and ${dr.human || 0} had been entered or confirmed by the reviewer at the time of writing.`);
        warnings.push(`${dr.drafts} charted values are unconfirmed AI drafts.`);
      } else out.push('All charted values were entered by the reviewer.');
    }

    return { markdown: `${out.join('\n')}\n`, warnings };
  }

  /**
   * PRISMA-ScR flow diagram (Tricco et al. 2018 template: Identification, Screening, Eligibility, Included) as a
   * self-contained SVG built from the recorded counts. Light background and dark text so it can be dropped into a
   * manuscript as is. Text is XML-escaped (database names and drop reasons are user data).
   */
  function prismaDiagramSvg(reviewId) {
    const p = prismaFlow(reviewId);
    const x = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const W = 760;
    const MAIN = { x: 40, w: 330 };
    const SIDE = { x: 420, w: 300 };
    const parts = [];
    const box = (b, y, lines, { h, fill = '#ffffff', bold = false } = {}) => {
      const height = h || 22 + lines.length * 17;
      parts.push(`<rect x="${b.x}" y="${y}" width="${b.w}" height="${height}" rx="4" fill="${fill}" stroke="#334155" stroke-width="1.2"/>`);
      lines.forEach((l, i) => parts.push(`<text x="${b.x + b.w / 2}" y="${y + 24 + i * 17}" text-anchor="middle" font-size="13" ${bold && i === 0 ? 'font-weight="700" ' : ''}fill="#0f172a">${x(l)}</text>`));
      return height;
    };
    const arrow = (x1, y1, x2, y2) => parts.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#334155" stroke-width="1.4" marker-end="url(#ah)"/>`);
    const band = (y, h, label) => {
      parts.push(`<rect x="0" y="${y}" width="22" height="${h}" fill="#1e3a5f"/>`);
      parts.push(`<text transform="translate(15 ${y + h / 2}) rotate(-90)" text-anchor="middle" font-size="12" font-weight="700" fill="#ffffff">${label}</text>`);
    };
    const wrap = (s, n = 38) => {
      const out = [];
      let cur = '';
      for (const w of String(s).split(' ')) { // plain spaces only, so a non-breaking "(n = 3)" stays together
        if ((cur + ' ' + w).trim().length > n) { out.push(cur); cur = w; } else cur = (cur + ' ' + w).trim();
      }
      if (cur) out.push(cur);
      return out;
    };
    const reasons = (list) => (list.length ? list.slice(0, 8).flatMap((r) => wrap(`${r.reason} (n = ${r.count})`)).concat(list.length > 8 ? [`+ ${list.length - 8} more reasons`] : []) : ['No reasons recorded']);

    let y = 20;
    // Identification
    const { perDatabase, otherSources } = p.identification;
    const total = (list) => list.reduce((n, d) => n + d.retrieved, 0);
    const lines = (list) => list.flatMap((d) => wrap(`${d.database} (n\u00a0=\u00a0${d.retrieved})`));
    const idLines = [`Records identified from databases (n = ${total(perDatabase)})`, ...(perDatabase.length ? lines(perDatabase) : ['No database searches imported'])];
    if (otherSources.length) idLines.push(`From other methods (n = ${total(otherSources)})`, ...lines(otherSources));
    const idStart = y;
    const h1 = box(MAIN, y, idLines, { bold: true });
    box(SIDE, y, [`Duplicate records removed (n = ${p.identification.duplicatesRemoved})`], { h: h1 });
    arrow(MAIN.x + MAIN.w, y + h1 / 2, SIDE.x, y + h1 / 2);
    y += h1 + 28;
    arrow(MAIN.x + MAIN.w / 2, y - 28, MAIN.x + MAIN.w / 2, y);
    band(idStart, y - idStart - 28 + 0, 'Identification');
    // Screening
    const scStart = y;
    const h2 = box(MAIN, y, [`Records screened (n = ${p.screening.screened})`, `title and abstract`], { bold: true });
    const exLines = [`Records excluded (n = ${p.screening.excluded})`, ...reasons(p.screening.excludedReasons)];
    const h2b = box(SIDE, y, exLines, { bold: true });
    arrow(MAIN.x + MAIN.w, y + h2 / 2, SIDE.x, y + h2 / 2);
    const rowH = Math.max(h2, h2b);
    y += rowH + 28;
    arrow(MAIN.x + MAIN.w / 2, y - 28, MAIN.x + MAIN.w / 2, y);
    // Eligibility
    const elStart = y;
    const e = p.eligibility;
    if (e.notRetrieved) {
      const hs = box(MAIN, y, [`Reports sought for retrieval (n = ${e.sought})`], { bold: true });
      box(SIDE, y, [`Reports not retrieved (n = ${e.notRetrieved})`], { h: hs });
      arrow(MAIN.x + MAIN.w, y + hs / 2, SIDE.x, y + hs / 2);
      y += hs + 28;
      arrow(MAIN.x + MAIN.w / 2, y - 28, MAIN.x + MAIN.w / 2, y);
    }
    const assessedAt = y;
    const h3 = box(MAIN, y, [`Full-text sources assessed for eligibility`, `(n = ${e.assessed} of ${e.sought} sought)`, ...(e.pending ? [`${e.pending} still awaiting a full-text decision`] : [])], { bold: true });
    const h3b = box(SIDE, y, [`Full-text sources excluded (n = ${e.excluded})`, ...reasons(e.excludedReasons)], { bold: true });
    arrow(MAIN.x + MAIN.w, y + h3 / 2, SIDE.x, y + h3 / 2);
    band(scStart, rowH, 'Screening');
    band(elStart, assessedAt - elStart + Math.max(h3, h3b), 'Eligibility');
    y += Math.max(h3, h3b) + 28;
    arrow(MAIN.x + MAIN.w / 2, y - 28, MAIN.x + MAIN.w / 2, y);
    // Included
    const inStart = y;
    const h4 = box(MAIN, y, [`Sources of evidence included in the review`, `(n = ${p.included})`], { bold: true, fill: '#e0f2fe' });
    band(inStart, h4, 'Included');
    y += h4 + 30;
    parts.push(`<text x="40" y="${y}" font-size="11" fill="#475569">PRISMA-ScR flow diagram (Tricco et al., 2018). Counts generated by Chlio from recorded decisions${p.screening.pending ? `; ${p.screening.pending} records are not yet decided` : ''}.</text>`);
    y += 14;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${y}" width="${W}" height="${y}" font-family="Helvetica, Arial, sans-serif" role="img" aria-label="PRISMA-ScR flow diagram">` +
      `<defs><marker id="ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="#334155"/></marker></defs>` +
      `<rect width="${W}" height="${y}" fill="#ffffff"/>${parts.join('')}</svg>`;
  }

  return { prismaFlow, prismaDiagramSvg, getChecklist, setChecklistItem, methodsText };
}
