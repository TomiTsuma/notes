# Windows standby and second Cloudflare connector (2026-12-07)

## What changed (no application code changed)
- **Windows node (`desktop-rafbm3j`, 100.125.47.49, WSL2 Ubuntu 24.04)** now runs the full Chlio stack (`clio-app` + `clio-mcp`) built from source at `97074fd`
  (`/opt/chlio/notes`, image `chlio-standby:97074fd`, compose project `chlio`, ports on loopback via `docker-compose.override.yml`).
- Data seeded from the Litestream replica on the Azure hub (revision 130 at that time) plus a one-off copy of `/data/uploads` (15 files, 56.6 MB).
- **Access:** `http://100.125.47.49:4191` (Windows portproxy + firewall rule, tailnet range `100.64.0.0/10` only) and
  `https://desktop-rafbm3j.tailaee7b8.ts.net` (`tailscale serve`, tailnet only).
- **Hub:** read-only SFTP user `litestream-ro` (chroot `/srv/litestream`, `internal-sftp -R`) reachable on `100.79.189.104:2222`, a second sshd listener added via
  `/etc/systemd/system/ssh.socket.d/litestream.conf` (bound to the tailnet address, FreeBind). Port 22 on the tailnet address is intercepted by Tailscale SSH, which
  ignores the sshd `Match` chroot rules; that is why a separate port is used.
- **Edge (`/opt/chlio/cloudflared`, compose project `chlio-edge`):** a second `cloudflared` connector for the SAME tunnel as minos (`70cc6598-...`) plus Caddy.
  `chlio.ereuna.org` -> Caddy, which sends requests to minos (`100.79.34.33:4191`) while its `/api/health` is OK and to the local `clio:4191` only when it is not
  (`lb_policy first`, active health checks every 5 s). Response header `X-Served-By` names the upstream. `lyre.ereuna.org` is forwarded straight to minos `:5173`.
  The tunnel credential was copied from minos by the user's sudo, installed root-only (owner uid 65532, mode 600), and the temporary copy on minos was shredded.
- Standby `.env` was copied from minos; `CHLIO_PUBLIC_URL` / `GOOGLE_REDIRECT_URI` are `https://chlio.ereuna.org` (so sign-in works when it serves that host).

## Why a proxy and not a plain second connector
Cloudflare spreads requests over all connectors of a tunnel. A plain replica would send part of the traffic to a second SQLite copy (diverging writes) and would
404 part of the `lyre.ereuna.org` traffic. The proxy keeps minos the single writer while it is healthy.

## Verified
- Caddy: with minos healthy `X-Served-By: 100.79.34.33:4191`; with the first upstream replaced by a dead one, `X-Served-By: clio:4191`.
- Connector registered with Cloudflare (Singapore edge). 40/40 public requests to `chlio.ereuna.org` and to `lyre.ereuna.org` returned 200, all via minos' connector.

## NOT verified / known gaps
- The path Cloudflare -> Windows connector -> Caddy -> local app has not carried real traffic, and real failover (minos down) has not been exercised.
- **No sync back.** The standby is a snapshot. Writes made on it while minos is down are not merged into minos; a later catch-up from the hub would overwrite them.
- MCP clients may need to re-initialise their session after a failover (not tested).
- `google_tokens.json` and `firebase_auth_session.json` were not copied; calendar features on the standby need a reconnect.
- WSL stops when no session is attached; nothing restarts the standby, Caddy or the connector after a Windows reboot.

## Rollback
`cd /opt/chlio/cloudflared && docker compose -p chlio-edge down` (the connector disappears from the tunnel at once; minos is unaffected).
`tailscale serve --https=443 off`; `netsh interface portproxy delete v4tov4 listenaddress=100.125.47.49 listenport=4191`; remove the firewall rule `Chlio standby 4191 (tailnet only)`.
