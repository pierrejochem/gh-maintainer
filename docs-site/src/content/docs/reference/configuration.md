---
title: Configuration reference
description: "Every gh-maintainer configuration key with type, default and meaning: dry run, repo filters, Dependabot auto-merge types, stale branches, the stuck-PR ladder."
---

gh-maintainer's agent reads one YAML file. This page lists every key, its type, its default and what it does, and shows how to deliver and override the file on Kubernetes.

## How the config is delivered

The config lives in the ConfigMap `gh-maintainer-config`, key `config.yaml`. The CronJob mounts it at `/config/config.yaml` (the path comes from the `GHM_CONFIG` environment variable). Every job reads it at start, so a change takes effect on the next run without a restart.

The file is validated strictly:

- An **unknown key** at any level is an error. Check the spelling.
- A **wrong type** or an out-of-range value is an error.
- A **missing key** takes its default. `owner` has no default: a missing or invalid `owner` is an error.

An invalid config makes the job exit with `gh-maintainer: startup failed: <reason>` and exit code 1.

## Keys

### Top level

| Key | Type | Default | Meaning |
|---|---|---|---|
| `owner` | GitHub login | none, **required** | The GitHub user or organization whose repositories are maintained. Must be a valid GitHub login: 1 to 39 letters, digits or single hyphens, not starting or ending with a hyphen. The placeholder `CHANGE_ME` in the base fails this check on purpose. |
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
| `dependabot.autoMergeTypes` | list of `patch`, `minor` | `[patch, minor]` | Bump types that are merged automatically when green. A bump type not in the list goes to the approval queue with reason `major`. Major bumps are never auto-merged. Below 1.0.0 a minor bump (`0.1.0` to `0.2.0`) and any `0.0.x` change count as `major`, and so does a downgrade. Versions with identical build metadata on both sides (`1.2.1+spec-1.1.0` to `1.2.3+spec-1.1.0`) are classified without it; a change in build metadata counts as `major`. |
| `dependabot.commitBumps` | list of dependency names | `[]` | Dependencies whose git-commit bumps (``Bump kiosk-kit from `ef323d4` to `76052bf` ``) are merged automatically when green, like a patch. The name must match exactly. Any other commit bump goes to the approval queue with reason `major`. A commit bump can contain anything, so list only dependencies you control. |
| `dependabot.mergeMethod` | `squash`, `merge` or `rebase` | `squash` | How the agent merges green Dependabot PRs. The **Approve** button uses the same method, read from the mounted config on every click (squash if the config is unreadable). If the repository does not allow that method, Approve answers 409 `merge method not allowed on this repo` and the approval stays open. |
| `dependabot.minReleaseAgeHours` | number, 0 or more | `0` | An update that would be auto-merged waits until its PR is at least this many hours old, counted from when Dependabot opened it. Until then it is pending with reason `too-new` (the widget shows "waiting for release age"). Updates that need approval are not delayed. `0` turns the wait off. |
| `dependabot.overrides` | list of overrides | `[]` | Per-repository or per-dependency rules; see below. |
| `dependabot.conflicts.enabled` | boolean | `true` | Escalate a stuck PR (merge conflict or out of date with the base) past `@dependabot rebase`. `false`: only the rebase comment, never recreate or the hand-over to you. |
| `dependabot.conflicts.recreateAfterHours` | number, more than 0 | `24` | Hours after the PR first got stuck before the agent comments `@dependabot recreate`. |
| `dependabot.conflicts.manualAfterHours` | number, more than `recreateAfterHours` | `48` | Hours after the PR first got stuck before the agent hands it to you (`pr.manual_required`, shown as **needs manual fix**, with the [Fix manually](/gh-maintainer/guides/manual/#fix-manually) button). A value that is not greater than `recreateAfterHours` is an error. |

To merge only patch bumps automatically, set `autoMergeTypes: [patch]`; minor bumps then go to the approval queue. With `autoMergeTypes: []`, every Dependabot bump needs your approval.

To auto-merge commit bumps of your own git dependency, set `commitBumps: [kiosk-kit]`.

Each override has `repo` and/or `dependency` (at least one), and may set `autoMergeTypes` and `minReleaseAgeHours`. A pattern is an exact name, or a prefix when it ends in `*` (`tauri*`, `@types/*`); case is ignored. The dependency is read from the PR title (`Bump <dependency> from …`); grouped updates have none, so they match only overrides without `dependency`. Every override whose given fields all match applies: each setting comes from the first matching override that sets it, and settings no matching override sets use the global values. An override with `autoMergeTypes: []` also sends allow-listed commit bumps to the approval queue.

A Dependabot PR whose `mergeable_state` is `dirty` (merge conflict) or `behind` (out of date with a base that must be up to date) goes up a ladder, timed from when it first got stuck: `@dependabot rebase` at once, `@dependabot recreate` after `recreateAfterHours`, then the hand-over to you after `manualAfterHours`. Each step happens once. A PR that already has a non-Dependabot commit goes straight to the hand-over. The [user manual](/gh-maintainer/guides/manual/#stuck-pull-requests) has the details.

```yaml
dependabot:
  minReleaseAgeHours: 72
  overrides:
    - dependency: "tauri*"     # Tauri crates always need approval
      autoMergeTypes: []
    - dependency: "@tauri-apps/*"  # and the Tauri npm packages
      autoMergeTypes: []
    - repo: "pikiosk-*"        # wait a week in kiosk repos
      minReleaseAgeHours: 168
```

### `branches`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `branches.staleDays` | positive integer | `90` | A branch without an open PR is deleted when its last commit is older than this many days. |
| `branches.keep` | list of strings | `[main, master, develop, "release/*"]` | Branch names that are never deleted. A pattern that ends in `*` matches by prefix; anything else must match exactly. |

`main`, `master`, `develop` and `release/*`, the default branch and protected branches are always kept, even if you replace `branches.keep` with another list. Branches whose PR was merged are deleted regardless of age. See [Branches module](/gh-maintainer/guides/manual/#branches-module-delete-stale-branches).

:::danger[Removed in this version]
The `fixer` section and `dependabot.conflicts.fixAfterHours` no longer exist, and the config is validated strictly, so a config that still contains `fixer:` or `fixAfterHours` is **rejected at startup** (`startup failed: ...unrecognized key`). Remove them from your overlay's `config.yaml` before you upgrade, and rename `fixAfterHours` to `manualAfterHours` if you set it. The unused Secret key `CLAUDE_CODE_OAUTH_TOKEN` can be deleted.
:::

### `security`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `security.localScanIntervalHours` | positive number | `24` | Minimum time between two local scans (trivy, gitleaks, osv-scanner) of the same repository. GitHub alerts, hygiene and the workflow audit run on every run. |

### `housekeeping`

The read-only [Housekeeping page](/gh-maintainer/guides/manual/#housekeeping). It needs the **Actions** and **Issues** read permissions on the token; without them the matching sections show "not available".

| Key | Type | Default | Meaning |
|---|---|---|---|
| `housekeeping.enabled` | boolean | `true` | Scan old runs, stale pull requests and issues, and branch protection. With `false` nothing is read, and the page keeps its last rows. |
| `housekeeping.workflowRunDays` | positive integer | `30` | Workflow runs older than this many days count as old. GitHub caps workflow-run listings that use a date filter at 1,000 results, so the count can top out at 1000. |
| `housekeeping.staleDays` | positive integer | `60` | Open pull requests and issues without activity for this many days count as stale. |
| `housekeeping.maxItems` | integer, 1 to 100 | `20` | The most pull requests and the most issues listed per repository. |

Housekeeping makes at most 6 GitHub calls per repository and never writes.

## Fixed limits

These values are set in code and are not configurable:

| Limit | Value |
|---|---|
| Schedule | `0 */2 * * *` (in `deploy/base/cronjob.yaml`, patchable) |
| Maximum job duration | 5,400 s (`activeDeadlineSeconds`, patchable) |
| No new local scan after | 60 minutes of run time |
| Minimum remaining REST quota before a repository | 100 requests |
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
  conflicts:
    enabled: true
    recreateAfterHours: 24
    manualAfterHours: 48
branches:
  staleDays: 90
  keep: [main, master, develop, "release/*"]
security:
  localScanIntervalHours: 24
housekeeping:
  enabled: true
  workflowRunDays: 30
  staleDays: 60
  maxItems: 20
```

A stricter live setup: only patch bumps merge on their own, one large monorepo is excluded and long-lived `support/*` branches are kept:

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
security:
  localScanIntervalHours: 24
```

## Override the config per cluster

Don't edit `deploy/base/configmap.yaml` for your installation: it holds only placeholders (`owner: CHANGE_ME`, `dryRun: true`), an update of the base resets it, and CI rejects install-specific values in the shared base. Instead, copy the template overlay `deploy/overlays/example` and set your values there:

```sh
cp -r deploy/overlays/example deploy/overlays/mine
```

`deploy/overlays/mine/config.yaml` replaces the base ConfigMap:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: gh-maintainer-config
  namespace: gh-maintainer
data:
  config.yaml: |
    owner: acme            # your GitHub user or organization
    dryRun: true
    repos: { include: [], exclude: [] }
    dependabot: { autoMergeTypes: [patch, minor] }
    branches: { staleDays: 90, keep: [main, master, develop, "release/*"] }
    security: { localScanIntervalHours: 24 }
    housekeeping: { enabled: true, workflowRunDays: 30, staleDays: 60, maxItems: 20 }
```

The patch replaces the whole `config.yaml` value, so include every setting you want to keep.

### Set the owner in both places

The status server has its own `OWNER` environment variable, which it uses to merge and comment on approvals. It must name the same account as `owner`. In `deploy/overlays/mine/kustomization.yaml`, the template patches it with a guarded JSON patch:

```yaml
patches:
  - path: config.yaml
  - target: { group: apps, version: v1, kind: Deployment, name: status-server }
    patch: |-
      - op: test
        path: /spec/template/spec/containers/0/env/1/name
        value: OWNER
      - op: replace
        path: /spec/template/spec/containers/0/env/1/value
        value: acme        # same as owner in config.yaml
```

The `test` operation makes the render fail if the base ever moves `OWNER` away from the second environment variable. Render, check and apply:

```sh
kubectl kustomize deploy/overlays/mine | grep -E 'owner:|OWNER' -A1   # no CHANGE_ME left
kubectl apply -k deploy/overlays/mine
kubectl -n gh-maintainer get configmap gh-maintainer-config -o jsonpath='{.data.config\.yaml}'
```

The [installation guide](/gh-maintainer/guides/installation/#use-your-own-overlay-recommended) covers the other placeholders in the template (host, components, classes). For a real-world overlay, see `deploy/overlays/pjo-vpn`.

## Environment variables

These are set by the manifests. Apart from `OWNER`, you normally don't change them.

**Agent (CronJob):**

| Variable | Value in the manifests | Meaning |
|---|---|---|
| `STATUS_URL` | `http://status-server:8080` | Where events are posted. Required. |
| `GHM_CONFIG` | `/config/config.yaml` | Path of the config file |
| `GHM_SECRETS_DIR` | `/secrets` | Directory with the `GITHUB_TOKEN` and `EVENT_TOKEN` files |
| `GHM_WORK_DIR` | `/work` | Writable work directory for clones and scans |

**Status server (Deployment):**

| Variable | Value in the manifests | Meaning |
|---|---|---|
| `PORT` | `8080` | Listen port |
| `OWNER` | `CHANGE_ME` (placeholder) | GitHub owner for approve and reject. Required: set it to your `owner` in your overlay, see [Set the owner in both places](#set-the-owner-in-both-places). Without a valid GitHub login the server exits at start with `status-server: OWNER must be your GitHub user or organization name (got "CHANGE_ME")`. |
| `DB_PATH` | `/data/state.db` | SQLite database path |
| `STATIC_DIR` | `/app/public` | Web widget files |
| `EVENT_TOKEN`, `GITHUB_TOKEN` | from the Secret `gh-maintainer` | Required at start |
| `TERMINAL_TOKEN`, `GITHUB_APP_ID` | from the Secret `gh-maintainer` | Fix console only. Bearer token for the terminal API, and the GitHub App's ID. |
| `GITHUB_APP_PRIVATE_KEY_FILE` | `/secrets/app.pem` | Fix console only. Path of the App's private key, mounted from the Secret key `GITHUB_APP_PRIVATE_KEY`. |
| `FIX_SHELL_IMAGE` | `ghcr.io/pierrejochem/gh-maintainer-fix-shell:<release>` | Fix console only. Image of the session pods; pin it to your release in the overlay. |
| `RUN_NOW_CRONJOB`, `RUN_NOW_NAMESPACE` | `gh-maintainer-agent`, the pod's own namespace | Run now only. Name and namespace of the agent CronJob. Set both or neither: with only one set the status server exits at start. Set by the `deploy/components/run-now` component. |
| `POD_NAMESPACE` | the pod's own namespace | Fix console only. Namespace for session pods. Defaults to `gh-maintainer`. |

The four variables `TERMINAL_TOKEN`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_FILE` and `FIX_SHELL_IMAGE` belong together: with none of them set, the [fix console](/gh-maintainer/guides/installation/#manual-fix-console-optional) is disabled (`503 terminal disabled`); with only some set, the status server exits at start and names the missing ones. The base manifests set none of them; the `deploy/components/fix-console` component sets all.
