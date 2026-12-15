# HA agent image: the app image (Node + better-sqlite3) + the Litestream and rclone binaries + server/ha.
# Build context: the repository root.
#   docker build -f docker/ha/node/Dockerfile -t chlio-ha-agent:1 --build-arg BASE=ttsu/chlio:latest .
ARG BASE=ttsu/chlio:latest
FROM litestream/litestream@sha256:13ad722125cd60391a24fc762fca52edcfe5b57330f4f16e94af0ea1f8b071fe AS ls
FROM rclone/rclone:1.68 AS rc

FROM ${BASE}
COPY --from=ls /usr/local/bin/litestream /usr/local/bin/litestream
COPY --from=rc /usr/local/bin/rclone /usr/local/bin/rclone
COPY server/ha /app/server/ha
COPY server/reconcile/edgeLogic.js /app/server/reconcile/edgeLogic.js
WORKDIR /app/server
CMD ["node", "ha/haAgent.js"]
