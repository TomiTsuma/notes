# Edge agent for the standby host: the app image (Node + better-sqlite3 + server/reconcile) plus the Litestream binary,
# which it uses to read the replica on the Azure hub. Build context: the repository root.
#   docker build -f docker/edge-agent/Dockerfile -t chlio-edge-agent:1 --build-arg BASE=chlio-standby:97074fd .
ARG BASE=ttsu/chlio:latest
FROM litestream/litestream@sha256:13ad722125cd60391a24fc762fca52edcfe5b57330f4f16e94af0ea1f8b071fe AS ls

FROM ${BASE}
COPY --from=ls /usr/local/bin/litestream /usr/local/bin/litestream
# overlay the current tooling on top of whatever the base image shipped
COPY server/reconcile /app/server/reconcile
WORKDIR /app/server
CMD ["node", "reconcile/edgeAgent.js", "run"]
