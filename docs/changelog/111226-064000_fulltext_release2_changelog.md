# Screening release 2: full-text retrieval and screening

11 Dec 2026. Design: `docs/design/111226-050000_screening_export_fulltext_design.md`.

## What changed

| Change | Where |
|---|---|
| MCP: `screening_fulltext_resolve`, `_attach`, `_get`, `_next`, `_suggest` | `server/mcp/screening.js` |
| Bulk run: `node server/cli.js fulltext retrieve <review_id> [--limit N] [--retry-failed]` | `server/cli.js` |
| Open-copy lookup (OpenAlex, Europe PMC, Semantic Scholar, arXiv) | `server/screening/fulltext/resolve.js` |
| Guarded downloader: public addresses only, standard ports, size and time limits | `server/screening/fulltext/net.js` |
| Text: Europe PMC XML sections, or PDF pages with detected headings | `server/screening/fulltext/extract.js` |
| Retrieval log, reading by section or page, Claude's full-text decisions | `server/screening/fulltext/service.js` |
| "Reports not retrieved" box in the PRISMA-ScR diagram | `server/screening/report.js` |
| Export columns `fulltext_status`, `claude_fulltext_decision` | `server/screening/export.js` |
| Full-text panel shows what was retrieved and links to it | `src/components/Reviews/Screening.tsx` |
| New tables `review_fulltext`, `review_ft_suggestions` | `server/schema.js` |
| New dependency `unpdf ~1.6.2` (MIT, PDF.js). Pinned: 3.x needs Node 22, the image is Node 20 | `server/package.json` |

The design called the decision tool `_decide`; it is `screening_fulltext_suggest`, because Claude only ever suggests.

## Behaviour worth knowing

- The retrieval set is Claude's `keep` and `maybe`. PRISMA counts a failed retrieval only for records the researcher kept.
- `ill_requested`, `author_requested` and `unavailable` are never overwritten by an automatic run.
- A downloaded PDF is used only if the record's title appears in it. A URL attached on purpose is kept with a warning.
- If no index answers, nothing is logged, so the next run tries again.
- Text is stored in SQLite (replicated to the standby). PDFs are files under `/data/uploads`, which are **not**
  replicated by the live Litestream setup; they can be fetched again.

## Limits

- Open copies only. Paywalled papers, and publishers that refuse automated download, need a manual upload: upload the
  PDF in Chlio and link it in the Full text stage (that stage lists the researcher's keeps only).
- PDF headings are guessed. `screening_fulltext_get` always returns the outline so a wrong label is visible.
- Scanned PDFs have no text and are rejected (no OCR).
- The screening tool schema is now under 7,200 tokens (was 5,500).
- The lookup code is separate from the older resolver in `server/index.js` (paper import), which was left alone.

## Verified

- 210 server tests: 208 pass, 2 skipped, 0 fail. `tsc` clean.
- Real retrieval on 20 records against a throwaway database copy: 12 retrieved, 8 logged as not available, about
  7 s per record, peak 183 MB.

## Alternatives not taken

GROBID (Lopez, ECDL 2009) and Docling (arXiv:2408.09869) recover document structure better than line heuristics, at
several GB of memory. Either can replace `extract.js`'s PDF path; stored page text would need re-extraction from the PDFs.
