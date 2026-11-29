<p align="center">
  <img src="media/banner.png" alt="gh-maintainer: autonomous maintenance for your repositories, every two hours" width="100%">
</p>

[![CI](https://github.com/pierrejochem/gh-maintainer/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/pierrejochem/gh-maintainer/actions/workflows/ci.yml) [![Release](https://github.com/pierrejochem/gh-maintainer/actions/workflows/release.yml/badge.svg?branch=main)](https://github.com/pierrejochem/gh-maintainer/actions/workflows/release.yml) [![Release](https://img.shields.io/github/v/release/pierrejochem/gh-maintainer?color=0E6670)](https://github.com/pierrejochem/gh-maintainer/releases/latest) [![Docs](https://img.shields.io/badge/docs-pierrejochem.github.io-0E6670.svg)](https://pierrejochem.github.io/gh-maintainer/) [![License: MIT](https://img.shields.io/badge/license-MIT-0E6670.svg)](LICENSE)

**gh-maintainer** is a self-hosted GitHub maintenance bot. It auto-merges green Dependabot pull requests, repairs failing ones with Claude Code, deletes stale branches and runs security scans across all your repositories. It runs as a Kubernetes CronJob every 2 hours and streams its work live to a web widget and a desktop tray app for Linux, macOS and Windows.

**📖 Documentation: [pierrejochem.github.io/gh-maintainer](https://pierrejochem.github.io/gh-maintainer/)**: [quick start](https://pierrejochem.github.io/gh-maintainer/quick-start/), [installation](https://pierrejochem.github.io/gh-maintainer/guides/installation/), [user manual](https://pierrejochem.github.io/gh-maintainer/guides/manual/), [troubleshooting](https://pierrejochem.github.io/gh-maintainer/guides/troubleshooting/).

<p align="center">
  <img src="media/screenshots/widget-dark.png" alt="gh-maintainer web widget showing pending Dependabot approvals, repository status tiles, security finding counts and the live activity feed" width="85%">
</p>

## What it does

| | |
|---|---|
| <img src="media/icons/merge.svg" width="20" height="20" alt=""> **Merges green Dependabot bumps** | Patch and minor bumps with green checks are squash-merged, pinned to the checked head sha. |
| <img src="media/icons/ai-fix.svg" width="20" height="20" alt=""> **Repairs failing Dependabot PRs** | Headless Claude Code tries one fix per PR per 24h, then the PR waits for a human. |
| <img src="media/icons/approval.svg" width="20" height="20" alt=""> **Queues approvals** | Major or unparseable bumps and every AI-fixed PR go to an approval queue. You approve or reject from the widget. |
| <img src="media/icons/branch-prune.svg" width="20" height="20" alt=""> **Deletes stale branches** | Branches older than 90 days with no open PR, or with a merged PR at the tip. Protected names are kept. |
| <img src="media/icons/shield.svg" width="20" height="20" alt=""> **Runs security checks** | GitHub alerts, repo hygiene and a workflow audit on every run. |
| <img src="media/icons/scanner.svg" width="20" height="20" alt=""> **Scans locally** | trivy, gitleaks and osv-scanner, at most once per 24h per repo. |
| <img src="media/icons/alert-critical.svg" width="20" height="20" alt=""> **Raises findings** | Critical and high findings turn the tray red and fire a desktop notification. |
| <img src="media/icons/dry-run.svg" width="20" height="20" alt=""> **Starts in dry run** | Every mutating GitHub call becomes an event until you switch dry run off. |
| <img src="media/icons/widget.svg" width="20" height="20" alt=""> **Web widget** | A compact live view of runs, approvals and findings, served by the status server. |
| <img src="media/icons/tray.svg" width="20" height="20" alt=""> **Desktop tray** | A Tauri tray app with five states: green idle, blue running, amber approvals waiting, red critical or error, grey disconnected. |

## How it works

```mermaid
flowchart LR
  subgraph k8s["Kubernetes namespace gh-maintainer"]
    agent["Agent<br/>CronJob, every 2 h"]
    claude["Claude Code<br/>(headless fixer)"]
    server["Status server<br/>SQLite, SSE"]
  end
  gh[("GitHub API")]
  web["Web widget"]
  tray["Desktop tray<br/>(Tauri)"]

  agent -- "REST: PRs, branches, alerts" --> gh
  agent -- "failing Dependabot PR" --> claude
  claude -- "proposed diff" --> agent
  agent -- "POST /events" --> server
  server -- "/state, /stream (SSE)" --> web
  server -- "/state, /stream (SSE)" --> tray
  web -- "/approve, /reject" --> server
  server -- "merge or comment" --> gh
```

The agent does one pass over your repositories per run and posts every step as an event to the status server. The status server stores events and approvals in SQLite and streams them to the widgets. Approve and reject go through the status server, which re-checks the PR before it merges.

## Safety model

- **Dry run first.** The shipped config has `dryRun: true`. Every mutating GitHub call is replaced by an `action.would_*` event, so you can watch a week of runs before anything changes.
- **No auto-merge of majors or AI fixes.** Only green patch and minor bumps whose commits are all Dependabot's merge on their own. Majors, unparseable bumps and any PR with a non-Dependabot commit wait for a human.
- **Tokens are never shown to Claude.** The agent reads secrets from files, keeps them out of the fixer's environment and out of `.git/config`, and refuses a diff that contains any of its tokens.
- **The fixer never pushes `.github/`.** Workflow changes always need a human, and the GitHub token has no Workflows permission as a second line of defence.

Read the known risks in [docs/RUNBOOK.md §9](docs/RUNBOOK.md#9-known-risks-and-limitations) before you turn the fixer on.

## Quick start

**Download:** the [latest release](https://github.com/pierrejochem/gh-maintainer/releases/latest) has the Kubernetes manifest and the desktop app for Linux (`.deb`, AppImage), macOS (`.dmg`) and Windows (`.msi`, `.exe`). Changes: [CHANGELOG.md](CHANGELOG.md).

Follow the **[quick start](https://pierrejochem.github.io/gh-maintainer/quick-start/)** on the documentation site. Details: [installation](https://pierrejochem.github.io/gh-maintainer/guides/installation/), [desktop app downloads](https://pierrejochem.github.io/gh-maintainer/guides/desktop-app/), [configuration reference](https://pierrejochem.github.io/gh-maintainer/reference/configuration/) and [troubleshooting](https://pierrejochem.github.io/gh-maintainer/guides/troubleshooting/).

The operator runbook stays in the repo: [docs/RUNBOOK.md](docs/RUNBOOK.md). The desktop tray has its own developer guide: [packages/widget-desktop/README.md](packages/widget-desktop/README.md).

## Repo layout

```
packages/
  agent/           the CronJob: Dependabot, branches, security, fixer, scanners
  core/            shared types: config, events, findings, state
  github/          GitHub REST client and the dry-run wrapper
  status-server/   event ingest, SQLite store, SSE stream, approve/reject
  widget-web/      the compact web widget (React, Vite)
  widget-desktop/  Tauri tray app (tray-core in Rust, src-tauri shell)
deploy/            Kubernetes manifests (kustomize: neutral base/, components/, overlays/example to copy)
docker/            Dockerfiles for the agent and the status server
scripts/           image build and sandbox seeding
docs/              runbook
docs-site/         documentation website (Astro Starlight, GitHub Pages)
media/             brand kit: logo, icons, tray icons, palette, screenshots
```

## Development

Requires Node 24 with corepack. The tray-core tests need Rust (stable).

```sh
corepack pnpm install
corepack pnpm test         # vitest, all TypeScript packages
corepack pnpm typecheck    # tsc -b
corepack pnpm lint         # eslint
corepack pnpm test:rust    # cargo test for widget-desktop/tray-core
```

Build the web widget with `corepack pnpm -F @ghm/widget-web build`.

## Brand

Logo, icons, tray icons and colour tokens are in [`media/`](media/README.md).

gh-maintainer is an independent open-source project. It is not affiliated with or endorsed by GitHub.

## Licence

[MIT](LICENSE)
