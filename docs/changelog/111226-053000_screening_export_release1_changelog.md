# Screening release 1: export, tags with suggestions, duplicates, criteria history

11 Dec 2026. Design: `docs/design/111226-050000_screening_export_fulltext_design.md`.

## What changed

| Change | Where |
|---|---|
| `screening_export`: a whole decision list as TSV or RIS, with DOI, PMID and the other fields | `server/screening/export.js` (new), `server/mcp/screening.js` |
| New view `keep_or_maybe`, filter `missing_tag`, keyset paging | `server/screening/service.js` (`listRecords`). The REST `export.csv` gets `view=keep_or_maybe` too |
| `screening_suggest` takes `tags` per record; unknown tags reject that record unless `create_missing_tags` | `service.js` (`suggest`) |
| `screening_search` takes `offset`; limit raised from 50 to 200 | `server/mcp/screening.js` |
| `screening_duplicates`, `screening_propose_duplicates`; the existing panel shows Claude's reason | `server/screening/dedupe.js`, `ReviewsView.tsx` |
| Candidate finder also lists pairs with 60%+ title overlap when the first author matches | `dedupe.js` |
| `screening_criteria_history`, `GET /api/reviews/:id/criteria-history` | `service.js`, `routes.js` |
| New tables `review_criteria_log`, `review_dup_proposals` (created on start; nothing existing is altered) | `server/schema.js` |
| The new tables added to the standby reconcile key map | `server/reconcile/diff.js` (part of the still-uncommitted HA work) |

## Tradeoffs

- The screening tool schema grew from under 4,500 to under 5,500 tokens (four new tools). The test limit was raised to
  match. The group is opt-in, so other MCP clients are unaffected.
- The looser same-author rule can list more pairs in the panel. Nothing merges without a click.

## Verified

- 199 server tests in the app image on minos: 197 pass, 2 skipped (the same 2 as before the change), 0 fail.
- `tsc -p tsconfig.app.json --noEmit` clean.
- On a throwaway copy of the live database: the migration ran, a list of a few hundred records came out in one export
  call, and the duplicate finder took under 100 ms.

## Not verified

- The "Proposed by Claude" line has not been seen in a browser.
- No call from a real MCP client against a deployed build.

## Noticed, not changed

`POST /api/reviews` returns its response twice (`wrap` sends the value `res.json` returns), which logs
"Converting circular structure to JSON" in the tests. The client still gets the right 201.

## Run the tests

`better-sqlite3` has no Node 24 build on Windows, so tests run inside the image:
copy `server/` (without `node_modules`) and `src/utils` to minos, then run `node --test test/` in `ttsu/chlio:latest`.
