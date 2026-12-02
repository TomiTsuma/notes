# 2026-12-02: Literature-review screening (backend, MCP group, UI)

Implements the design in `docs/design/021226-143000_scoping_review_screening_design.md`, **with the scope
decisions in its section 0**: one human reviewer, keep/drop/maybe, per-record tags and notes, criteria
managed from the UI or MCP. **Not deployed to minos and not pushed to GitHub** (see "State" below).

## What was added

### Server (`server/`)
- `schema.js`: `initScreeningSchema` adds `reviews`, `review_criteria`, `review_tags`, `review_record_tags`,
  `review_searches`, `review_records`, `decision_log`, `review_suggestions` (all `CREATE TABLE IF NOT EXISTS`,
  so existing databases upgrade on start; nothing existing is altered). Kept out of the synced JSON state
  on purpose: thousands of records, written by browser, CLI and MCP at once.
- `screening/parse.js`: CSV (RFC 4180, header aliases so the ACM / OpenAlex+Europe PMC / PubMed / Scopus
  exports and Rayyan CSVs load with no config), RIS, BibTeX; DOI and title normalisers.
- `screening/service.js`: all rules in one place (reviews, criteria, tags, import + dedup, decisions, notes,
  suggestions, stats). REST, MCP and CLI are thin wrappers over it.
- `screening/routes.js`: REST under `/api` (behind the existing session/token middleware) incl. CSV export.
- `mcp/screening.js` + `mcp/tools.js`: 10 tools in the new **opt-in** group `screening`
  (`/mcp?groups=screening`); the default group set is unchanged (30 tools).
- `cli.js`: `review create | list | import` (`--database --meta --query-file --query-confirmed ...`).
- `Dockerfile`: **added `COPY server/screening ./server/screening`**. Without it the image would crash on
  start (`index.js` imports it); only `server/*.js` and `server/mcp` were copied before.

### Frontend (`src/`)
- `services/reviewsApi.ts`, `components/Reviews/ReviewsView.tsx` (review list, Overview + import, Criteria &
  tags) and `components/Reviews/Screening.tsx` (list + detail, keyboard K/M/D/U/J/P/N and 1-9, keyword
  highlighting, AI suggestion card with Accept, tags, notes, drop reasons). Sidebar entry
  "Literature Reviews", `activeView: 'reviews'`.

## Behaviour worth knowing
- **Claude Desktop can only suggest.** No MCP tool sets a decision. `screening_suggest` writes
  `review_suggestions`; the human accepts in the UI, which writes the decision and (for a drop) the reason from
  the exclusion criteria it cited. Verified by test: a suggestion leaves counts and decisions unchanged.
- **Criteria** have permanent codes (I1.., E1..). Removing one retires it (never reused). Every criteria edit
  bumps `criteria_version`; `screening_suggest` must quote the current version or it is refused, and older
  suggestions show as "stale" and can be re-queued with `screening_next only=stale`.
- **Dedup on import:** same normalised DOI, else same normalised title (>= 15 characters) with years within 1.
  Duplicates are linked, not deleted (`dup_of`, `dup_reason`) and can be un-merged in the UI.
  The same file under the same database name cannot be imported twice.
- **Prompt-injection hygiene:** record text in tool results is HTML-escaped (`<` -> `&lt;`) and wrapped in
  `<record>` blocks; tools say it is data. Test: an abstract containing `</record>` and "IGNORE ALL PREVIOUS
  INSTRUCTIONS" cannot close the block or trigger anything.
- Per-review kill switch `allow_ai`.

## Verified
- `npm test` in the `ttsu/chlio:latest` image: **89 / 89 pass** (69 existing, 20 new in
  `server/test/screening.test.js`: parsing, dedup, decisions, tags, criteria codes, suggestions, stale
  criteria, kappa, paging, delete, REST, MCP group/scopes/budget/injection).
- Real data: the four BiB search exports imported through the CLI into a scratch DB: 12 + 701 + 326 + 164
  = **1,203 identified**, **338 duplicates** merged (DOI 266, title 72), **865 unique**. 37 of the 72 title
  merges join a preprint (arXiv/Zenodo/bioRxiv) to its published version under different DOIs, which is the
  intended behaviour; they can be un-merged individually. Re-importing a file is refused.
- `tsc -p tsconfig.app.json --noEmit` clean; `vite build` passes.
- End-to-end against a throwaway container (loopback only on minos, copy of the data): MCP client as Claude
  Desktop (criteria, batch, suggestions, tag, stats) then Chromium driving the UI. Results are recorded in the
  final report of the session that produced this change.

## Not done / known limits
- (Superseded by Stage 2 below.) No ranker (phase 6), full-text stage, data-charting form, PRISMA diagram or PRISMA-ScR checklist
  (phases 6-8). Counts are shown as text and as a CSV export.
- (Superseded by Stage 2 below.) Dedup has no fuzzy matching beyond the exact normalised-title rule.
- ESLint `react-hooks/set-state-in-effect` flags 5 spots in the new components; the codebase already has 20
  of the same finding and the build does not run lint.
- The importer reads files you pick in the browser (up to the 50 MB JSON body limit); the CLI is the route for
  larger files.
- Importing from the Search folders still needs the `--database` name and, for the query to count as
  confirmed, `--query-confirmed`. The ACM query is marked UNCONFIRMED in its own file and is imported as such.

## State
- Local clone `Documents/Chlio` only: uncommitted. `~/Chlio` on minos is untouched and the live
  `ttsu/chlio:latest` image does not contain this change. Deploying needs: commit/push (or the fetch route in
  the memory note), `npm run build` on minos, `docker compose up -d --build`, and enabling the MCP group in the
  Claude Desktop connector URL (`https://chlio.ereuna.org/mcp?groups=screening`).

## Stage 2 (same day): ranking, full text, charting, duplicates, PRISMA-ScR
What changed and why, in the order a researcher meets it.

**Backend (`server/screening/`)**
- `ranker.js` (new): TF-IDF (sublinear tf, bigrams, L2) + L2 logistic regression with class weights, stratified
  5-fold AUC. Chosen over embeddings/LLM scoring because it is deterministic, free, runs on a few thousand
  records in the API process and has no data leaving the box; it is an ordering aid only (Rayyan's relevance
  ranking, Ouzzani et al. 2016; ASReview-style prioritisation, van de Schoot et al. 2021).
  `rankingService.js` stores scores in `review_rank` and the run summary in `reviews.rank_info`.
- `dedupe.js` (new): near-duplicate candidates (inverted index + Jaccard), merge (decision, notes, tags move to the
  survivor), dismiss. Nothing merges without a click; merges are reversible with the existing un-merge.
- `service.js`: full-text decision (`ft_decision/ft_reason/ft_at`, logged as `full-text keep|drop|maybe`), PDF link
  (`pdf_file_id`), `order=rank`, `stars`, stats `fulltext` and `ranking`. New views `ft-todo|ft-keep|ft-maybe|ft-drop`.
- `charting.js` (new): fields (text/select, soft-retired), values with `source` human|ai-draft and evidence,
  `suggestChart` never overwrites a human value, "included" = full-text keep, else abstract keep while no full-text
  decisions exist.
- `report.js` (new): `prismaFlow`, `prismaDiagramSvg` (4 phases, XML-escaped text, light background so it can be
  pasted into a manuscript), 22-item checklist (items 5-11, 14, 15 auto-detected), `methodsText` with warnings.
- `schema.js`: tables `review_rank`, `charting_fields`, `charting_values`, `review_dup_dismissed`; guarded
  `addColumn` for the new columns (existing databases upgrade in place).
- `routes.js`: rank, duplicate-candidates/merge/dismiss, fulltext, pdf, chart-fields CRUD, chart, `chart.csv`,
  prisma, `prisma.svg`, checklist, methods.

**MCP**: `screening_next` `order=rank`; `screening_stats` reports full-text and ranking; new read-only
`screening_prisma_diagram`; new opt-in group `charting` with 4 tools (default groups unchanged; read-only tokens see
only `charting_form` and `charting_next`).

**UI**: Screen tab has a Title&abstract / Full text switch, rank ordering with stars, full-text include/maybe/exclude
with reasons and PDF linking; new Chart tab (field manager, editable table, AI drafts with Confirm and quoted
evidence, CSV); new Report tab (PRISMA-ScR diagram + SVG download, checklist, methods text with warnings); Overview
gained Priority ranking and Possible duplicates.

**Tests**: `server/test/screening_stage2.test.js` (21 tests: ranker incl. AUC on separable synthetic topics,
determinism, full text, fuzzy duplicates, charting rules, flow numbers, SVG well-formedness/escaping, checklist,
methods warnings, REST) plus a charting-group MCP test and an updated tool list in `screening.test.js`.
Full suite: 112 passing in `ttsu/chlio:latest` on minos. `tsc -p tsconfig.app.json` clean, `vite build` OK. The
diagram was rendered in Chromium from generated data and inspected.

**Known limits**
- The new UI (Chart, Report, Overview additions, full-text stage) has been type-checked and built but not driven
  in a real browser; the earlier e2e run was killed for low memory and was not restarted.
- Checklist item wording is a paraphrase of Tricco et al. (2018) written from memory: verify against the official
  PRISMA-ScR checklist before submission.
- ESLint: 7 `react-hooks/set-state-in-effect` findings in `src/components/Reviews` (load-on-mount pattern used
  across the app).
- Ranking quality depends on how many decisions exist; the AUC shown is the honest guide, not a guarantee.
- Not committed or deployed.
