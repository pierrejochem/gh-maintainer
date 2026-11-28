# syntax=docker/dockerfile:1
# gh-maintainer agent image (microk8s CronJob). Build from the repo root:
#   docker build -f docker/agent.Dockerfile -t gh-maintainer/agent:<sha> .
# Scanner binaries are linux/amd64 only (checksums below are for amd64 assets).

ARG NODE_IMAGE=node:22-slim

# ---- build: compile @ghm/agent and its workspace deps, then deploy prod deps only
FROM ${NODE_IMAGE} AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=true
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json tsconfig.json ./
COPY packages/core/package.json packages/core/
COPY packages/github/package.json packages/github/
COPY packages/agent/package.json packages/agent/
RUN corepack pnpm install --frozen-lockfile --filter "@ghm/agent..."
COPY packages/core packages/core
COPY packages/github packages/github
COPY packages/agent packages/agent
RUN corepack pnpm --filter "@ghm/agent..." run build \
 && corepack pnpm --filter @ghm/agent deploy --prod /out \
 && test -f /out/dist/main.js

# ---- tools: download pinned scanner release binaries and verify sha256
FROM ${NODE_IMAGE} AS tools
ARG TRIVY_VERSION=0.76.2
ARG TRIVY_SHA256=bc0fc726e017b8927a62b2d3531d7a84ee01769daf5c99ed866dced54089fdbf
ARG GITLEAKS_VERSION=8.30.1
ARG GITLEAKS_SHA256=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
ARG OSV_SCANNER_VERSION=1.9.2
ARG OSV_SCANNER_SHA256=d6af4b67fa5de658598bd2d445efb99e90d1734b3146962418719c4350ecb74b
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /dl
RUN set -eu \
 && curl -fsSLo trivy.tgz "https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}/trivy_${TRIVY_VERSION}_Linux-64bit.tar.gz" \
 && echo "${TRIVY_SHA256}  trivy.tgz" | sha256sum -c - \
 && curl -fsSLo gitleaks.tgz "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz" \
 && echo "${GITLEAKS_SHA256}  gitleaks.tgz" | sha256sum -c - \
 && curl -fsSLo osv-scanner "https://github.com/google/osv-scanner/releases/download/v${OSV_SCANNER_VERSION}/osv-scanner_linux_amd64" \
 && echo "${OSV_SCANNER_SHA256}  osv-scanner" | sha256sum -c - \
 && mkdir -p /out \
 && tar -xzf trivy.tgz -C /out trivy \
 && tar -xzf gitleaks.tgz -C /out gitleaks \
 && install -m 0755 osv-scanner /out/osv-scanner \
 && chmod 0755 /out/trivy /out/gitleaks

# ---- runtime
FROM ${NODE_IMAGE}
ARG CLAUDE_CODE_VERSION=2.1.332
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && npm cache clean --force \
 && groupadd -g 10001 ghm \
 && useradd -u 10001 -g 10001 -d /work/home -M -s /usr/sbin/nologin ghm
COPY --from=tools /out/ /usr/local/bin/
COPY --from=build /out /app
# Read-only rootfs in the pod: everything writable lives under /work (emptyDir).
ENV NODE_ENV=production \
    HOME=/work/home \
    TRIVY_CACHE_DIR=/work/trivy-cache \
    DISABLE_AUTOUPDATER=1
WORKDIR /app
USER 10001
ENTRYPOINT ["node", "/app/dist/main.js"]
