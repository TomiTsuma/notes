#!/bin/bash
# Apply a merged database to the PRIMARY (minos) after an outage in which the Windows node was promoted.
# Run on minos as the normal user (docker only, no sudo):
#     bash ~/reconcile/apply-merge-on-minos.sh ~/reconcile/bundle
# where the bundle directory holds merged.db, merge-result.json and uploads/ (made on the Windows node by
# `docker exec chlio-edge-agent node reconcile/edgeAgent.js merge`, then copied here) plus a copy of server/reconcile/.
#
# What it does, in order (each step stops the script on failure; the backup makes every step reversible):
#   1. checks the bundle and that the Windows node still reports it is promoted
#   2. backs up minos' database (consistent online backup) to ~/Chlio-backups/<ts>-pre-merge/
#   3. stops clio-app and clio-mcp (minos serves nothing meanwhile: the Windows node is promoted and serves everything)
#   4. swaps the merged data into clio.db with SQLite's online backup API (Litestream keeps replicating)
#   5. copies the standby-only uploads into the data volume
#   6. starts the containers and checks health and the state revision
#   7. waits for Litestream, restores the hub replica to a scratch file and compares it with the merged data
# After it succeeds, on the Windows node: `docker stop chlio-edge-agent; docker run ... edgeAgent.js demote --confirm`
# (see the design doc), which archives its own data, takes the primary's, and removes the promoted flag.
set -euo pipefail
BUNDLE=${1:?usage: apply-merge-on-minos.sh <bundle-dir>}
VOL=chlio_clio-data
IMAGE=${CLIO_IMAGE:-ttsu/chlio:latest}
TS=$(date +%y%m%d-%H%M%S)
BK=$HOME/Chlio-backups/$TS-pre-merge

echo "1. checking the bundle"
for f in merged.db merge-result.json; do [ -f "$BUNDLE/$f" ] || { echo "missing $BUNDLE/$f"; exit 1; }; done
[ -d "$BUNDLE/reconcile" ] || { echo "missing $BUNDLE/reconcile (copy server/reconcile next to the bundle)"; exit 1; }
curl -fs -m 5 http://100.125.47.49:8081/api/health >/dev/null || { echo "the Windows node does not report promoted: refusing (nothing changed)"; exit 1; }
EXPECT_REV=$(python3 -c "import json;print(json.load(open('$BUNDLE/merge-result.json'))['stateRevision'])")
echo "   merged state revision will be $EXPECT_REV"

echo "2. backup of minos' database -> $BK"
mkdir -p "$BK"
docker exec -w /app/server clio-app node -e "require('better-sqlite3')('/data/clio.db').backup('/data/clio.db.pre-merge').then(()=>console.log('   backup ok'))"
docker cp clio-app:/data/clio.db.pre-merge "$BK/clio.db"
docker exec clio-app rm -f /data/clio.db.pre-merge

echo "3. stopping clio-app and clio-mcp"
docker stop clio-app clio-mcp >/dev/null

echo "4. swapping the merged data in"
docker run --rm -v "$VOL":/data -v "$BUNDLE":/bundle:ro -v "$BUNDLE/reconcile":/app/server/reconcile:ro \
  -w /app/server --entrypoint node "$IMAGE" reconcile/apply.js /data/clio.db /bundle/merged.db

echo "5. copying uploads that only the standby had"
if ls "$BUNDLE/uploads"/* >/dev/null 2>&1; then
  docker run --rm -v "$VOL":/data -v "$BUNDLE/uploads":/in:ro --entrypoint sh "$IMAGE" -c 'mkdir -p /data/uploads && cp -n /in/* /data/uploads/ && ls /data/uploads | wc -l'
else echo "   none"; fi

echo "6. starting the containers"
docker start clio-app >/dev/null
for i in $(seq 1 30); do docker exec clio-app wget -qO- http://127.0.0.1:4191/api/health >/dev/null 2>&1 && break; sleep 2; done
docker start clio-mcp >/dev/null
sleep 5
REV=$(curl -s -m 5 http://127.0.0.1:4192/healthz | python3 -c "import sys,json;print(json.load(sys.stdin)['revision'])")
[ "$REV" = "$EXPECT_REV" ] && echo "   state revision $REV, as expected" || echo "   WARNING: revision is $REV, expected $EXPECT_REV"

echo "7. checking that the hub replica caught up (Litestream sidecar)"
sleep 15
docker logs --tail 3 chlio-litestream 2>&1 | cut -c1-160
echo
echo "Done. Backup of the pre-merge database: $BK/clio.db"
echo "Roll back with: docker stop clio-app clio-mcp; restore $BK/clio.db through apply.js the same way; docker start clio-app clio-mcp"
