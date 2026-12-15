#!/bin/bash
# Point minos' cloudflared at the fence (chlio.ereuna.org -> 127.0.0.1:4181 instead of straight to the app on :4191).
# Run on minos:  sudo bash ~/fence/apply.sh
# Backs up the config, validates it, restarts the tunnel, checks the PUBLIC site, and rolls back by itself if the check fails.
set -euo pipefail
CFG=/etc/cloudflared/config.yml
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }

echo "1. fence must answer, from minos' own app, before the tunnel is switched"
OUT=$(curl -s -m 8 -D - -H 'Host: chlio.ereuna.org' http://127.0.0.1:4181/api/health | tr -d '\r')
echo "$OUT" | grep -q '"ok":true' || { echo "fence is not serving the app (is chlio-fence up? docker ps); nothing changed"; exit 1; }

BAK="$CFG.bak-pre-fence-$(date +%y%m%d-%H%M%S)"
cp -a "$CFG" "$BAK"
echo "2. backup: $BAK"

# only the service line right after the chlio hostname; lyre and the catch-all stay as they are
sed -i '/hostname: chlio.ereuna.org/{n;s|service: http://localhost:4191|service: http://127.0.0.1:4181|}' "$CFG"
grep -A1 'hostname: chlio.ereuna.org' "$CFG"
grep -q 'service: http://127.0.0.1:4181' "$CFG" || { echo "the chlio line was not changed (unexpected config); restoring"; cp -a "$BAK" "$CFG"; exit 1; }

echo "3. validate"
if ! cloudflared --config "$CFG" tunnel ingress validate; then echo "config invalid; restoring"; cp -a "$BAK" "$CFG"; exit 1; fi

echo "4. restart the tunnel (the Windows connector carries traffic meanwhile)"
systemctl restart cloudflared
sleep 8

echo "5. public check (5 requests)"
ok=0
for i in 1 2 3 4 5; do
  code=$(curl -s -m 10 -o /dev/null -w '%{http_code}' https://chlio.ereuna.org/api/health || true)
  [ "$code" = "200" ] && ok=$((ok+1))
  sleep 1
done
echo "   $ok/5 returned 200"
if [ "$ok" -lt 5 ]; then
  echo "public check failed: ROLLING BACK"
  cp -a "$BAK" "$CFG"; systemctl restart cloudflared; sleep 6
  curl -s -m 10 -o /dev/null -w 'after rollback: %{http_code}\n' https://chlio.ereuna.org/api/health
  exit 1
fi
echo "done. Rollback any time with: sudo bash ~/fence/rollback.sh"
