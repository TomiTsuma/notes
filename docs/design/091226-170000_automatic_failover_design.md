# Automatic failover for Chlio (minos <-> Windows node), no paid services

Status: design, 2026-12-09. Replaces the manual promote / reconcile / demote flow of `071226-170000_failover_reconcile_design.md`
(that code stays in the repo as a manual break-glass tool; it is no longer started).

## Why the old design was not enough
SQLite takes writes on one host only. The old design let the Windows node *promote itself* when minos looked down, then
needed a person to merge and demote. On 2026-12-08/09 that left two diverged databases (see
`091226-*_manual_reconcile_changelog.md`). The cause was structural: nothing guaranteed that only one node could write.

## Goal
No supervision, as little visible downtime as possible, nothing to pay for.
Honest limits of a two-node SQLite design: a leader crash costs a blip of roughly 15-40 s (masked for most requests, see
"Caddy holds requests"), and writes from the last ~1 s before a hard crash may be lost. Real zero downtime would need a
database that accepts writes on both nodes (Postgres + Patroni), which also needs a third voter and a rewrite of the
synchronous `better-sqlite3` data layer. Not worth it.

## Components
```
        Cloudflare tunnel 70cc6598  (connectors on BOTH nodes; Cloudflare spreads traffic over them)
              |                                         |
         minos: Caddy :4191                      windows: Caddy :4191
           is_leader flag?                         is_leader flag?
          yes -> local app                        yes -> local app
          no  -> peer Caddy :8081 (health-checked, requests held up to 45 s while there is no leader)
              \_____________ hub (Azure wg-hub) ______________/
                 lease server :7480  +  SFTP replica (Litestream) + SFTP file mirror (rclone)
```
* **Lease server** (hub, `docker/ha/lease-server/lease_server.py`, Python standard library, systemd). One lease named
  `chlio`. `acquire` is also `renew`. Holder, epoch and ttl are persisted; after a hub restart the holder keeps the lease for
  one more full ttl, so a restart can never make two leaders. Expiry uses the server's monotonic clock only.
* **HA agent** (one container per node, `server/ha/`). Holds no docker socket. Does four things:
  1. lease: acquire / renew every 3 s (ttl 20 s);
  2. replication while leader: runs `litestream replicate` as a child process (so a stale node can never replicate by accident,
     which the old always-on sidecar could);
  3. file mirror: `/data/uploads` and the token json files, pushed to the hub with rclone by the leader, pulled by the follower;
  4. routing flag: writes `/state/is_leader`, which Caddy reads.
* **Caddy** (one per node, same Caddyfile). Leader: serve the local app. Follower: proxy to the peer's `:8081`, which answers
  only while it is the leader (`/__leader`), and hold requests for up to 45 s while no leader exists.

## Safety argument (why there is never more than one writer)
Let `s` be the moment the leader *sent* its last successful renew. The server sets expiry >= `s + ttl` (it received it later).
The leader fences itself (removes the flag, kills the replicator) at `s + fence` with `fence = 12 s < ttl = 20 s`. Another node can
only acquire after the server's expiry, i.e. after `s + 20 s`. The 8 s margin pays for the fence action and for clock-rate error
(not clock offset: only durations are compared, each on one machine's own monotonic clock).
If the leader cannot reach the hub it therefore stops serving after 12 s: a hub outage means no writes. This is the price of
having a safe tie-breaker. Reads are not available either, because Caddy only routes to the leader.

## Promotion (follower acquires the lease)
1. force a catch-up: restore the hub replica to a scratch file, `integrity_check`, apply it into the live DB with the SQLite backup
   API (`applySnapshot`, proven in the old agent; the app keeps running and warm);
2. pull the mirrored files;
3. renew once more (the lease must still be ours), start `litestream replicate`, write the flag.
Any failure: release the lease, back off 30 s, stay follower. We never serve data we could not confirm.
Exception: `resumed` (the server says we already held an unexpired lease, e.g. the agent restarted): the local DB is
authoritative, nobody else could have written, so no catch-up.

## Demotion
* lost lease or hub unreachable for `fence` seconds: remove flag, SIGKILL the replicator (hard fence);
* SIGTERM (planned restart): remove flag, wait 2 s, SIGTERM litestream (it does a final sync), push files, release (graceful
  hand-over, peer promotes within one tick);
* a node that returns after being fenced or after a restart is a follower with `needsFullCatchup`: its local DB is archived
  (last 5 kept) and replaced from the replica before anything else.
* failback: the non-preferred leader (Windows) hands the lease back to the preferred node (minos) when minos reports
  `ready` and the Windows leader has led for >= 5 minutes. Windows is a work laptop; minos is the home.

## Known limits
* hub down => outage (see above). The hub is one small Azure VM; its monitor should alert.
* up to ~1 s of acknowledged writes can be lost on a hard crash of the leader (Litestream is asynchronous).
* file mirror is eventually consistent (every 10 s); an upload that landed in the last seconds may be missing after a crash.
* the lease protects the SQLite file and uploads. External side effects (Jira, Google Calendar writes) are not rolled back.

## Test plan
1. Lease server unit tests (expiry, epoch, resumed, restart grace, auth).
2. Agent state machine under a simulator (fake clock, partitions, crashes, slow hub): invariant "never two flags at once, ever".
3. Scratch deployment on both real nodes (separate volumes, ports, hub paths, lease name `chlio-test`): kill the leader,
   partition it from the hub, restart agents, graceful handover, failback.
4. Production cutover with rollback tags; one planned failover rehearsal at a time the owner picks.

## Addendum 091226 (as built and validated on scratch)

These points supersede the text above where they differ.

* **Routing is HTTP, not a flag file.** Each agent serves `/leader` on :9100 (200 only while `isServing()`, 503 otherwise) and `/status`.
  Caddy health-checks `/leader`, uses `lb_policy first` over `127.0.0.1:APP_PORT` then `PEER:APP_PORT`, and `lb_try_duration 45s`, which
  holds a request during the failover instead of failing it.
* **Per-epoch replica directories** (`<replicaBase>/e<epoch>`). A frozen old leader that wakes up can only write into its own, stale epoch, so
  it can never overwrite the new leader's replica. Followers and the hub bundle use the newest epoch that has .ltx files.
* **Hub-side bundle.** The lease server exposes `GET /v1/replica/<name>` (epoch, txid) and `/bundle` (tar of `ltx/`). A node catches up by
  downloading the bundle and restoring locally, so promotion takes seconds instead of a slow SFTP walk over a 190 ms link.
* **Lease renewal during promotion** (`withRenewal`): slow promotion steps keep renewing; a definitive refusal aborts, hub hiccups are retried.
* **Fresh Litestream bookkeeping on a new epoch.** A non-resumed promotion deletes `/data/.clio.db-litestream`; otherwise Litestream silently
  stops replicating into the new directory (observed, then fixed).
* **Stall monitor.** Every 15 s the leader compares local max txid with the hub's; if behind for more than 45 s it restarts Litestream.
* **Planned handover order:** stop serving, 1 s settle, graceful Litestream stop (8 s cap), release the lease, then push files in the background.
  Measured: lease released about 1.2 s after SIGTERM.
* **App-down handover:** if the local app is unhealthy for 15 s the leader hands the lease to the peer.

### Scratch results (minos <-> windows, hub lease `chlio-test`)
| Scenario | Result |
|---|---|
| Hard kill / planned restart / app stopped | Peer promoted, 0 client errors; one request held 3 to 26 s |
| Frozen leader (`docker pause`), then unpause | Peer took over; the zombie fenced itself, no writes landed in its epoch |
| Leader cut off from hub for 40 s | Never two leaders (0 overlapping samples); gap up to 17 s with no leader |
| Replication after promotion | Independent restore from the hub equals leader rows (47, 54, 59), integrity ok |
| Automatic failback to preferred node | Works |
| Continuous client over all tests | 1399 requests, 0 errors, 12 held (max 26 s) |

Known limits: hub down means writes stop; up to about 11.5 s of writes can be lost if a leader is partitioned from the hub; up to about 1 s
on a hard crash.
