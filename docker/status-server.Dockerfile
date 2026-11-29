# syntax=docker/dockerfile:1
# gh-maintainer status-server image (API + SSE + widget-web static build).
# Build from the repo root:
#   docker build -f docker/status-server.Dockerfile -t gh-maintainer/status-server:<sha> .

ARG NODE_IMAGE=node:22-slim

# ---- build: same base as runtime so better-sqlite3's native addon matches (bookworm, node 22)
FROM ${NODE_IMAGE} AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=true
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json tsconfig.json ./
COPY packages/core/package.json packages/core/
COPY packages/github/package.json packages/github/
COPY packages/status-server/package.json packages/status-server/
COPY packages/widget-web/package.json packages/widget-web/
RUN corepack pnpm install --frozen-lockfile --filter "@ghm/status-server..." --filter "@ghm/widget-web..."
COPY packages/core packages/core
COPY packages/github packages/github
COPY packages/status-server packages/status-server
COPY packages/widget-web packages/widget-web
RUN corepack pnpm --filter "@ghm/status-server..." --filter "@ghm/widget-web..." run build \
 && corepack pnpm --filter @ghm/status-server deploy --prod /out \
 && test -f /out/dist/main.js \
 && test -f packages/widget-web/dist/index.html \
 && cd /out && node -e "new (require('better-sqlite3'))(':memory:').close()"

# ---- runtime
FROM ${NODE_IMAGE}
RUN groupadd -g 10001 ghm \
 && useradd -u 10001 -g 10001 -d /nonexistent -M -s /usr/sbin/nologin ghm \
 && mkdir -p /data \
 && chown 10001:10001 /data
COPY --from=build /out /app
COPY --from=build /src/packages/widget-web/dist /app/public
ENV NODE_ENV=production \
    PORT=8080 \
    DB_PATH=/data/state.db \
    STATIC_DIR=/app/public \
    AGENT_CONFIG_PATH=/config/config.yaml
# Shown by GET /info (widget About view). Set by the Release workflow; last, so
# a new commit does not invalidate the layers above.
ARG GHM_VERSION=dev
ARG GHM_COMMIT=unknown
ENV GHM_VERSION=${GHM_VERSION} GHM_COMMIT=${GHM_COMMIT}
WORKDIR /app
USER 10001
EXPOSE 8080
ENTRYPOINT ["node", "/app/dist/main.js"]
