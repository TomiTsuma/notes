# Project reading list sync and tag tools (2026-12-03)

## Linking a project to a literature review
- Link in the app (review, **Criteria & tags** tab, "Linked project") or through MCP (`screening_link_project`, or
  `project` on `screening_create_review`). One project per review; several reviews may use the same project.
- Linking imports the current reading list. After that, every save of the app state (browser or MCP) syncs it
  (`server/screening/readingSync.js`, hooked in `stateStore.saveStatePayload`).
- One way, additive: new papers become records; edits update undecided records and only fill blanks on decided ones;
  removing or moving a paper **keeps** its record. Unlinking keeps records and stops the sync.
- Synced papers are one search per project ("Reading list: <name>"), counted under **other methods** in the PRISMA
  diagram, tagged "synced" in the app, with a methods-text warning to check them.
- Duplicate detection is the usual one, so a paper already found by a database search counts as a duplicate.
- Reading-list tags, notes and reading status are not copied.

## Tags through MCP
- `screening_create_tags`: up to 50 tags in one call; existing names are skipped.
- `screening_tag` (**input changed**): `assignments: [{record_ids, add, remove}]`, so many records can get different
  tags in one all-or-nothing call. `create_missing=false` restricts it to existing tags.
- Fixed: the old tool could create a stray tag in another review when given a record from that review. Records
  outside the review are now refused.

## Schema
New table `review_reading_links` (additive). `reviews.project_id` already existed.

## Tradeoffs
- Sync runs inside the state save, so it is immediate and needs no worker. Cost grows with linked reviews times list
  size per save; fine for one researcher, but a multi-tenant deployment should move it to a queue keyed on changed
  projects. A sync failure is logged and never blocks the save.
- Open review pages do not live-refresh; reopen the review or switch tabs to see newly synced records.
