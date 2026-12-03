# Paper writing planner (2026-12-03)

## What it is
A new **Paper Planner** view (sidebar), REST API (`/api/writing/*`) and opt-in MCP group `writing`
(`/mcp?groups=writing`). A paper is a tree: sections > paragraph plans > sentence plans, with citations on any node.

- **Paragraph plan:** `point` (what it must establish), `role` (context, claim, evidence, ...), `evidence` needed,
  optional draft `text`, status.
- **Sentence plan:** the same fields, one level down.
- **Section:** `purpose` (what it does for the argument), template `guidance`, word target, status, notes.
- **Paper:** central argument (thesis), audience, venue, citation style, optional linked literature review.
- **Citations:** `reading` (reading-list paper id), `record` (screened review record id), `zotero` (item key),
  `doi`, `other`, or a marked gap (`needed`). Reading and record citations are resolved to a real title and authors
  and checked on every read, so a deleted paper shows as a dangling reference.

## Templates
Built-in: research article (IMRaD), scoping review (PRISMA-ScR sections), narrative review, blank, and the
**Briefings in Bioinformatics** journal template (parsed from `Briefings_in_Bioinformatics_template.dotx`,
guidance text kept). Any `.docx` / `.dotx` can be imported in the New paper dialog: Heading 1-3 become sections,
other paragraphs become guidance. Binary `.doc` / `.dot` files (including `sgw2013.dot` in the Templates folder)
are refused with a message to re-save as `.docx`. The reader is dependency-free (`server/writing/docxTemplate.js`).

## MCP tools (8)
`writing_templates`, `writing_docs`, `writing_create`, `writing_get` (outline, or one section in full),
`writing_plan` (nested plan, at most 400 nodes per call, `mode=replace` deletes what is under the target),
`writing_edit` (up to 100 all-or-nothing ops), `writing_check` (what is still thin), `writing_export` (Markdown:
plan or draft). Read-only tokens see the read tools only.

## Limits and tradeoffs
- Word export (.docx) is not built; the plan and the assembled draft export as Markdown.
- Reorder is by arrows, not drag and drop. Browser tabs refresh on focus, not live.
- Citations are not formatted into a reference list; `citation_style` is a note for now.
- One writer at a time is assumed: a second tab saving the same field last wins.
- Zotero is not called by Chlio. Claude Desktop can use a Zotero MCP next to Chlio and pass item keys; see the
  assessment in the conversation. A Zotero-to-reading-list import would be the next step.

## Tests
`server/test/writing.test.js`: template reader (compressed zip path, placeholders, errors), the real BiB template,
REST import, MCP opt-in and read-only, a full plan-to-sentence build with citations, all-or-nothing edits,
dangling references, cycles, cap, cross-paper id isolation, export. Server suite: 127/127.
