# syntax=docker/dockerfile:1
# gh-maintainer fix-shell image: per-session pod for manual conflict fixes.
# The entrypoint clones $OWNER/$REPO at $HEAD_REF, starts a merge of $BASE_REF
# and then idles; the status-server terminal bridge execs a login shell in it.
# Build from the repo root:
#   docker build -f docker/fix-shell.Dockerfile -t gh-maintainer/fix-shell:<sha> .

ARG NODE_IMAGE=node:22-slim
FROM ${NODE_IMAGE}

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates nano less \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 10001 fix \
 && useradd --uid 10001 --gid 10001 --home-dir /work/home --no-create-home --shell /bin/bash fix \
 && mkdir -p /work \
 && chown 10001:10001 /work

COPY --chmod=0755 docker/fix-shell-entrypoint.sh /usr/local/bin/fix-shell-entrypoint

ENV HOME=/work/home
USER 10001:10001
WORKDIR /work
ENTRYPOINT ["/usr/local/bin/fix-shell-entrypoint"]
