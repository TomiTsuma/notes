# Failover and failback: how minos and the Windows node stay in step (2026-12-07)

Status: **catch-up, promotion gate and dry-run report are built and rehearsed. The fence on minos and the apply step are designed, not built.**

## Hosts and roles
- **minos** is the primary and the only writer in normal operation. Litestream (sidecar on minos) streams `clio.db` to the Azure hub (`10.78.0.1`, SFTP, user `litestream`).
- **Windows node** is the standby: full stack (`clio-app`, `clio-mcp`), Caddy, a second Cloudflare connector, and the **edge agent** (`server/reconcile/edgeAgent.js`).
- **Azure hub** holds the replica. The Windows node reads it through the read-only user `litestream-ro` (sshd port 2222 on the tailnet address).

## What the edge agent does (every 30 s)
1. Checks minos' `/api/health`. Three failures in a row latch `outageSeen` (cleared only by a successful catch-up).
2. Fingerprints the standby's data against `base.db`, the copy taken at the last catch-up (the common ancestor).
   "Meaningful" excludes what the app rewrites alone: sign-in sessions, login flows, `review_rank`, `api_tokens.last_used_at`, `app_state.updated_at`.
3. Decides (`edgeLogic.js`, pure, unit-tested):

| situation | action |
|---|---|
| no local changes, minos healthy, the hub replica moved (highest `max_txid` from `litestream ltx`) | **catch up**: restore the replica to a scratch file, check integrity, swap it into the live DB with SQLite's online backup API (the app keeps its open connections), record it as the new `base.db` |
| local changes, minos was seen down | **promote**: write `/state/promoted`, stop catching up |
| local changes, minos was never down | **flag stray** (log + status), do NOT promote, do NOT catch up |
| promoted, minos healthy | log "reconcile needed" hourly |

Why a stray write must not promote: the standby is also reachable at its own addresses (`:4191`, the `ts.net` name). A write there while minos is fine would otherwise flip all production traffic to a stale copy.

Caddy reads `/state/promoted`: **while it exists every request is served by the local app**, even if minos is healthy. Without it, Caddy prefers minos and falls back to local only when minos fails its health check.
`GET /__edge/promoted` returns 200 only while promoted (for the fence below).

## Timeline of an outage
1. minos dies. The Windows connector gets all traffic; Caddy finds minos unhealthy and serves locally. State is the last catch-up (at most about 5 minutes behind the hub replica, which is about 1 second behind minos).
2. You work. The first meaningful write promotes the node (about 30 s later).
3. minos returns. Its tunnel connector and app start with **their own, older data**. See the gap below.
4. You run `report` (dry run), review it, then the reconcile (not built yet), then `demote --confirm`.

## The gap that still allows split-brain (needs a one-time change on minos)
minos' own `cloudflared` sends `chlio.ereuna.org` **straight to minos' app** (`http://localhost:4191`), not through the Windows Caddy. After minos is back, Cloudflare will again send requests to minos' connector, so for a while some people reach the stale minos copy and some reach the promoted Windows copy, and writes land on both.

Fix (designed, not applied; needs sudo on minos to edit `/etc/cloudflared/config.yml`):
- Run a Caddy on minos and point the `chlio.ereuna.org` ingress at it.
- Its `reverse_proxy` lists two upstreams with `lb_policy first`: the Windows edge (`<windows-tailnet-ip>:8080`, `health_uri /__edge/promoted`, so it is "healthy" only while promoted) and minos' own app.
  While the Windows node is promoted, minos defers to it; otherwise (not promoted, or the Windows node is down) minos serves itself.
- The Windows edge port 8080 must then be reachable from minos over the tailnet (a portproxy + firewall rule like the one for 4191).
- Until this is done: after a failover in which the node was promoted, **do not let minos' connector come back** (stop `cloudflared.service` on minos before powering it on, or keep it off) until the reconcile has been applied.

## Reconcile (dry run built, apply not built)
`edgeAgent.js report` (or `server/reconcile/cli.js report --base --mine --theirs`) is a three-way comparison (base = last catch-up, mine = standby, theirs = the hub replica, i.e. minos). It writes nothing and lists:
- standby-only rows added, edited, deleted, per table; the synced JSON state item by item (same item rules as `src/utils/stateMerge.ts`);
- **id collisions**: both hosts inserted a row with the same autoincrement id. The standby's row must get a new id, and the report counts every standby row whose foreign key then has to be rewritten (`diff.js` `FOREIGN_KEYS`);
- **conflicts**: both edited the same row differently, or one deleted what the other edited;
- uploaded files that exist only on the standby.

Planned apply (after you approve a report), in this order:
1. Freeze writes on minos (fence above, or stop its app); the standby is the single writer.
2. Take `theirs` = minos' latest data. Build a candidate DB = theirs + the standby's changes: new ids for collisions and rewritten foreign keys; `app_state` merged with the stateMerge rules (both edited: standby wins, as in the browser; deleted vs edited: keep the edit) and `revision` bumped; copy the standby-only uploads to minos.
3. Validate the candidate: `integrity_check`, row counts equal theirs plus carried rows, no UNIQUE violations (`review_criteria(review_id, code)`, `review_tags(review_id, name)`, `review_searches(review_id, file_sha256)`, `review_suggestions(record_id, source)`).
4. Back up minos' DB, stop its containers, replace the DB, start them. Check that Litestream starts a clean generation and the hub replica matches (restore and compare fingerprints).
5. `demote --confirm` on the Windows node: archives its own data (`/state/archive-*.db`), takes the merged minos data, removes `promoted`.
6. Release the fence.

Nothing is deleted on the Windows node before step 5, and step 5 keeps an archive.

## Failure cases
| case | result |
|---|---|
| Windows node reboots / WSL stops | the agent and Caddy stop; `/state/promoted` is on disk and survives; no automatic restart yet (open item) |
| both hosts down | no service; the hub replica is intact |
| write on the standby while minos is up | flagged as stray; nothing promotes; shows in `report` as standby-only changes |
| minos writes after coming back, before the reconcile (the gap above) | the report shows them as primary-only (kept) and as conflicts where both touched a row |
| hub unreachable from the Windows node | catch-up is skipped (error in `status`); the standby keeps its last data |
| minos healthy but its data is older than the hub replica | not expected: the hub is a copy of minos |

## Not built / not verified
- The minos fence, the apply step and the standby's automatic start after a Windows reboot.
- `lastError` / mode are pushed to an Uptime Kuma push monitor only if `KUMA_PUSH_URL` is set; no monitor exists yet.
- The Cloudflare to Windows connector to Caddy path has not carried real traffic; a real outage was not rehearsed (the life cycle was rehearsed on a scratch copy of the data: catch-up, stray, promotion, report, demotion).
- Tables outside the app_state document are compared by row, not by meaning: a screening decision changed on both hosts is reported as a conflict, not auto-resolved.
