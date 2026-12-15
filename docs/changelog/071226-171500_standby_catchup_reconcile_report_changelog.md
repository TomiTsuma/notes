# Standby catch-up agent, promotion gate and dry-run reconcile report (2026-12-07)

## Added (code)
- `server/reconcile/fingerprint.js`: per-table row fingerprints that ignore what the app rewrites by itself (sessions, login flows, `review_rank`, `api_tokens.last_used_at`, `app_state.updated_at`).
- `server/reconcile/diff.js`: three-way row diff (base / standby / primary), autoincrement id collisions with the foreign-key rewrites they imply, conflicts, and an item-level diff of the synced JSON state.
- `server/reconcile/report.js` + `cli.js`: the dry-run report (Markdown or JSON). Read-only.
- `server/reconcile/edgeLogic.js`: `decide()` (pure) and `applySnapshot()` (swaps a restored snapshot into a live database through SQLite's online backup API, so open connections stay valid).
- `server/reconcile/edgeAgent.js`: the loop (`run`), `status`, `report`, `demote --confirm`.
- `docker/edge-agent/Dockerfile`; `Dockerfile` now also copies `server/reconcile`.
- Tests: `server/test/reconcile.test.js` (8) and `server/test/edgeLogic.test.js` (5), all passing in the app image.

## Deployed on the Windows node (`/opt/chlio/cloudflared`, project `chlio-edge`)
- New service `chlio-edge-agent` (image `chlio-edge-agent:1`, root with only DAC_OVERRIDE, 256 MB). State in `/opt/chlio/cloudflared/state`.
- Caddy: `/state:ro` mounted; `@promoted file /state/promoted` sends everything to the local app while the flag exists; `/__edge/promoted` returns 200/404. Backups: `Caddyfile.bak-pre-gate`, `docker-compose.yml.bak-pre-gate`.
- First real catch-up: the standby went from revision 130 to 131 with the app running; `clio-app`/`clio-mcp` stayed healthy.

## Bugs found by rehearsal (fixed before deploy)
- First start recorded the hub's current position as the baseline although the data on disk was older, so the agent would never have caught up. The first baseline now has no position.
- Litestream's `ltx` listing changes when the hub compacts; the marker is now the highest `max_txid`, not a hash of the listing.

## Verified
- Rehearsal on a scratch copy of the data (own volume and state dir): catch-up 130 -> 131; a write with minos healthy flagged as stray and not promoted; minos "down" + write promoted and created the flag; `report` listed exactly the 2 local rows; with minos back the node stayed promoted and logged "action needed"; `demote --confirm` archived all 3 local rows and restored the primary's data (1 row), removed the flag.
- Gate on a throwaway Caddy: follower -> minos; flag present -> local although minos is healthy; flag removed -> minos.

## Not done
- Fence on minos (its connector bypasses the Windows Caddy; see the design doc), the apply step, a Kuma push monitor, automatic restart after a Windows reboot.

## Rollback
`cd /opt/chlio/cloudflared && cp Caddyfile.bak-pre-gate Caddyfile && cp docker-compose.yml.bak-pre-gate docker-compose.yml && docker compose -p chlio-edge up -d --remove-orphans && rm -rf state`.
