# Production data import: BiB scoping review (review 1), 2026-12-03

No code change. A one-off script ran against production in a single transaction, after a rehearsal on a copy.

## Done
- Imported the 2026-11-28 exports: Scopus 164, PubMed 326, OpenAlex 652, Europe PMC 49, ACM DL 12 (as a database
  search; reported count not recorded). Queries and run dates attached; **queries not yet confirmed**.
- Logged ChemRxiv as a failed search (HTTP 403, 0 records).
- Removed the 43 records synced from the project reading list (copies originating in Covidence) and repointed the
  sync links to the matching database records. The project stays linked.
- Applied Covidence annotations: 27 tags on 47 records (268 assignments) and 1 note. No decisions existed to carry.

## Result
1,203 identified, 338 duplicates, 865 unique, all undecided.

## Differences from Covidence (also 865)
- Covidence has two rows for DOI 10.1038/s42256-025-01030-w; Chlio merged them.
- Chlio has one record Covidence lacks: OpenAlex, DOI 10.1609/aaai.v40i26.39325.
- The macrocycle paper's preprint (10.1101/2024.11.18.622547) is a separate Europe PMC record with HTML tags in its
  title; check it against the published version (record 123) in the near-duplicate review.

## Known limits
- One tag name was cut to 60 characters ("Out-of-Scope Task (Property Prediction / Representation Lear").
- Tag variants were copied as they were (for example "Small Molecule / Drug-Like" and "Small Molecule / Drug like").
- Europe PMC abstracts may contain HTML tags from the export.
- IEEE export (2026-11-27) not imported: no search metadata, and its column names are not parsed.

## Rollback
Backup and script: minos `~/Chlio-backups/031226-pre-import/` (restore `clio.db` into volume `chlio_clio-data` with
both containers stopped; this also reverts any later app changes).

## Later the same day: Covidence "select" export
- 61 studies marked **keep** (title/abstract stage) from `review_863105_select_csv_20261203134540.csv`; 44 tag
  assignments added, 1 new tag ("Reinforcement Learning"). No Chlio decision was overwritten. 804 remain undecided.
- 8 kept studies had no Covidence tags. Claude tagged them from their abstracts with the existing tags, plus
  **"AI-tagged (check)"** so they can be reviewed (record ids 74, 481, 537, 664, 683, 787, 915, 1238).
- Backup before the keep import: minos `~/Chlio-backups/031226-pre-keep/` (with script and log).
- At the researcher's request Claude dropped 4 records from their abstracts, each with a note saying so:
  80 and 146 (E6, peptides), 279 (E6, DNA origami: nearest code, E6 does not name nucleic acids),
  569 (E5, representation learning for property prediction).
- Covidence irrelevant list (12, pasted by the researcher): 8 more dropped, 4 above confirmed. Covidence showed no
  reasons; Claude assigned codes from abstracts (1236 E3, 73/467/407 E11, 542 E13, 180 E6, 586 E15, 589 E5), noted
  on each record. State now matches Covidence: 61 keep, 12 drop, 792 undecided. Backup `~/Chlio-backups/031226-pre-drop/`.
