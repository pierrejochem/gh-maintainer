---
title: User manual
description: "How gh-maintainer auto-merges Dependabot pull requests, deletes stale branches and reports security findings, and how to use the widget."
---

This manual explains what gh-maintainer does on each run, how it decides, and how you work with it in the widget. For setup, see [Installation](/gh-maintainer/guides/installation/).

## How a run works

The agent runs as a Kubernetes CronJob every two hours (`0 */2 * * *`). Each run:

1. Emits `run.started` with the current `dryRun` flag.
2. Lists the repositories of the configured `owner`, drops archived repositories and forks, and applies `repos.include` and `repos.exclude`.
3. Rotates the list so a different repository goes first each run. The repositories at the end of the list are not always the ones cut off by time budgets or rate limits.
4. For each repository, runs the **Dependabot**, **Branches**, **Security** and **Housekeeping** modules in that order, between `repo.started` and `repo.done` (or `repo.error`).
5. Emits `run.finished` with totals: `merged`, `approvals`, `branchesDeleted`, `errors` and `rateLimited`.

An error in one repository emits `repo.error` and the run continues with the next one. A run can take at most 90 minutes (`activeDeadlineSeconds: 5400`); a run that never finishes is marked `aborted` when the next one starts.

## Dependabot module: auto-merge Dependabot pull requests

The module handles every open pull request opened by `dependabot[bot]`. Pull requests by anyone else are ignored. For each one, the agent decides in this order; the first rule that applies wins:

| # | Condition | Action | Event |
|---|---|---|---|
| 1 | The PR has merge conflicts or is out of date with its base (`mergeable_state` `dirty` or `behind`) | Next step of the conflict ladder, see [Stuck pull requests](#stuck-pull-requests) | `pr.conflict`, then `pr.rebase_requested` or `pr.manual_required` |
| 2 | The PR has a commit that is not Dependabot's | Ask for approval | `approval.requested`, reason `manual-fix` |
| 3 | Checks are still running, or GitHub has not computed mergeability yet | Wait | `pr.pending`, reason `checks` |
| 4 | Checks failed | Wait; nothing is changed on the PR | `pr.pending`, reason `checks-failed` |
| 5 | Major bump, unparseable bump, or a type not in `autoMergeTypes` | Ask for approval | `approval.requested`, reason `major` |
| 6 | Green patch or minor bump, mergeable, `mergeable_state` `clean` or `has_hooks` | Squash-merge, pinned to the checked head SHA | `pr.merged` |
| 7 | Green patch or minor bump that GitHub does not allow to merge yet | Wait | `pr.pending`, reason `blocked` |

### Classifying a bump

The agent reads the version bump from the PR title (`Bump lodash from 4.17.20 to 4.17.21`) and compares the versions with plain semver:

- Different major version: **major**.
- Same major, different minor: **minor**.
- Same major and minor: **patch**.
- Anything it cannot parse, such as a grouped update (`Bump the npm group with 5 updates`), a pre-release or a commit SHA: treated as **major**.

The PR body is deliberately not parsed, so a grouped update can never be auto-merged.

:::caution
In 0.x versions, a "minor" bump such as `0.4.1 → 0.5.0` may break the API, but it is still classified as minor and auto-merged when green. Exclude such repositories, or rely on your CI to catch the break.
:::

### Pinned merges

A merge passes the head SHA whose checks the agent just read. If a commit lands in between, GitHub refuses the merge with 409, and the PR gets `pr.pending` with reason `head moved`. The next run looks at it again.

### Foreign commits

A PR counts as untouched only when every commit's author is `dependabot[bot]` and its committer is `dependabot[bot]` or GitHub itself (as on signed Dependabot commits). Anything else is a **foreign commit**: a commit you pushed from the [fix console](#fix-manually), a human edit, or an "Update branch" merge. Such a PR is never auto-merged, even after its CI turns green. It goes to the approval queue with reason `manual-fix`, so a person looks at it before it merges. If the PR is stuck, it skips the rebase and recreate steps (see below). If Dependabot rebases the PR and drops the extra commits, it is treated as a plain Dependabot PR again.

### Stuck pull requests

A Dependabot PR is **stuck** when GitHub reports it as `dirty` (merge conflict) or `behind` (out of date with a base branch that branch protection requires to be up to date). Every run reports each stuck PR with `pr.conflict` and takes at most one step up a ladder. The clock starts when the agent first sees the PR stuck:

| Step | When | Action |
|---|---|---|
| 1 | At once | Comment `@dependabot rebase` |
| 2 | `dependabot.conflicts.recreateAfterHours` (24) later, if still stuck | Comment `@dependabot recreate` |
| 3 | `dependabot.conflicts.manualAfterHours` (48) later, if still stuck | Hand the PR to you: `pr.manual_required`. The PR shows **needs manual fix** in the Conflicts panel, with a **Fix manually** button. |

- Steps 1 and 2 happen once per stuck episode, and two steps are always at least 4 hours apart. `manualAfterHours` must be greater than `recreateAfterHours`. Step 3 is final: the agent does nothing more to the PR itself. When the PR is mergeable again, the agent sends `pr.conflict_resolved` and handles it as usual.
- A PR with a non-Dependabot commit skips steps 1 and 2 and goes to step 3 at once: `rebase` would be refused and `recreate` would throw the commit away.
- For a conflict, the agent lists the conflicting files with a test merge (`git merge-tree`) on a clone without file contents. The list is cached until the PR head or the base moves.
- The ladder state lives in the status server. When the agent cannot reach it, the PR gets `pr.pending` with reason `conflict state unavailable` and no step is taken.
- With `dependabot.conflicts.enabled: false` only step 1 happens: no recreate and no hand-over, also not for PRs with foreign commits.
- In dry run the comments become `action.would_*` events, `pr.manual_required` is not sent, and the ladder does not advance.

:::note
There is no automatic fix. A Dependabot PR whose checks fail stays pending (`checks-failed`) until Dependabot updates it, you fix it, or you close it.
:::

### Pending reasons

A `pr.pending` event always carries a `reason`:

| Reason | Meaning |
|---|---|
| `checks` | CI is still running, or GitHub has not computed mergeability yet |
| `blocked` | A green patch/minor bump, but GitHub's `mergeable_state` is not `clean`/`has_hooks`: branch protection, required reviews, behind base, or draft |
| `head moved` | A push landed between the check and the pinned merge |
| `checks-failed` | Checks failed. The agent changes nothing; Dependabot or you have to act |
| `conflict state unavailable` | The PR is stuck, but the status server could not say which ladder step it is on; nothing is done this run |
| `error` | Handling this one PR failed; `data.message` has the scrubbed reason. The rest of the repository still runs. |

:::note
A PR in a repository without any CI has no check runs and no commit statuses, so its checks stay `pending` forever. Merge such PRs by hand, or add CI.
:::

## Fix manually

When a stuck PR reaches step 3 of the ladder, you resolve it yourself, in a terminal in your browser or the desktop app. The terminal runs in a short-lived pod in the cluster, not on your machine.

:::note
The console is optional and off until you set it up: [Manual fix console](/gh-maintainer/guides/installation/#manual-fix-console-optional) in the installation guide. Without it, the **Fix manually** button gets `503 terminal disabled`.
:::

### The flow

1. In the widget's **Conflicts** panel, a PR at step 3 shows **needs manual fix** and a **Fix manually** button. The button appears for every PR at step 3. If the server does not know the PR's branch names yet (old rows from before the upgrade have none), clicking it answers "branch refs unknown, wait for the next agent run".
2. The first time, the widget asks for the **terminal token** (the `TERMINAL_TOKEN` of the Secret). It is kept in this browser's `localStorage`, never in a URL, and **Forget token** removes it. A wrong token shows the form again.
3. The status server creates a **session pod** for the PR and the terminal connects to it. The server mints a GitHub token for that one repository and puts it in the pod, which clones the Dependabot branch, fetches the base branch and starts `git merge --no-ff --no-commit` of the base into it. The terminal waits until the checkout is ready, prints a summary and the next steps, then opens a shell in the checkout, with the conflicted files listed by `git status`. If the clone or fetch fails, the reason is printed instead and the session ends.
4. Resolve the conflicts with `nano` (or any command in the image), then:

   ```sh
   git add <files>
   git commit
   git push origin HEAD
   ```

5. The next agent run sees a clean PR with a commit that is not Dependabot's. It does not merge it: the PR goes to the [approval queue](#approvals) with reason `manual-fix`, and you approve it there once the checks are green.
6. Close the console with **Close session** (or just wait). The pod and its token Secret are deleted. If you leave the page, the session keeps running until it idles out; opening the PR again re-attaches to it.

### Leaving the terminal

The terminal takes every key, including Tab. **Press Esc twice** quickly to give the keyboard back to the page (the first Esc still reaches the shell, so vim and similar keep working). A hint under the terminal says so, and there is a **Leave terminal** control as well.

### Limits

| Limit | Value |
|---|---|
| Idle time | 30 minutes without terminal activity, then the session closes. A status-server restart also ends live sessions. |
| Total time | 55 minutes, then the pod is deleted and its GitHub token revoked (the token itself lasts one hour) |
| Consoles per session | One at a time. A second window takes over and the first one is disconnected. |
| Sessions per PR | One. Opening the PR again re-attaches to the running session. |
| Ticket | The terminal connection uses a single-use ticket valid for 60 seconds |

### What the pod is

- The image `gh-maintainer-fix-shell`: Node 22 (Debian slim) with `git`, `nano` and `less`. It runs as a non-root user (uid 10001) with all capabilities dropped, a seccomp profile, and 500m CPU and 512 MiB of memory at most.
- No Kubernetes service account token is mounted, so the shell cannot talk to the cluster API.
- A NetworkPolicy lets the pod open connections only to DNS and to the public internet on port 443 (GitHub and package registries). Private, link-local and CGNAT ranges are blocked, so it cannot reach other pods, the status server or private node addresses (a node or API server on a public IP stays reachable on 443). This needs a CNI that enforces NetworkPolicy.
- The GitHub token is a GitHub App installation token scoped to **one repository**, valid for **one hour**, with **Contents write** and Metadata read. It sits in a per-session Secret mounted as a file, and git reads it through a credential helper for `github.com` only. It never appears in the pod's environment or in the process arguments.
- The App has no Workflows permission: a push that changes `.github/workflows` is refused by GitHub. Fix such a PR on your own machine.
- Your commits are made as `gh-maintainer fix shell <noreply@github.com>`, not as you. Run `git config user.name` and `git config user.email` in the shell to change that before you commit. The agent treats any commit that is not Dependabot's as foreign, whoever made it.

The terminal is remote code execution in the cluster namespace, protected by two secrets. Read the [security model](/gh-maintainer/reference/security-model/#the-fix-console) before you enable it.

## Branches module: delete stale branches

The module deletes branches that are no longer needed. For each branch it decides in this order:

1. **Keep** the default branch and every protected branch.
2. **Keep** `main`, `master`, `develop` and `release/*`, always, plus every name in `branches.keep`. A pattern that ends in `*` matches by prefix (`release/*` matches `release/1.2`); anything else must match exactly.
3. **Keep** a branch with an open pull request.
4. **Delete** a branch whose pull request was merged (reason `merged`).
5. **Delete** a branch whose last commit is older than `branches.staleDays` days, default 90 (reason `stale`). A branch with only a closed, unmerged PR counts as having no PR.
6. Otherwise, keep it.

The module skips empty repositories and repositories without a known default branch, and it skips any branch whose commit date it cannot read.

Each deletion emits `branch.deleted` with the branch `name`, its last `sha` and the `reason`. Use the SHA to [restore a deleted branch](/gh-maintainer/guides/operations/#restore-a-deleted-branch). If GitHub already deleted the branch (for example with "Automatically delete head branches"), the agent treats the deletion as done.

## Security module

The security module collects findings from several sources and emits one `repo.findings` event per repository. The status server compares it with the open findings it knows and derives `finding.new` and `finding.resolved` events.

| Source | What it checks | Severity |
|---|---|---|
| `dependabot-alert` | Open Dependabot alerts | From the advisory: critical, high, medium (moderate), else low |
| `code-scanning` | Open code scanning alerts | From the rule's security severity, else error = high, warning = medium, else low |
| `secret-scanning` | Open secret scanning alerts (the secret value is never copied) | high |
| `hygiene` | Repository settings and files | see below |
| `workflow` | Static audit of `.github/workflows/*.yml` | see below |
| `trivy` | `trivy fs` vulnerability and misconfiguration scan | From the scanner |
| `gitleaks` | Secrets in the working tree | high |
| `osv` | `osv-scanner` against the OSV database | From the database, else medium |

Hygiene rules:

| Rule | Severity |
|---|---|
| `no-branch-protection`: the default branch is not protected | medium |
| `secret-scanning-disabled` | medium |
| `dependabot-alerts-disabled` | medium |
| `no-dependabot-config`: no `.github/dependabot.yml` | low |
| `no-security-md`: no `SECURITY.md`, `.github/SECURITY.md` or `docs/SECURITY.md` | low |

Workflow rules:

| Rule | Severity |
|---|---|
| `prt-head-checkout`: a `pull_request_target` workflow checks out the PR head | high |
| `permissions-broad`: `write-all` permissions, or a job without any permissions block | medium |
| `unpinned-action`: an action or reusable workflow not pinned to a full commit SHA (Docker actions need a digest) | low |
| `workflow-parse-error`: the YAML could not be parsed | low |

### Local scanners

trivy, gitleaks and osv-scanner run on a fresh shallow clone of the default branch, at most once every `security.localScanIntervalHours` (default 24) per repository, and only within the first 60 minutes of a run. Each scanner has a 10-minute timeout.

A scanner that fails reports one low `scanner-error` finding for its source. Its source is then left out of that run, so its earlier findings stay open instead of being marked resolved. The same rule applies to GitHub alert types that are disabled: they never resolve findings.

Findings with severity `critical` or `high` turn the desktop tray icon red and fire a notification.

## The widget

The web widget is served by the status server at the root of your host. It loads a snapshot from `/state`, then follows the live event stream at `/stream`, so it updates within a second or two while a run is in progress.

![gh-maintainer web widget in dark mode with the approval queue, repository tiles, security counts by severity and the activity feed](../../../assets/screenshots/widget-dark.png)

The widget follows your system's light or dark theme:

![gh-maintainer web widget in light mode](../../../assets/screenshots/widget-light.png)

### Header

The header shows the agent state (`idle`, `running · N repos done`, or an error after an aborted or failed run), when the last run started, a **DRY-RUN** badge in dry-run mode, and the connection state: `live`, `connecting` or `offline · reconnecting`.

![gh-maintainer widget during a run, showing the running state and repositories being processed](../../../assets/screenshots/widget-running.png)

### Approvals

Every open approval shows a reason chip, the PR title, a link to the PR, and **Approve** and **Reject** buttons:

- **`major`**: a major or unparseable version bump, or a bump type not in `autoMergeTypes`.
- **`manual fix`**: a PR with a commit that is not Dependabot's, for example the merge commit you pushed from the [fix console](#fix-manually). It is also the reason for a PR that has such a commit and is otherwise green.
- **`conflict fix`**: no longer created. An approval with this reason that is still open from an older version keeps it until it is closed.

### Conflicts

Shown only while a Dependabot PR is stuck. Each row has a `conflict` or `behind` chip, the repository, PR number and title (linked), and where the PR is on the ladder, for example "rebase requested 3h 0m ago · recreate in 21h 0m", "recreate requested 1h 0m ago · manual fix in 23h 0m" or "needs manual fix". A row at **needs manual fix** has a **Fix manually** button that opens the [fix console](#fix-manually). For a conflict, the files that conflict fold out below: the first 20, then "+N more".

### Repos

Each repository is a block in a small isometric "city", coloured and raised by the status of its last run: low green blocks are healthy, taller amber ones pending, the tallest red ones failing. Point at a block (or focus it with the keyboard) to see its name and status below the city; the city tilts slightly with the mouse.

| Status | Meaning |
|---|---|
| `ok` | Nothing pending |
| `pending` | Something waits: an approval, a pending PR, or the repository was interrupted by a rate limit |
| `failing` | Reserved: the agent no longer reports it (it used to flag a failed AI fix) |
| `error` | The repository failed with `repo.error`; hover for the message |

The heading counts failing and pending repositories.

### Security

The total number of open findings and a key per severity (critical, high, medium, low). Press a key to list those findings, with links to the alert where one exists; a critical key glows while it has findings.

### Activity

Recent activity grouped by run, newest run first. Each run is a card with its start time, duration and totals (merged, approvals, pruned branches, errors); a running run pulses and shows **live**. Only the newest run is open; select an older run to expand it.

Inside a run, every repository that did something sits on a branch line with its result (`ok`, `pending`, `error`, `running`) and how long ago it was last active. Its events hang below it with an icon each: merges, deleted branches, rebase requests, approvals, findings and errors. Messages wrap instead of being cut off, and approval PR numbers link to GitHub. Repositories that only scanned and had nothing to do are summed up in one line.

The filter chips (**All**, **Changes**, **Approvals**, **Findings**, **Errors**, each with a count) narrow the list to one kind of event. The layout adapts to the panel's own width, so it also reads well in the narrow desktop window.

### Run now

With the [run-now component](/gh-maintainer/guides/installation/#run-now-optional), the dashboard shows a **Run now** button. It starts an agent run right away and shows the Job's name. While another run is active it answers `a run is already active` and starts nothing. The click appears in the activity feed as `run requested manually`, and the run itself shows in the run history with a **manual** badge. Without the component the button is not shown.

### Housekeeping

The **Housekeeping** page (`#/housekeeping`) is a read-only report. gh-maintainer never deletes, closes or comments on anything here. Each agent run reads four things per repository and the page shows the latest result, with "scanned" and how long ago for each repository:

- **Old workflow runs:** how many workflow runs are older than `housekeeping.workflowRunDays` (default 30 days) and the date of the oldest one. GitHub caps this count (observed: 2,500), and the oldest date is only known for up to 1,000 old runs.
- **Stale pull requests:** open pull requests without activity for `housekeeping.staleDays` (default 60 days), stalest first. Draft pull requests and pull requests opened by Dependabot are left out.
- **Stale issues:** open issues without activity for the same `staleDays`, stalest first. Pull requests are never listed as issues.
- **Branch protection:** an audit of the default branch. The findings are no protection, no required review, no required checks, force pushes allowed and deletion allowed.

Each list shows at most `housekeeping.maxItems` entries (default 20) per section; titles are cut to 200 characters and scrubbed of secrets. The agent looks at the oldest 100 items of each kind. A plus sign, for example "20+", appears when those 100 items include at least one stale item and the page was full, because more may exist. When all 100 oldest items are Dependabot PRs or drafts, the section shows "Nothing to report". The protection section says "N of M repos have findings".

A section the token cannot read shows "not available" with a reason: access denied, not found (404) or could not be read (any other error). Other sections of the same repository still show. A branch without protection is not an error: it is reported as the finding "no protection". An empty report reads "No data yet. Run the agent once."

This needs the **Actions** and **Issues** token permissions, see [Token permissions](/gh-maintainer/guides/installation/#github-fine-grained-token-github_token). Set `housekeeping.enabled: false` to stop scanning. The page then keeps the last rows it has and does not refresh them. See the [configuration reference](/gh-maintainer/reference/configuration/#housekeeping).

### Agent config

The **Agent config** tab shows the configuration the agent runs with, read-only: owner, live or dry-run mode, which repositories are included or excluded, which Dependabot update types are merged automatically, the stale-branch rules, the stuck-PR ladder and the local scan interval. The status server reads it from the same `gh-maintainer-config` ConfigMap as the agent (via [`GET /info`](/gh-maintainer/reference/events/#get-info)), so it always matches what the next run uses. To change it, edit your overlay; see the [configuration reference](/gh-maintainer/reference/configuration/).

![gh-maintainer widget Agent config tab showing owner, dry-run mode, repository filters, Dependabot auto-merge types, stale branch rules and scan interval](../../../assets/screenshots/widget-config.png)

### About

The **About** tab shows the server's version and commit, the owner, the server's uptime and links to the documentation and the GitHub repository.

## Approvals

### Approve

**Approve** asks the status server to merge the PR. The server re-checks the PR on GitHub first:

| Check | If it fails |
|---|---|
| The PR is still open and not merged | 409 `pr already merged` or `pr closed`, and the approval is closed |
| All checks are green | 409 `checks not green`, the approval stays open |
| GitHub reports it mergeable | 409 `not mergeable`, the approval stays open |
| `mergeable_state` is `clean` or `has_hooks` | 409 `blocked by branch protection`, the approval stays open |

Then it merges the PR with the configured `dependabot.mergeMethod` (squash by default; squash too if the config cannot be read), pinned to the head SHA it just checked, and emits `pr.merged`. If the PR changed in between, the answer is 409 `pr changed, re-check`. If the repository forbids the method, the answer is 409 `merge method not allowed on this repo` and the approval stays open. Clicking twice, or approving an approval that is no longer open, gives 409 `approval in progress` or `approval not open`.

A `blocked by branch protection` answer means GitHub would refuse the merge: give the required review or update the branch on GitHub, then approve again.

:::caution
**Approve merges for real, even in dry-run mode.** Dry run only affects the agent, not your clicks in the widget.
:::

### Reject

**Reject** opens a small form with an optional reason (up to 500 characters). Confirm with **Reject**. The server posts a comment on the PR, `gh-maintainer: approval closed without merging. Reason: <reason>`, and marks the approval `rejected`. The PR itself stays open on GitHub.

### How a reject sticks

The agent re-requests open approvals on every run. A request for a rejected PR with the same title and reason is stored with `data.ignored: true` and hidden, and it does not notify. The approval comes back when the request changes: a new Dependabot version (a new title) or a new reason (for example `major` becomes `manual-fix`). To undo a reject, merge or close the PR on GitHub.

### Stale approvals close themselves

If you merge or close a PR directly on GitHub, its approval would stay open in the widget. The status server cleans this up:

- after every agent run, when it receives `run.finished`, and
- when the status server starts.

It checks every open approval on GitHub and emits `approval.closed` with reason `pr already merged` or `pr closed` for each PR that is gone. Clicking **Approve** on such an approval has the same effect.

## Dry-run mode

With `dryRun: true`, the shipped default, every write to GitHub is replaced by an `action.would_*` event and nothing changes on GitHub:

| Event | Meaning |
|---|---|
| `action.would_merge` `{pr, method, sha}` | A green patch/minor Dependabot PR would be squash-merged |
| `action.would_delete_branch` `{branch}` | A merged or stale branch would be deleted |
| `action.would_comment` `{pr, body}` | A comment would be posted, such as `@dependabot rebase` |

Some things are real in dry run, too:

- Findings and approval requests (`approval.requested`) are recorded and shown.
- **Approve** in the widget really merges.

The widget shows a **DRY-RUN** badge while the latest run was a dry run.

Run in dry run for about a week. Each day, check the feed:

- Would any `would_delete_branch` hit a branch you want to keep? Add it to `branches.keep`.
- Are the `would_merge` targets really safe patch and minor bumps?

Then [switch to live mode](/gh-maintainer/guides/installation/#switch-from-dry-run-to-live).

## Rate limits and time budgets

- Before each repository, the agent checks the token's remaining REST quota. Below 100 requests, or on a rate-limit error anywhere, it emits `run.rate_limited` (with `remaining`, which may be `null`), marks the interrupted repository `pending`, finishes the run and continues on the next schedule.
- No new local scan starts after 60 minutes of run time.

An occasional `run.rate_limited` on a first run across many repositories is normal.
