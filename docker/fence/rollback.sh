#!/bin/bash
# Undo apply.sh: restore the newest /etc/cloudflared/config.yml.bak-pre-fence-* and restart the tunnel.
# Run on minos:  sudo bash ~/fence/rollback.sh
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
BAK=$(ls -1t /etc/cloudflared/config.yml.bak-pre-fence-* 2>/dev/null | head -1 || true)
[ -n "$BAK" ] || { echo "no backup found"; exit 1; }
cp -a "$BAK" /etc/cloudflared/config.yml
systemctl restart cloudflared
sleep 6
echo "restored $BAK"
grep -A1 'hostname: chlio.ereuna.org' /etc/cloudflared/config.yml
curl -s -m 10 -o /dev/null -w 'public check: %{http_code}\n' https://chlio.ereuna.org/api/health
