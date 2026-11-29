---
title: Configuration reference
description: "Every gh-maintainer configuration key with type, default and meaning: dry run, repo filters, Dependabot auto-merge types, stale branches, fixer limits."
---

gh-maintainer's agent reads one YAML file. This page lists every key, its type, its default and what it does, and shows how to deliver and override the file on Kubernetes.

## How the config is delivered

The config lives in the ConfigMap `gh-maintainer-config`, key `config.yaml`. The CronJob mounts it at `/config/config.yaml` (the path comes from the `GHM_CONFIG` environment variable). Every job reads it at start, so a change takes effect on the next run without a restart.

The file is validated strictly:

- An **unknown key** at any level is an error. Check the spelling.
- A **wrong type** or an out-of-range value is an error.
- A **missing key** takes its default.

An invalid config makes the job exit with `gh-maintainer: startup failed: <reason>` and exit code 1.

## Keys

### Top level

| Key | Type | Default | Meaning |
|---|---|---|---|
| `owner` | string, not empty | `pierrejochem` | The GitHub user or organization whose repositories are maintained. Always set it to your own account. |
| `dryRun` | boolean | `true` | When `true`, every write to GitHub is replaced by an `action.would_*` event. See [Dry-run mode](/gh-maintainer/guides/manual/#dry-run-mode). |

For a user, the agent lists the repositories that user owns, including private ones. For an organization, it lists all of the organization's repositories. Archived repositories and forks are always skipped.

### `repos`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `repos.include` | list of strings | `[]` | When not empty, only these repositories are maintained. |
| `repos.exclude` | list of strings | `[]` | These repositories are never maintained. Applied after `include`. |

Use repository names (`my-repo`), not `owner/name`.

### `dependabot`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `dependabot.autoMergeTypes` | list of `patch`, `minor` | `[patch, minor]` | Bump types that are merged automatically when green. A bump type not in the list goes to the approval queue with reason `major`. Major bumps are never auto-merged. |
| `dependabot.mergeMethod` | `squash`, `merge` or `rebase` | `squash` | Accepted by the schema. In the current code, both the agent and the **Approve** button always squash-merge, whatever this is set to. |

To merge only patch bumps automatically, set `autoMergeTypes: [patch]`; minor bumps then go to the approval queue. With `autoMergeTypes: []`, every Dependabot bump needs your approval.

### `branches`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `branches.staleDays` | positive integer | `90` | A branch without an open PR is deleted when its last commit is older than this many days. |
| `branches.keep` | list of strings | `[main, master, develop, "release/*"]` | Branch names that are never deleted. A pattern that ends in `*` matches by prefix; anything else must match exactly. |

`main`, `master`, `develop` and `release/*`, the default branch and protected branches are always kept, even if you replace `branches.keep` with another list. Branches whose PR was merged are deleted regardless of age. See [Branches module](/gh-maintainer/guides/manual/#branches-module-delete-stale-branches).

### `fixer`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `fixer.enabled` | boolean | `true` | When `false`, failing Dependabot PRs stay `pr.pending` with reason `fixer disabled`. |
| `fixer.repos` | list of strings | not set | When set, the fixer runs only in these repositories. Others get `pr.pending` with reason `fixer disabled`. |
| `fixer.timeoutMinutes` | positive integer | `15` | Timeout for one Claude Code run. |
| `fixer.maxTurns` | positive integer | `40` | Passed to Claude Code as `--max-turns`. |
| `fixer.cooldownHours` | positive number | `24` | Minimum time between two fix attempts on the same PR. Every attempt counts, including dry-run attempts and failures. |

:::caution
A fixer push runs the PR's CI with your repository's Actions secrets before any human approval. Prefer a `fixer.repos` allow-list of repositories that have no Actions secrets. See the [security model](/gh-maintainer/reference/security-model/#the-fixer-sandbox).
:::

### `security`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `security.localScanIntervalHours` | positive number | `24` | Minimum time between two local scans (trivy, gitleaks, osv-scanner) of the same repository. GitHub alerts, hygiene and the workflow audit run on every run. |

## Fixed limits

These values are set in code and are not configurable:

| Limit | Value |
|---|---|
| Schedule | `0 */2 * * *` (in `deploy/base/cronjob.yaml`, patchable) |
| Maximum job duration | 5,400 s (`activeDeadlineSeconds`, patchable) |
| No new fix after | 45 minutes of run time |
| No new local scan after | 60 minutes of run time |
| Minimum remaining REST quota before a repository | 100 requests |
| CI log lines per failed job given to the fixer | 300 (at most 60 KB in total) |
| Timeout per scanner | 10 minutes |
| Event retention | 30 days |

## Full example

The shipped default, with every key:

```yaml
owner: acme
dryRun: true
repos:
  include: []
  exclude: []
dependabot:
  autoMergeTypes: [patch, minor]
  mergeMethod: squash
branches:
  staleDays: 90
  keep: [main, master, develop, "release/*"]
fixer:
  enabled: true
  # repos: [service-a, service-b]   # optional allow-list
  timeoutMinutes: 15
  maxTurns: 40
  cooldownHours: 24
security:
  localScanIntervalHours: 24
```

A stricter live setup: only patch bumps merge on their own, the fixer works in two repositories, one large monorepo is excluded and long-lived `support/*` branches are kept:

```yaml
owner: acme
dryRun: false
repos:
  include: []
  exclude: [giant-monorepo]
dependabot:
  autoMergeTypes: [patch]
  mergeMethod: squash
branches:
  staleDays: 120
  keep: [main, master, develop, "release/*", "support/*"]
fixer:
  enabled: true
  repos: [website, cli-tool]
  timeoutMinutes: 15
  maxTurns: 40
  cooldownHours: 24
security:
  localScanIntervalHours: 24
```

## Override the config per cluster

Don't edit `deploy/base/configmap.yaml` for your installation: it keeps `dryRun: true` as the safe default, and an update of the base resets it. Instead, patch the ConfigMap in your own kustomize overlay, as the example overlay `deploy/overlays/pjo-vpn` does.

`deploy/overlays/my-cluster/kustomization.yaml`:

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - ../ghcr
patches:
  - path: config.yaml
```

`deploy/overlays/my-cluster/config.yaml`:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: gh-maintainer-config
  namespace: gh-maintainer
data:
  config.yaml: |
    owner: acme
    dryRun: false
    repos: { include: [], exclude: [] }
    dependabot: { autoMergeTypes: [patch, minor], mergeMethod: squash }
    branches: { staleDays: 90, keep: [main, master, develop, "release/*"] }
    fixer: { timeoutMinutes: 15, maxTurns: 40, cooldownHours: 24, enabled: true }
    security: { localScanIntervalHours: 24 }
```

The patch replaces the whole `config.yaml` value, so include every setting you want to keep. Apply and verify:

```sh
kubectl apply -k deploy/overlays/my-cluster
kubectl -n gh-maintainer get configmap gh-maintainer-config -o jsonpath='{.data.config\.yaml}'
```

The status server has its own `OWNER` environment variable, which it uses to merge and comment on approvals. Keep it in step with `owner`; the [installation guide](/gh-maintainer/guides/installation/#use-your-own-overlay-recommended) shows the patch.

## Environment variables

These are set by the manifests. You normally don't change them.

**Agent (CronJob):**

| Variable | Value in the manifests | Meaning |
|---|---|---|
| `STATUS_URL` | `http://status-server:8080` | Where events are posted. Required. |
| `GHM_CONFIG` | `/config/config.yaml` | Path of the config file |
| `GHM_SECRETS_DIR` | `/secrets` | Directory with the `GITHUB_TOKEN`, `EVENT_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN` files |
| `GHM_WORK_DIR` | `/work` | Writable work directory for clones and scans |

**Status server (Deployment):**

| Variable | Value in the manifests | Meaning |
|---|---|---|
| `PORT` | `8080` | Listen port |
| `OWNER` | `pierrejochem` | GitHub owner for approve and reject. Patch it to your `owner`. |
| `DB_PATH` | `/data/state.db` | SQLite database path |
| `STATIC_DIR` | `/app/public` | Web widget files |
| `EVENT_TOKEN`, `GITHUB_TOKEN` | from the Secret `gh-maintainer` | Required at start |
