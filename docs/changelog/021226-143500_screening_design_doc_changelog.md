# 2026-12-02: Design doc for scoping-review screening + MCP

## What changed
- Added `docs/design/021226-143000_scoping_review_screening_design.md`. **Documentation only; no code,
  schema, or MCP tool was changed or added.**

## Why
The owner wants Rayyan-style review functionality (import, dedup, screening, conflicts, PRISMA flow,
data charting) in Chlio, and wants Claude Desktop to read papers via the Chlio MCP server and help judge
inclusion/exclusion against written criteria. The doc was derived from Rayyan's documented features and
from the BiB Submission search outputs.

## Key decisions recorded in the doc
1. Records and decisions live in new SQLite tables, not the synced JSON state blob (size, concurrency,
   querying).
2. Claude Desktop writes only to a separate `suggestions` table; human `decisions` are never written by
   MCP. Blinding is enforced in the shared service layer, so REST and MCP cannot diverge.
3. New opt-in MCP group `screening` (8 tools, <= ~2k schema tokens), excluded from default groups.
4. Abstracts are treated as untrusted data (prompt-injection mitigation).
5. Build order 1 -> 2 -> 3 -> 5 -> 4 -> 6 -> 7 -> 8; Claude Desktop integration can ship before
   multi-reviewer support.

## Open questions (also in the doc, section 12)
Whether a second human reviewer is required for the BiB paper; where the eligibility criteria are written.

## Not done
Nothing committed or pushed.
