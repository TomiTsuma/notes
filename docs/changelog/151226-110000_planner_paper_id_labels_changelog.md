# Paper Planner: readable paper references in plan text (15 Dec 2026)

## Problem
Section plans written by Claude over MCP named reading-list papers by id (`paper-mx6k2-ab12`), which are
indistinguishable to a reader. Structured citation chips already resolved to "Author Year Title"; free-text plans did not.

## Changes
- `src/utils/paperRefs.ts` (new): `humanizePaperIds` replaces known reading-list ids (optionally in backticks) with
  `Author Year (Title…)`. Only ids that exist on the list are touched. Tested in `paperRefs.test.ts`.
- `src/components/Writing/WritingView.tsx`: `PlanText` humanizes before rendering; `PLAN_STYLE` prompt tells Claude not to use ids.
  "Edit plan" still shows the raw text, so saving never rewrites what was written.
- `server/writing/service.js`: `exportMarkdown` applies the same replacement to section plans.
- `server/mcp/writing.js`: `plan` field description says to cite as "Author Year, short title", ids only via `citations`.
- `server/test/writing.test.js`: export assertion (known id replaced, unknown id left alone).

## Tradeoff
Render-time replacement (no data migration, fixes existing plans, reversible) vs rewriting stored plans (would lose the
stable id link). The duplicated helper in JS and TS is tiny; sharing it would need a build step for little gain.

## Verification
paperRefs tests 4/4; `tsc -b` clean; writing + writingPlan server tests 17/17 in the `ttsu/chlio:latest` image. Not checked in a browser.
Deploy: `npm run build` on minos, then `docker compose up -d --build` (not done).
