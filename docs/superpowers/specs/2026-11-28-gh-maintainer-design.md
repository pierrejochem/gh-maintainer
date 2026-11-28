# gh-maintainer — Design Spec

Date: 2026-11-28
Status: Approved design, pending spec review

## 1. Purpose

An autonomous maintenance agent for the GitHub account `pierrejochem`. It keeps
repositories healthy without manual effort:

- Handles Dependabot PRs: merges green ones, repairs failing ones.
- Deletes stale branches.
- Surfaces security problems.
- Shows its work live in a small widget (web and desktop).

Single user. Runs on the home microk8s cluster. LAN only.

### Success criteria

1. Green Dependabot patch/minor PRs merge without human action within one run interval (2h).
2. Failing Dependabot PRs receive an AI fix commit and appear in the approval queue.
3. Stale branches matching the policy are deleted; protected/default/`release/*` never are.
4. All four security check groups produce findings visible in the widget, grouped by severity.
5. The widget reflects agent actions within 2 seconds of them happening.
6. One repo failing never aborts the run for other repos.

### Non-goals

- Multi-user, multi-tenant, or org-wide operation.
- Auto-enabling security settings (report only).
- Handling non-Dependabot PRs.
- Internet exposure of the status server.

## 2. Scope

- Repos: all non-archived, non-fork repos owned by `pierrejochem` (currently 35).
- Include/exclude lists in config override the default set.

## 3. Architecture

TypeScript monorepo (pnpm workspaces):

```
gh-maintainer/
  packages/
    core/            shared types: Event, Finding, ApprovalItem, config schema (zod)
    agent/           CronJob entrypoint
    status-server/   Fastify + SQLite + SSE
    widget-web/      React + Vite
    widget-desktop/  Tauri shell around widget-web build
  deploy/            k8s manifests (kustomize)
  docker/            Dockerfiles: agent, status-server (serves widget-web static build)
```

Data flow:

```
CronJob pod (agent) --POST /events--> status-server --SSE /stream--> widget-web / widget-desktop
                                           |  ^
                                    SQLite PVC  POST /approve/:id (from widget)
                                           |
                                      GitHub API (merge on approval)
```

## 4. Components

### 4.1 agent (CronJob)

Schedule `0 */2 * * *`, `concurrencyPolicy: Forbid`, `activeDeadlineSeconds: 5400`.

Run loop: emit `run.started` → for each repo, run the three modules in order
inside a try/catch → emit `repo.done` or `repo.error` → emit `run.finished` with totals.

Modules are pure policy functions plus thin GitHub adapters, so policy is
testable without network.

#### Dependabot module

For each open PR authored by `dependabot[bot]`:

| State | Update type | Action |
|---|---|---|
| Checks green, mergeable | patch / minor | Squash-merge. Emit `pr.merged`. |
| Checks green, mergeable | major | Emit `approval.requested` (reason `major`). |
| Checks pending | any | Skip. Emit `pr.pending`. |
| Checks failed | any | Run fixer (below). |
| Merge conflict | any | Comment `@dependabot rebase`. Emit `pr.rebase_requested`. |

Update type comes from the `dependabot/fetch-metadata` semantics: parse the PR
title/body `from X to Y` and compare semver. Unparseable → treat as `major`.

Fixer:

1. Skip if a fix was attempted for this PR in the last 24h (tracked in status-server).
2. Shallow-clone the PR head branch into an emptyDir.
3. Download failed job logs (last 300 lines per failed job).
4. Run Claude Code headless:
   `claude -p "<prompt>" --permission-mode acceptEdits --max-turns 40`,
   with a 15-minute timeout. The prompt has the failing logs and the bump details, and tells Claude to make the
   minimal change so CI passes and not to touch unrelated code.
5. If the working tree changed: commit as `gh-maintainer[bot] <noreply>` with message
   `fix: adapt to <dep> <version>`, push to the Dependabot branch.
6. Emit `pr.fix_pushed` and `approval.requested` (reason `ai-fix`). Never auto-merge AI-fixed PRs.
7. On no change or timeout: emit `pr.fix_failed` with Claude's final summary.

#### Branch module

Delete a branch when all of these hold:

- It is not the default branch, not protected, and does not match `release/*`, `main`, `master`, `develop`.
- And either: its PR was merged, or (last commit > 90 days old and no open PR uses it).

Each deletion emits `branch.deleted` with the head SHA so it can be restored manually
(`git push origin <sha>:refs/heads/<name>`).

#### Security module

| Group | Source | Output |
|---|---|---|
| GitHub alerts | REST: dependabot/alerts, code-scanning/alerts, secret-scanning/alerts (open only) | Finding per alert. 403/404 on disabled features → hygiene finding instead. |
| Repo hygiene | Branch protection on default branch, `.github/dependabot.yml`, secret scanning enabled, `SECURITY.md` present | Finding per missing item, severity `low`/`medium`. Report only. |
| Workflow audit | Parse `.github/workflows/*.yml` | Findings: action not pinned to SHA (`low`), `pull_request_target` with checkout of PR head (`high`), `permissions` missing or `write-all` (`medium`). |
| Local scanners | Fresh shallow clone of default branch | `trivy fs --scanners vuln,misconfig`, `gitleaks detect --no-git`, `osv-scanner -r`. Parse JSON outputs into findings. |

Findings have a stable ID `sha1(repo + source + rule + location)`. Findings already known are not re-emitted. Findings gone in this run are marked resolved.

Local scanners run at most once per 24h per repo (the heavy part).

### 4.2 status-server (Deployment)

Fastify, single replica, SQLite (`better-sqlite3`) on a 1Gi hostpath PVC.

Tables: `events`, `runs`, `repos` (last status), `findings`, `approvals`, `fix_attempts`.

API:

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/events` | Bearer `EVENT_TOKEN` | Agent pushes events (batch allowed). |
| GET | `/state` | ingress basic auth | Snapshot: current run, repos, open approvals, open findings. |
| GET | `/stream` | ingress basic auth | SSE stream of events. `Last-Event-ID` replay. |
| POST | `/approve/:id` | ingress basic auth | Merge the PR (re-checks green first). |
| POST | `/reject/:id` | ingress basic auth | Close approval, leave PR open, comment reason. |
| GET | `/fix-attempts/:repo/:pr` | Bearer `EVENT_TOKEN` | Agent checks the 24h fix rate limit. |
| GET | `/` | ingress basic auth | Serves the widget-web static build. |

Retention: events older than 30 days are deleted at startup and daily.

### 4.3 widget-web (React)

A compact layout that fits a 420×640 window:

- Header: agent state (idle / running repo X of N / error), next run time, DRY-RUN badge.
- Approval queue: PR title, reason (`major`/`ai-fix`), diff link, Approve / Reject.
- Repo tiles: grid with colour per repo (green / amber pending / red failing / grey skipped).
- Security: counts by severity; expand to list.
- Activity feed: the latest 100 events, live.

Uses `EventSource` with auto-reconnect. On reconnect, it reloads `/state` before it resumes the stream.

### 4.4 widget-desktop (Tauri)

- Loads the status-server URL in a webview. The URL is set on first launch and stored in app config.
- Tray icon colour: green idle / blue running / amber approvals waiting / red critical finding or run error.
- Native notification on `approval.requested` and on `finding.new` with severity `critical`/`high`.
- Always-on-top toggle. The window closes to the tray.

## 5. Configuration

`config.yaml` from a ConfigMap, validated by zod:

```yaml
owner: pierrejochem
dryRun: true
repos: { include: [], exclude: [] }
dependabot: { autoMergeTypes: [patch, minor], mergeMethod: squash }
branches: { staleDays: 90, keep: [main, master, develop, "release/*"] }
fixer: { timeoutMinutes: 15, maxTurns: 40, cooldownHours: 24 }
security: { localScanIntervalHours: 24 }
```

When `dryRun: true`, all mutating GitHub calls are replaced by `action.would_*` events. The approve endpoint keeps working, so you can test it by hand.

## 6. Secrets (k8s Secret `gh-maintainer`)

- `GITHUB_TOKEN`: fine-grained PAT, all repos of the owner. Permissions: Contents RW, Pull requests RW,
  Administration R, Actions R, Dependabot alerts R, Code scanning alerts R, Secret scanning alerts R,
  Metadata R, Workflows RW (needed to push fixes that touch workflow files).
- `CLAUDE_CODE_OAUTH_TOKEN`: from `claude setup-token`.
- `EVENT_TOKEN`: random 32 bytes.
- Ingress basic-auth secret `gh-maintainer-auth` (htpasswd).

## 7. Deployment

- Namespace `gh-maintainer`.
- Images are built locally with Docker and imported via `microk8s ctr image import`, with `imagePullPolicy: Never`.
- Agent image: node:22-slim, git, `@anthropic-ai/claude-code`, trivy, gitleaks, osv-scanner.
- Ingress host `gh-maintainer.lan`. TLS via cert-manager self-signed issuer.
- NetworkPolicy: only the agent pods may reach the status-server on `/events`. Ingress handles the rest.
- Pods run as non-root with a read-only root filesystem. Work happens in an emptyDir at `/work`.

Prerequisite: the local kubeconfig currently fails TLS verification. Run `microk8s config > ~/.kube/config` before deploying.

## 8. Error handling

- Per-repo try/catch. Errors emit `repo.error` with the message and continue.
- GitHub rate limit: when `x-ratelimit-remaining < 100`, stop processing new repos, emit `run.rate_limited`, and pick up next run.
- Secondary rate limits (403 with `retry-after`): honour the delay once, then skip the repo.
- Claude fixer: timeout or non-zero exit → `pr.fix_failed`. The PR is left untouched.
- If the status server is unreachable, the agent buffers events in memory and retries 3 times with backoff. After that it logs to stdout and keeps running. Maintenance never depends on the widget.
- Approve endpoint re-checks PR mergeability and check status before merging. On failure it returns 409 with the reason.

## 9. Testing

- `core`: zod schema tests.
- `agent`: unit tests for the policy functions (merge decision table, semver classification, branch deletion rules, workflow audit rules, finding ID/dedup) against fixture JSON. Octokit is mocked at the adapter boundary.
- `status-server`: API tests with an in-memory SQLite (events ingest, SSE replay, approve flow with mocked GitHub).
- `widget-web`: component tests for the approval queue and the reducer that applies events to state.
- End-to-end: dry run against a sandbox repo `gh-maintainer-sandbox` that holds a seeded stale branch, a vulnerable dependency, an unpinned action and a deliberately failing Dependabot-style PR.

## 10. Rollout

1. Deploy with `dryRun: true`. Run for one week and review `action.would_*` events in the widget.
2. Flip `dryRun: false`.
3. Install the desktop widget.
