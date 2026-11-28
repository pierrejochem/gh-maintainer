# Contributing

## Setup

Requirements: Node 22 with corepack, Rust stable (desktop widget only), Docker (images only).

```sh
corepack enable
pnpm install --frozen-lockfile
```

The desktop app (`packages/widget-desktop/src-tauri`) also needs the GTK/WebKit dev packages; see `.github/workflows/ci.yml` (job `tauri-check`) for the Debian/Ubuntu list.

## Tests

Run these before opening a pull request. CI runs the same checks.

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm test:rust                     # tray-core
pnpm -F @ghm/widget-web build
shellcheck -x scripts/*.sh scripts/lib/*.sh
kubectl kustomize deploy && kubectl kustomize deploy/overlays/ghcr
```

## Commit style

[Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `docs:`, `chore:`, `ci:`, `test:`, `refactor:`, optionally scoped (`fix(status-server): ...`). Keep the subject in the imperative and under about 72 characters, and explain the why in the body. One logical change per commit.

## Workflow changes

This repository does not accept changes under `.github/` (workflows, Dependabot config, templates) from forks without maintainer review. Pull requests from forks run CI with a read-only token and no secrets, and every action must be pinned to a full commit SHA with a `# vX.Y.Z` comment. Expect such changes to be reviewed line by line, or redone by a maintainer.

## Security

Report vulnerabilities privately; see [SECURITY.md](SECURITY.md).
