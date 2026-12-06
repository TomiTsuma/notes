# Paper planner rework: section plans, a place to write, Word export (2026-12-06)

Supersedes the "Limits" of `031226-090000_paper_writing_planner_changelog.md` (no Word export, plan buried in paragraph/sentence rows).

## What was wrong
The first version modelled a paper as sections > paragraph plans > sentence plans, with short one- or two-row boxes
(purpose capped at 1,000 characters, a paragraph "point" at 1,500). In practice that meant:

1. **No real plan.** Claude produced micro-structure (points, roles, evidence) but there was nowhere for a detailed,
   multi-line, section-level outline of *what to write*, and nowhere to say *which figures or diagrams to include*.
2. **Nowhere to write.** The only prose field was an optional "draft wording" box on each paragraph or sentence row.
3. **No Word output.** Importing a `.dotx` kept only its heading names and threw the file away, so nothing could be
   rendered into it later. Export was Markdown only.

## What it does now
Claude plans, the researcher writes, the Word file comes out in the journal's template.

- **Section `plan`** (multi-line, up to 20,000 characters): an ordered outline of what to cover and why, the evidence to
  use, what to cite, how steps connect. Written by Claude over MCP, editable by the researcher.
- **Section `figures`**: figures, diagrams, tables, charts, equations each with a title and a description of what it must
  show and how to build it. Status `planned` / `made` (the researcher marks them made).
- **Section `draft`**: the researcher's own prose. **Only the browser can write it.** Claude can read it
  (`writing_get include_draft=true`) to give feedback, but `writing_edit` refuses `draft`, `writing_edit delete_section`
  refuses a section that holds written text, and `writing_plan mode=replace` refuses to replace over written text.
- **UI** (`WritingView.tsx`): each section opens in its own workspace. The plan (rendered as written: numbered steps,
  nested bullets, emphasis), the figures, and the writing box. Three views: *Plan + writing* (side by side),
  *Focus on writing* (large box, plan open above it, figures listed), *Plan only*. The default follows the available
  width (the app's AI side panel takes a lot); a choice the researcher makes is remembered. The writing box autosaves 1.2 s
  after typing stops, on blur, when switching section, and on leaving the page; it never overwrites unsaved text with a
  server refresh. The page refreshes every 20 s and on focus so Claude's changes appear.
- **Word export** (`GET /api/writing/docs/:id/export.docx`, "Word (.docx)" button): fills the paper's Word template
  with the drafts. See below.
- **MCP**: `plan` and `figures` on `writing_plan` / `writing_edit` / `writing_get`; new ops `add_figure`, `figure`,
  `delete_figure`, `move_figure`; `writing_check` now flags sections with no plan, plans too short to be useful (< 25
  words), planned figures not made, sections marked done with nothing written. Paragraph and sentence plans still work and
  are optional (collapsed in the UI).

## Word export: how it works and why
`server/writing/docxExport.js`, `server/writing/zip.js` (dependency-free, like the existing template reader).

- Import now **stores the template file** (`writing_templates.file`) and a detected **style profile**
  (`styles_json`). A paper created from an imported template exports into it; any paper can be attached to one
  (`POST /docs/:id/template`, or the selector in the paper header). With none attached, a plain default layout is used.
- The export opens the template zip, **replaces only the body of `word/document.xml`**, and keeps everything else:
  styles, numbering, headers and footers, page size, columns, line numbering, theme. The main part's content type is
  switched from template to document so Word opens a normal document.
- Journal templates do not style text with "Normal". They use their own styles (`BIBBody`, `BIBAbstract`,
  `JCIMBodyFirst`/`JCIMBody`, `JCIMReference` ...). `detectStyleProfile` finds which style plays which role by looking
  at how the template's own sample text is styled (the style right after each heading, after an "Abstract" heading,
  after a "References" heading, the style used for the first paragraph, ...), checks that each is a *paragraph* style
  that exists, and falls back to the body style for roles the template lacks.
- Templates with a section break after the front matter (JCIM: single-column title and abstract, two-column body)
  keep it: the Abstract goes before the break, the rest after, and the final layout is copied intact.
- Sections not written yet appear as a **yellow-highlighted** `[Not written yet: ...]` line, so an incomplete export
  cannot be mistaken for a finished one. Each planned figure is a numbered caption (Figure/Table counted separately)
  plus a highlighted placeholder to replace in Word.
- An empty **References** section is filled with one line per distinct cited source whose details are known (reading list
  or screened record, or a DOI with a label). Text the researcher wrote there is respected.

Tradeoff: no `docx` library. A library would handle more of Word (images, footnotes, tracked changes) but adds
a dependency, and the export only needs paragraphs in the template's styles. The cost is that figures are not embedded
(placeholders instead), the text is plain (no bold/italic or equations), and citations are not typeset in the journal's
citation style.

## Bugs found and fixed on the way
- `finalSectPr` regex matched from the *first* `<w:sectPr` and swept the template's whole sample body back into the
  output for any multi-section template (JCIM). Caught by validating generated files; regression test added.
- The new `POST /docs/:id/template` route had no JSON body parser and silently treated every request as "detach".
- Routes that answered themselves (`res.status(201).json(...)`) also returned the response object, so the wrapper tried
  to send it a second time ("Converting circular structure to JSON" and headers-already-sent in the log on every create
  and import). Fixed in the wrapper (`out !== res`). This bug pre-dates this change.

## Data and migration
Additive only, run by `initWritingSchema` at startup (safe to run twice, and when the API and MCP containers start at
the same moment): `writing_sections.plan`, `.draft`; `writing_docs.template_ref`; `writing_templates.file`,
`.styles_json`; new table `writing_figures`. Existing papers keep every field. Papers created from the built-in `bib`
structure have no Word file; attach the journal's `.dotx` to them to get its layout.

## Tests
`server/test/writingPlan.test.js` (9), `server/test/docxExport.test.js` (7, including the real BiB and JCIM templates when
present; set `CHLIO_TEMPLATE_DIR`), `writing.test.js` updated. Server suite 143/143 (was 127). Also run in a browser
(Edge via Playwright against the real server with a seeded database): plan structure, autosave, switching sections,
all three views and their persistence, the Word download, no page errors. Generated `.docx` files open with
`python-docx` and every XML part parses. **Not verified:** opening the files in Microsoft Word itself (automation hung on
a dialog in the test environment), so open the first real export in Word and check it.

## Not done / known limits
- Figures are placeholders, not embedded images. Embedding means drawing XML plus media relationships; the plan data
  model already has what is needed (`figures`), an `image` could be added later.
- Authors, affiliations, keywords and other front matter are not modelled; the exported title uses the template's title
  style and the front matter is left for Word.
- `npm test` uses `node --test test/`, which Node 24 reads as a file name; use `node --test test/*.test.js` locally
  (Docker's Node 20 is unaffected).
- Lint: the two `react-hooks/set-state-in-effect` errors in `WritingView.tsx` existed before this change.
