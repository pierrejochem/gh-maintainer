---
title: Events and API reference
description: "gh-maintainer event stream reference: every event type and its data fields, the /events ingest API, the /state snapshot, SSE stream, approve and reject."
---

Everything gh-maintainer does is recorded as an **event**. The agent posts events to the status server, which stores them in SQLite, applies their effect (runs, repositories, findings, approvals) and streams them to the widget and the desktop app. This page lists every event type and every HTTP route.

## Event envelope

Every event has the same envelope:

```json
{
  "id": 4211,
  "runId": "2026-11-29T10:00:03.512Z",
  "ts": "2026-11-29T10:04:17.090Z",
  "type": "pr.merged",
  "repo": "website",
  "data": { "pr": 42, "title": "Bump lodash from 4.17.20 to 4.17.21" }
}
```

| Field | Type | Meaning |
|---|---|---|
| `id` | integer | Assigned by the status server when the event is stored. Increases monotonically. |
| `runId` | string | The run that produced the event: the run's start time as an ISO timestamp. Events created by the status server itself (approve, reject, reconcile) have `runId: "server"`. |
| `ts` | string | ISO timestamp of the event |
| `type` | string | One of the types below |
| `repo` | string, optional | Repository name, without the owner. Missing on run-level events. |
| `data` | object | Type-specific payload |

## Event types

### Run events

| Type | When | `data` |
|---|---|---|
| `run.started` | A run begins. Any earlier run still marked `running` is marked `aborted`. | `dryRun` (boolean), `trigger` (`manual` when started by **Run now**, else `schedule`; absent from agents before 1.6.0) |
| `run.finished` | A run ends, also after a rate limit. Triggers the [stale approval cleanup](/gh-maintainer/guides/manual/#stale-approvals-close-themselves). | `merged`, `approvals`, `branchesDeleted`, `errors` (numbers), `rateLimited` (boolean) |
| `run.requested` | **Run now** created an agent Job (run id `server`, so it shows as a manual note in the activity feed, not as a run). | `job` (the Job's name) |
| `run.rate_limited` | The remaining REST quota dropped below 100, or GitHub answered with a rate-limit error. The run stops starting new repositories. | `remaining` (number, or `null` when unknown) |

### Repository events

| Type | When | `data` |
|---|---|---|
| `repo.started` | The agent starts on a repository | none |
| `repo.done` | The agent finished a repository | `status` (`ok`, `pending`; `failing` is reserved and no longer set by the agent), `merged`, `approvals`, `branchesDeleted` (numbers), `rateLimited` (`true`, only when a rate limit interrupted this repository) |
| `repo.error` | A repository failed; the run continues with the next one | `message` (string, with secrets removed) |
| `repo.findings` | The security module finished a repository | `sources` (list of finding sources that were checked), `findings` (list of [findings](#finding-object)) |

### Housekeeping events

| Type | When | `data` |
|---|---|---|
| `housekeeping.repo` | The Housekeeping module finished a repository (not sent when `housekeeping.enabled` is `false`, the repository is empty, a rate limit interrupted it, or an earlier module (Dependabot, Branches, Security) failed for that repository in the same run, because Housekeeping runs after them) | `runs`, `prs`, `issues`, `protection`: four sections, each `{"status": "ok", ...}` or `{"status": "unavailable", "reason": "forbidden" \| "not-found" \| "error"}` |

The `ok` sections carry these fields:

- `runs`: `oldCount` (number of workflow runs older than `workflowRunDays`; GitHub caps this count, observed at 2,500) and `oldestAt` (only known when there are at most 1,000 old runs).
- `prs` and `issues`: `stale` (list of `number`, `title`, `url`, `updatedAt`, `author`; titles cut to 200 characters), `total` (stale items found) and `more` (`true` when the page of 100 was full, so more may exist).
- `protection`: `branch`, `protected` and `findings` (`no-protection`, `no-required-review`, `no-required-checks`, `force-push-allowed`, `deletion-allowed`).

The status server stores every event, but the Housekeeping page shows only the latest data per repository.

### Pull request events

| Type | When | `data` |
|---|---|---|
| `pr.merged` | A PR was merged, by the agent or through **Approve** | `pr` (number), `title` |
| `pr.pending` | A Dependabot PR waits | `pr`, `title`, `reason` (`checks`, `checks-failed`, `blocked`, `head moved`, `conflict state unavailable` or `error`, plus `too-new` while a release-age wait applies), `message` (only with `error`) |
| `pr.conflict` | A Dependabot PR is stuck (sent every run while it is) | `pr`, `title`, `url`, `state` (`dirty` or `behind`), `files` (conflicting paths; `[]` for `behind`; `null` when the test merge failed), `filesTruncated` (more than 200), `filesError`, `step` (0–3), `stuckSince`, `nextStep` (`recreate`, `manual` or `null`), `nextStepAt`, `headSha`, `baseSha`, `headRef`, `baseRef` (the PR's branch names, used by the fix console) |
| `pr.conflict_resolved` | A PR the server listed as stuck is mergeable again | `pr`, `title` |
| `repo.dependabot_prs` | Before the Dependabot module handles a repo | `prs` (open Dependabot PR numbers; the server drops stuck-PR rows of PRs not listed) |
| `pr.rebase_requested` | The agent commented `@dependabot rebase` or `@dependabot recreate` on a stuck PR | `pr`, `command` (`rebase` or `recreate`; missing on older agents = `rebase`) |
| `pr.manual_required` | A stuck PR reached ladder step 3: it needs a person (see [Fix manually](/gh-maintainer/guides/manual/#fix-manually)). The server sets the PR's step to 3. | `pr` |

The meaning of each `pr.pending` reason is listed in the [user manual](/gh-maintainer/guides/manual/#pending-reasons).

### Approval events

| Type | When | `data` |
|---|---|---|
| `approval.requested` | A PR needs a human decision. The agent re-requests open approvals on every run. | `pr`, `title`, `url`, `reason` (`major` or `manual-fix`; `conflict-fix` is no longer emitted but an old open approval can still carry it), `ignored` (`true` when the server kept an earlier reject; set by the server only) |
| `approval.rejected` | Someone clicked **Reject** (emitted by the server) | `pr`, `reason` |
| `approval.closed` | The PR was merged or closed outside the widget (emitted by the server) | `pr`, `reason` (`pr already merged` or `pr closed`) |

An approval's id is `<repo>#<pr>`, for example `website#42`.

### Branch events

| Type | When | `data` |
|---|---|---|
| `branch.deleted` | A branch was deleted (live mode only) | `name`, `sha` (the last commit, for restoring), `reason` (`merged` or `stale`) |

### Finding events

The status server derives these from each `repo.findings` event by comparing it with the open findings it knows. Only sources listed in `sources` can resolve findings, so a scanner that failed or an alert type that is disabled never resolves its earlier findings.

| Type | When | `data` |
|---|---|---|
| `finding.new` | A finding appeared, or a resolved one came back | the full [finding](#finding-object) |
| `finding.resolved` | An open finding is gone | `id` |

### Dry-run events

With `dryRun: true`, every write to GitHub becomes an `action.would_*` event instead:

| Type | Replaces | `data` |
|---|---|---|
| `action.would_merge` | A merge (and `pr.merged`) | `pr`, `method`, `sha` |
| `action.would_comment` | A PR comment (and `pr.rebase_requested`) | `pr`, `body` |
| `action.would_delete_branch` | A branch deletion (and `branch.deleted`) | `branch` |

Treat `action.would_` as a prefix: new dry-run event types may be added.

## Finding object

| Field | Type | Meaning |
|---|---|---|
| `id` | string | Stable id: SHA-1 of repository, source, rule and location |
| `repo` | string | Repository name |
| `source` | string | `dependabot-alert`, `code-scanning`, `secret-scanning`, `hygiene`, `workflow`, `trivy`, `gitleaks` or `osv` |
| `rule` | string | Rule or advisory id, for example `GHSA-...`, `unpinned-action` or `scanner-error` |
| `severity` | string | `critical`, `high`, `medium` or `low` |
| `title` | string | Human-readable description |
| `location` | string, optional | File, job, alert number or rule name |
| `url` | string, optional | Link to the alert on GitHub |

## HTTP routes

The status server listens on port 8080. The ingress exposes only the UI routes, behind basic auth.

| Route | Exposed by the ingress | Auth | Purpose |
|---|---|---|---|
| `GET /` and `/assets/*` | yes | basic auth | The web widget |
| `GET /state` | yes | basic auth | Snapshot |
| `GET /info` | yes | basic auth | Server version and commit, owner, and the live agent config (read-only) |
| `GET /stream` | yes | basic auth | Live Server-Sent Events |
| `POST /approve/:id` | yes | basic auth + JSON content type | Merge an approval |
| `POST /reject/:id` | yes | basic auth + JSON content type | Reject an approval |
| `POST /events` | no | bearer `EVENT_TOKEN` | Event ingest from the agent |
| `GET /scan-meta/:repo` | no | bearer `EVENT_TOKEN` | Last local scan time (agent only) |
| `GET /conflicts/:repo` | no | bearer `EVENT_TOKEN` | Conflict ladder state of the repo's stuck Dependabot PRs (agent only) |
| `POST /fix-sessions` | with the fix console component | basic auth + `X-Terminal-Token` + JSON content type | Start (or re-attach to) the session of a PR at step 3. Body `{repo, pr}`, answer `{id, ticket}` |
| `GET /fix-sessions/:id/tty` | with the fix console component | basic auth + the single-use `ticket` query parameter | WebSocket to the session's terminal. The `Origin` header must match `Host`. |
| `DELETE /fix-sessions/:id` | with the fix console component | basic auth + `X-Terminal-Token` | Close a session and delete its pod |
| `POST /run-now` | with the run-now component | basic auth + JSON content type + same `Origin` | Start an agent run now. Body `{}`, answer `202 {"job": "<name>"}`, see [POST /run-now](#post-run-now) |
| `POST /preview` | yes | basic auth + JSON content type | Dry-evaluate a Dependabot policy against open PRs (widget policy preview) |
| `GET /housekeeping` | yes | basic auth | Latest Housekeeping data per repository: `{evaluatedAt, repos: [{repo, updatedAt, runs, prs, issues, protection}]}` |
| `GET /runs` | yes | basic auth | Run history, newest first. Query `limit` and `cursor` |
| `GET /runs/:id` | yes | basic auth | One run with its events. Query `after` and `limit` |
| `GET /metrics` | no | none, in-cluster only | Prometheus metrics, see [Metrics](#metrics) |
| `GET /healthz` | no | none | Readiness and liveness probe: `{"ok": true}` |

The `/fix-sessions` routes exist only when the [fix console](/gh-maintainer/guides/installation/#manual-fix-console-optional) is enabled; otherwise they answer `503 {"error": "terminal disabled"}`. A wrong or missing terminal token gets `401`, a PR that is not at step 3 gets `404`, and `409` means the branch names are not known yet (wait for the next agent run) or the GitHub App is not installed on that repository.

### GET /info

Returns what the widget's **Agent config** and **About** views show:

```json
{
  "version": "main",
  "commit": "5c71786…",
  "owner": "acme",
  "startedAt": "2026-11-29T10:00:00.000Z",
  "config": { "owner": "acme", "dryRun": false, "branches": { "staleDays": 90, "keep": ["main"] }, "…": "…" },
  "capabilities": { "runNow": false }
}
```

`config` is the agent's `config.yaml` (the `gh-maintainer-config` ConfigMap, mounted read-only into the status server at `/config/config.yaml`), parsed with the same validation and defaults as the agent. The file is read on every request, so ConfigMap changes appear without a restart (after the kubelet syncs the volume, usually within a minute). When the file is missing or invalid, `config` is `null` and `configError` says why. `capabilities` lists optional features that are enabled by env (`runNow` is true when `RUN_NOW_CRONJOB` and `RUN_NOW_NAMESPACE` are set); the widget uses it to show the **Run now** button. Servers before 1.6.0 omit it, which means all off. `version` is the release version, the branch name for builds of `main`, or `dev` for local builds.

### POST /run-now

Starts the agent now, outside the schedule, by creating a Job from the CronJob's `jobTemplate`. It is the **Run now** button of the widget. The route exists only with the [run-now component](/gh-maintainer/guides/installation/#run-now-optional); otherwise it answers `503 {"error": "run now disabled"}`.

| Answer | Meaning |
|---|---|
| `202 {"job": "<name>"}` | The Job was created. The `run.requested` event follows on the stream. |
| `403` | The `Origin` header does not match `Host`. |
| `409 {"error": "a run is already active", "job": "<name>"}` | An agent Job is still running. Nothing was created. |
| `502 {"error": "cluster error"}` | The Kubernetes API did not answer in time or refused. |
| `503` | Run now is not enabled. |

The Job is named `<cronjob>-manual-<suffix>`, carries the label `ghm.io/trigger: manual` and the env `GHM_TRIGGER=manual` (the run shows a **manual** badge in the run history), and is removed by Kubernetes shortly after it finishes.

### POST /preview

Evaluates a candidate Dependabot policy against the open Dependabot PRs and answers what the agent would do with each (`merge`, `wait`, `approve` or `stuck`), next to the verdict of the live config. It is read-only: it never writes to GitHub. It is the widget's **Try a policy** panel.

- Body: `{"policy": {...}, "repo": "<name>"}`. `policy` is the `dependabot` section of the config. A missing `policy` is the same as `{}` (all defaults). `repo` is optional and must be a repository the server already lists; without it the preview covers the repositories whose latest run listed at least one Dependabot PR.
- At most 10 repositories and 100 PRs are evaluated; `truncated` is `true` when more existed.
- PR data is fetched from GitHub once per repository and kept for 60 seconds, so the policy can be edited and re-evaluated without new GitHub calls. `cached` is `true` only when the request made no GitHub call itself. A request that waited for another request's fetch of the same repository reports `cached: false`.
- Fetches run one at a time, and a preview that needs a fetch is refused with `503` while fewer than 500 GitHub calls remain. A failing GitHub call fails the whole request with `502 {"error": "github error"}`.

### POST /events

The agent's ingest route. Inside the cluster only.

- Header `Authorization: Bearer <EVENT_TOKEN>`. The token is compared in constant time. A missing or wrong token answers `401` before the body is read.
- Body: one event envelope, or an array of at most 1,000, without `id`. Maximum body size 5 MB.
- Answer: `202 {"accepted": <n>}`, or `400` with the validation issues.

The whole batch is stored in one transaction. An event with malformed `data` is still stored and streamed, but its effect is skipped. The agent sends batches of at most 500 events and retries on network errors, timeouts, 5xx, 408 and 429.

The NetworkPolicy `status-server-ingress` admits only agent pods and the ingress controller, so other pods in the cluster cannot reach this route.

### GET /state

A snapshot of everything the widget shows:

| Field | Meaning |
|---|---|
| `run` | The most recently started run: `id`, `status` (`running`, `finished`, `aborted` or `error`), `startedAt`, `finishedAt`, `totals`; `null` before the first run |
| `repos` | Every repository seen: `name`, `status` (`ok`, `pending`, `failing` or `error`), `lastRunId`, `message` |
| `approvals` | Open approvals only: `id`, `repo`, `pr`, `title`, `url`, `reason`, `status` |
| `findings` | Open findings only |
| `lastEventId` | Highest stored event id (`0` when there are none) |
| `dryRun` | `data.dryRun` of the latest `run.started` (`false` when there is none) |
| `recentEvents` | The last 100 events, newest first |

```sh
curl -s -u <user> https://gh-maintainer.example.com/state | jq '.run, .dryRun'
```

### GET /stream

A Server-Sent Events stream of stored events.

- Pass the last event id you have, either as the `Last-Event-ID` header or as `?lastEventId=<id>`. The server first replays every stored event after that id, then sends live events. Each event is sent at most once, in ascending id order.
- Without an id, the stream sends live events only. The widget loads `/state` first and passes its `lastEventId`.
- An invalid id answers `400`.
- A `: ping` comment is sent every 15 seconds to keep the connection open.

Each event frame:

```text
id: 4211
event: message
data: {"id":4211,"runId":"...","ts":"...","type":"pr.merged","repo":"website","data":{"pr":42,"title":"..."}}
```

```sh
curl -sN -u <user> 'https://gh-maintainer.example.com/stream?lastEventId=4200'
```

### POST /approve/:id and POST /reject/:id

`:id` is the URL-encoded approval id, for example `website%2342` for `website#42`.

Both routes require `Content-Type: application/json`, otherwise they answer `415`. A cross-site form cannot send that content type without a CORS preflight, which the server never answers, so this blocks cross-site request forgery.

`/reject/:id` accepts an optional body `{"reason": "..."}` of at most 500 characters. Without a reason, the comment says `rejected`.

```sh
curl -s -u <user> -X POST -H 'content-type: application/json' -d '{}' \
  https://gh-maintainer.example.com/approve/website%2342
curl -s -u <user> -X POST -H 'content-type: application/json' -d '{"reason":"breaks the build"}' \
  https://gh-maintainer.example.com/reject/website%2342
```

| Status | Body | Meaning |
|---|---|---|
| `200` | `{"ok": true}` | Merged, or rejected |
| `404` | `{"ok": false, "reason": "approval not found"}` | No approval with this id |
| `409` | `{"ok": false, "reason": "..."}` | `approval not open`, `approval in progress`, `pr already merged`, `pr closed`, `checks not green`, `not mergeable`, `blocked by branch protection` or `pr changed, re-check` |
| `400` | validation issues | Invalid reject body |
| `415` | | Missing JSON content type |
| `502` | `{"error": "github error"}` | GitHub failed; the approval stays open |
| `503` | `{"error": "github rate limited"}` | GitHub rate limit; the approval stays open |

What each check means is explained in [Approve](/gh-maintainer/guides/manual/#approve).

## Metrics

`GET /metrics` serves Prometheus text format (`text/plain; version=0.0.4`). It is read-only: it queries SQLite and never calls GitHub.

| Metric | Type | Meaning |
|---|---|---|
| `ghm_runs_total{status}` | counter | Runs recorded, by status (`running`, `finished`, `aborted`, `error`). `status="running"` is the current number of unfinished runs and can go down; use `finished`/`aborted` with `rate()`. |
| `ghm_run_last_start_timestamp_seconds` | gauge | Start of the latest run, Unix seconds |
| `ghm_run_last_finish_timestamp_seconds` | gauge | Finish of the latest finished run, Unix seconds |
| `ghm_run_last_status{status}` | gauge | 1 on the status of the latest run, 0 on the others |
| `ghm_run_merges_total` | counter | Pull requests merged by runs. Merges done through Approve are not included. |
| `ghm_run_errors_total` | counter | Errors reported by runs |
| `ghm_approvals{status}` | gauge | Approvals by status (`open`, `merged`, `rejected`, `closed`). Approve merges show up as `merged` here. |
| `ghm_findings_open{severity}` | gauge | Open findings by severity |
| `ghm_stuck_prs{step}` | gauge | Stuck Dependabot PRs by ladder step (0 to 3) |
| `ghm_build_info{version,commit}` | gauge | Always 1; carries the server version and commit |

The counters come from the run, approval, finding and conflict tables, not from events, so the 30 day event pruning does not reset them. A server that has never seen a run omits `ghm_run_last_start_timestamp_seconds` and `ghm_run_last_status` until the first run, and `ghm_run_last_finish_timestamp_seconds` until the first run finishes. Labels are fixed values: no repository names and no PR titles.

Sums are rendered as JavaScript numbers, so a very large total may use exponent notation (`1e+21`), which Prometheus accepts. When the latest run's `startedAt` is not a valid timestamp, `ghm_run_last_start_timestamp_seconds` is omitted for that scrape.

**Exposure.** The endpoint has no authentication of its own and the ingress does not route it, so it is reachable only inside the cluster, through the `status-server` Service. The base NetworkPolicy admits only the ingress controller namespaces and the agent pods. A Prometheus in another namespace therefore needs an overlay NetworkPolicy that allows it to reach port 8080 of the status server. Publishing `/metrics` through the ingress is an explicit overlay opt-in; do it only behind basic auth.

The agent runs every two hours, so a useful alert fires when no run has finished for three:

```
time() - ghm_run_last_finish_timestamp_seconds > 3 * 3600
```

## Retention

The status server deletes events older than **30 days**, once at start and then every 24 hours. Runs, repositories, findings, approvals and conflicts are not pruned. The widget's activity feed is seeded from the last 100 events.
