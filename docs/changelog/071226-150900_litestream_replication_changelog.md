# Litestream replication of the Chlio database to the Azure hub (2026-12-07)

## What changed
Continuous off-host replication of `clio.db` (SQLite, WAL) from minos to the Azure `wg-hub` VM over SFTP.
No application code changed and `~/Chlio/docker-compose.yml` on minos was not touched.

## Why
Phase 0 of the Chlio failover plan. Before this, no off-site copy of `clio.db` existed and the homelab had been fully
offline for 10h+ on 2026-12-07. Chosen target: SFTP on the Azure hub (the user's decision); Syncthing was rejected for
the live DB (whole-file sync of a WAL database can deliver torn files and turns two-way edits into
`.sync-conflict` copies).

## Pieces
| Where | What |
|---|---|
| Azure `wg-hub` (`10.78.0.1`, tailnet `100.79.189.104`) | User `litestream` (shell `nologin`), SFTP only, chrooted to `/srv/litestream`, key auth only. Drop-in `/etc/ssh/sshd_config.d/70-litestream.conf` (validated with `sshd -t`, applied with `systemctl reload ssh`). Replica data: `/srv/litestream/data/chlio` (about 11 MB at start). |
| minos `~/litestream/` | `docker-compose.yml` + `litestream.yml` + `id_litestream` (dedicated ed25519 key, mode 600) + `known_hosts`. Container `chlio-litestream`, image `litestream/litestream:latest` (v0.5.19, sha256:13ad7221...), shares volume `chlio_clio-data`, 256 MB limit, `user: 0:0`, `cap_drop: ALL` + `cap_add: DAC_OVERRIDE`. |
| Transport | minos reaches the hub through the WireGuard `wgaz` network (`10.78.0.1:22`), not the tailnet address, because Tailscale SSH intercepts port 22 there. |

## Gotchas hit
- The image defaults to user `nonroot`; the app owns `clio.db` as root, so the sidecar runs as root with only `DAC_OVERRIDE` (to read the 600 key owned by the host user).
- Litestream's SFTP `host-key` must be the key type Go's client negotiates: **ECDSA** (`ecdsa-sha2-nistp256`), not ED25519. An ED25519 pin gives `ssh: host key mismatch`. The pinned key was checked against the hub's own `/etc/ssh/ssh_host_ecdsa_key.pub`.

## Verified
- Restore from the hub into a scratch directory on minos: `integrity_check = ok`, and all 27 tables have the same row counts as the live DB.
- App unaffected: `clio-app`/`clio-mcp` healthy, public `/api/health` 200. Sidecar uses about 13 MB RAM and about 0.1% CPU.
- Hub: load 0.2, 535 MB of 887 MB available, 56 GB disk free, before and after.

## NOT covered / follow-ups
- `/data/uploads` (15 files, 56.6 MB) and `/data/google_tokens.json`, `firebase_auth_session.json` are not in the SQLite file and are not replicated.
- The replica lives on one disk of one cheap VM (no snapshots). Azure Blob or R2 would be a stronger target.
- The retention/snapshot settings are Litestream defaults. Not tested: a long outage of the hub, then catch-up.
- `litestream:latest` is not pinned in compose; pin the digest before relying on it.

## Rollback
`cd ~/litestream && docker compose down`. DB backup taken first: `~/Chlio-backups/071226-pre-litestream/clio.db`.
Hub: `userdel -r litestream`, remove the drop-in, `systemctl reload ssh`, `rm -r /srv/litestream`.
