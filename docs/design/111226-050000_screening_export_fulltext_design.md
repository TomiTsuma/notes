# Screening: export, full text and enrichment (design)

Approved 11 Dec 2026. Source of the requests: friction hit while screening a scoping review over MCP.

## Decisions

| Decision | Choice | Why |
|---|---|---|
| Which records get full text | Claude's list, `keep` + `maybe` | The owner's choice. It does not wait for the human title/abstract pass to finish |
| PRISMA | Counts only the researcher's decisions | Existing invariant: nothing from Claude's list is counted |
| Library / file store | Chlio's own, not Zotero | The Zotero web API does not run "Find Available PDF"; Chlio already has resolver and file code. RIS export covers Zotero |
| Merging duplicates | Claude proposes, the researcher confirms | A merge moves human decisions and changes PRISMA counts |

## Release 1: expose what exists (no network, no new services)

| Piece | Behaviour |
|---|---|
| `screening_export` | One list, one view (`all`, `undecided`, `keep`, `drop`, `maybe`, `keep_or_maybe`, `disagreements`), optional `tag` / `missing_tag`, chosen fields, TSV or RIS. Keyset cursor on record id, so records that change view between calls are neither skipped nor repeated. A response also stops at about 60k characters, because MCP clients truncate large results |
| `screening_suggest` | Optional `tags` per record, written to Claude's list in the same transaction. An unknown tag rejects that record unless `create_missing_tags` is set, to stop near-identical tags piling up |
| `screening_search` | `offset`, limit up to 200, `keep_or_maybe`, `missing_tag` |
| `screening_duplicates` / `screening_propose_duplicates` | Candidate pairs (similar titles; a lower bar when the first author also matches). Proposals appear in the existing "Possible duplicates" panel with Claude's reason |
| `screening_criteria_history` | Every add / edit / removal is logged from this release on. Earlier versions are not reconstructed |

New tables: `review_criteria_log`, `review_dup_proposals`. Both are added to the standby reconcile key map.

## Release 2: full text

- Tools: `screening_fulltext_resolve`, `_attach`, `_get` (by section or page), `_next`, `_decide`.
- Retrieval log per record: `retrieved`, `oa_not_found`, `paywalled`, `ill_requested`, `author_requested`, `unavailable`.
  It feeds "reports not retrieved" in the PRISMA-ScR diagram, for records the researcher kept.
- Claude's full-text decisions are stored apart from its title/abstract decisions.
- Text: Europe PMC JATS XML where it exists (real sections), otherwise PDF.js extraction with heading detection, with
  page ranges as the fallback. GROBID (Lopez 2009) and Docling (arXiv:2408.09869) recover structure better but are too
  heavy for minos next to its other services; either can be added later behind the same extractor function.
- Server-side fetching of a caller-supplied URL must refuse private, loopback, link-local and tailnet (100.64.0.0/10)
  addresses, and re-check after every redirect.
- Open item: check whether the standby replication covers uploaded files, not only the SQLite database.

## Release 3: enrichment

Fill missing DOI, year, venue and language from Crossref and OpenAlex by DOI or title. Blank fields only; record the
source of every filled value.

## Scale

One SQLite file and local files are right for one researcher. Many tenants would need object storage for PDFs, a job
queue for retrieval and extraction, and Postgres. The service functions are the seam for that; nothing here adds it.
