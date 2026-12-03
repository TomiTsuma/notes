# Adding screening records through MCP (2026-12-02)

## What changed
Two new write tools in the `screening` MCP group:

| Tool | Use | Limits |
|---|---|---|
| `screening_add_records` | Records typed or retrieved by the assistant | 50 per call, title required |
| `screening_import_file` | Full text of a RIS / BibTeX / CSV export | 1,000,000 characters |

Both go through the same import path as the app upload, so duplicate detection (normalised DOI, or title plus year) is identical.

## Safeguards
- Each search is stored with `via: mcp`. The Setup tab shows "added by assistant".
- The query is never marked confirmed by the assistant. The researcher confirms it with the new **Confirm** button
  (`PATCH /api/reviews/:id/searches/:searchId`). Editing a query withdraws the confirmation.
- The methods text asks the researcher to verify assistant-entered records, and lists a warning.
- Sending the same file or record set under the same source name twice is refused.
- `expected_records` rejects an import whose parsed count differs, which catches truncated files.
- Record URLs must be http(s). Read-only tokens are not offered either tool.

## PRISMA counting
Each search now has a `method`: `database` (default, including all earlier searches) or `other` (citation chasing,
hand search, expert suggestion). The flow diagram and methods text report them separately. Checklist item 8 and the
unconfirmed-query warning apply to database searches only. The app upload form has the same choice.

No schema migration: `method` and `via` live in the existing `review_searches.meta_json`.

## Tradeoffs and known limits
- File import over MCP passes the whole file through the model's context. It costs tokens and the model could alter
  text. `expected_records` catches missing records, not changed characters. Use the app upload for large exports.
- There is **no way to delete an imported search**, from the app or MCP. A wrong import can only be handled by
  dropping its records during screening.
- Nothing verifies that assistant-entered bibliographic data is real. The researcher has to check it.

## Testing
- Server tests: 112/112 pass, run on minos in `ttsu/chlio:latest` with the image's own `node_modules` (exclude
  `node_modules` when copying `server/`, or the Windows copy hides the Linux SQLite build).
- `npm run build` succeeds. The new Setup tab controls have not been tried in a browser.
