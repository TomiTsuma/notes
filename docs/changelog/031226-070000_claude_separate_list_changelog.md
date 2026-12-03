# Claude's own screening list (2026-12-03)

## What changed
The review now has two independent title/abstract lists: **Mine** (the researcher) and **Claude**.

| | Mine | Claude |
|---|---|---|
| Decision | `review_records.decision` | `review_suggestions` (plus new `reason` column) |
| Tags | `review_record_tags` | `review_ai_record_tags` (new) |
| Notes | `review_records.notes` | `review_ai_notes` (new) |

Tag **names** are shared; which record carries a tag is per list. PRISMA, methods text and exports of results use
only the researcher's list.

- **Website:** two rows of views on the Screen tab; the tag filter and row tags follow the selected list. A "Claude"
  panel on each record shows decision, reason, rationale, findings, tags and notes, with "Use as my decision" and
  "Clear Claude's entry". Overview shows Claude's counts, drop reasons and a CSV.
- **API:** `list=ai` on records and `export.csv`; `PUT` / `DELETE /api/records/:id/claude`; `counts.ai`, tag `aiCount`.
- **MCP:** `screening_suggest` takes a primary `reason`; `screening_tag` (**behaviour change**: now writes Claude's
  list, not the researcher's); new `screening_note`, `screening_clear`; `screening_search` takes `list`.
  `screening_next` (**behaviour change**) returns records missing from Claude's list, including ones the researcher has
  decided, and hides the researcher's decision, tags and notes so agreement stays a fair measure.

## Tradeoffs and limits
- `screening_get_record` still shows both lists, so blinding is a default, not an enforcement.
- Claude has no full-text list: MCP serves abstracts only.
- One AI list per record. Several models or runs side by side would need `source` as a list selector.
- Earlier work done directly on the researcher's list at their request (8 "AI-tagged (check)" records, notes on 12
  drops) was left where it is.
