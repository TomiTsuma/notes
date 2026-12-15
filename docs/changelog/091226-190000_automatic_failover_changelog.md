# Automatic failover (hub lease + Litestream) - 09/12/26

Status: built and validated on scratch stacks only. Production still runs the old arrangement.

## Added
* `docker/ha/lease-server/` - stdlib Python lease service (acquire/release/status, heartbeats, replica info + bundle). 24 tests. Deployed to the hub as systemd unit `chlio-lease` (10.78.0.1:7480 and the Tailscale address).
* `server/ha/` - `haCore.js` (state machine), `leaseClient.js`, `drivers.js` (Litestream, rclone, restore), `haAgent.js` (entrypoint, /leader and /status).
* `docker/ha/node/` - Dockerfile, Caddyfile, compose, `.env.example` for the agent + Caddy front door on each node.
* Tests: `server/test/ha.sim.test.js` (simulator, chaos seeds), `ha.promote.test.js`, `ha.monitor.test.js`.
* Windows scheduled task `Chlio WSL keepalive` (S4U, no stored password) so WSL and Docker survive without a logged-in session.

## Unchanged
Old `edgeAgent.js`, `fence/`, `reconcile/` remain as manual break-glass tooling.

## Reconcile (earlier today)
Windows-side changes were merged into minos (checksum verified), backups in `~/Chlio-backups/091226-pre-reconcile/`, Windows demoted to follower.

## Not done yet
Production cutover (minos app port 4191 -> 4190 with Caddy on 4191; Windows edge replaced), a production failover rehearsal, and the Windows keepalive reboot test.
