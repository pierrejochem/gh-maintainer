# Changelog

All notable changes to gh-maintainer. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.7.0] - 2026-12-23

### Added

- Housekeeping page (`#/housekeeping`, `GET /housekeeping`, event
  `housekeeping.repo`): a read-only report of old workflow runs, stale pull
  requests and issues, and a default-branch protection audit per repository.
  New config section `housekeeping` (`enabled: true`, `workflowRunDays: 30`,
  `staleDays: 60`, `maxItems: 20`). The base Ingress routes `/housekeeping`
  (Exact); apply the manifests to use it. With `enabled: false` the page keeps
  its last rows.

### Changed

- The GitHub token needs two more read-only permissions for Housekeeping:
  **Actions** and **Issues**. Existing installs must add them, or the matching
  sections show "not available".

## [1.6.0] - 2026-12-23

### Added

- Run now (opt-in `deploy/components/run-now`). The widget dashboard gets a
  **Run now** button that starts an agent run outside the schedule by creating
  a Job from the CronJob's template (`POST /run-now`). It never starts a second
  run while another agent Job is active (`409` instead), and manual clicks are
  serialised. A scheduled run that fires while a manual run is still going can
  overlap it; the earlier run is then marked aborted. New event `run.requested`, new `/info`
  `capabilities.runNow`, env `RUN_NOW_CRONJOB` and `RUN_NOW_NAMESPACE`. The
  component grants the status server `jobs: create, list` and `cronjobs: get`
  in its namespace; Job create cannot be limited by name, the same class of
  privilege as the fix console. Manual runs carry `trigger: manual`.
- Run history: `GET /runs`, `GET /runs/:id` and a Runs view in the widget.
- Policy preview: `POST /preview` and a widget panel that shows what the
  Dependabot policy would do with the open PRs.
- `GET /metrics`: Prometheus metrics, in-cluster only.
- `run.started` carries `trigger` (`manual` or `schedule`); the run history
  shows a **manual** badge.

### Changed

- The base Ingress routes `/runs` (Prefix) and `/preview` (Exact); apply the
  manifests to use run history and policy preview.
- The `status-server` ServiceAccount moved from the fix-console component into
  the base manifests. Installs without the fix console roll the status-server
  pod once on the first apply (the Deployment now sets `serviceAccountName`).
  The agent CronJob's jobTemplate carries the label `app: gh-maintainer-agent`.

## [1.5.1] - 2026-12-23

### Fixed

- Approve now merges with `dependabot.mergeMethod` instead of always
  squashing. Behaviour change for installs configured with `merge` or
  `rebase`: Approve used to squash anyway. The config is read on every click
  and falls back to squash (with a warning in the log) when unreadable. If
  the repository does not allow the method, Approve answers 409 `merge method
  not allowed on this repo` and leaves the approval open.

## [1.5.0] - 2026-12-06

### Added

- Manual fix console. A Dependabot PR that stays stuck (conflict or out of
  date) is handed to you after `dependabot.conflicts.manualAfterHours` (48,
  must exceed `recreateAfterHours`): new event `pr.manual_required`, ladder
  step 3, "needs manual fix" in the widget's Conflicts panel. The **Fix
  manually** button asks for a terminal token and opens a terminal in a
  per-session pod that has cloned the PR branch and started the merge of the
  base. You resolve the conflicts, `git add`, `git commit`, `git push origin
  HEAD`; the next agent run puts the PR in the approval queue (`manual-fix`).
  Press Esc twice to leave the terminal. A session idles out after 30 minutes
  and ends after 55 minutes (the GitHub token is revoked when it ends); one session per PR, one console at a time per
  session (a second window takes over).
- The pod runs the new image `gh-maintainer-fix-shell` as a non-root user with
  no service account token, egress only to DNS and public port 443, and a
  GitHub App token for one repository (1 hour, Contents write; no Workflows,
  so `.github/workflows` changes are refused).
- Opt-in kustomize component `deploy/components/fix-console` (RBAC, the
  `/fix-sessions` ingress path, the egress NetworkPolicy), enabled in
  `deploy/overlays/pjo-vpn`. New Secret keys `TERMINAL_TOKEN`,
  `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY`, and status-server variables
  `TERMINAL_TOKEN`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_FILE`,
  `FIX_SHELL_IMAGE` and `POD_NAMESPACE`. With none of the four required ones
  set the terminal is off (`503 terminal disabled`); with only some set the
  status server exits at start.
- `pr.conflict` carries `headRef` and `baseRef`.
- Security model: a section on the console (remote code execution behind two
  secrets, ticket and origin checks) and the recommendation to enable Pod
  Security Admission (`restricted`) on the namespace, which this repository
  does not apply.

### Docs

- Screenshots show the previous UI and are regenerated with
  `pnpm --filter @ghm/docs-site screenshots` at release.

### Changed

- **Breaking:** the AI fixer is removed. The `fixer.*` config section is gone
  and `dependabot.conflicts.fixAfterHours` is renamed `manualAfterHours`. The
  config is validated strictly, so a config that still contains `fixer:` or
  `fixAfterHours` is rejected at startup: remove them before you upgrade.
- **Breaking:** the approval reason `ai-fix` is renamed `manual-fix`. The
  reason `conflict-fix` is no longer created; old open approvals keep it.
- **Breaking:** the events `pr.fix_pushed`, `pr.fix_failed` and
  `action.would_push_fix` are removed, `GET /fix-attempts/:repo/:pr` is
  removed, and the `fixes` totals of `repo.done` and `run.finished` are gone.
  `pr.conflict` no longer has `blocked` or `fixOutcome`, and its `nextStep` is
  `recreate`, `manual` or `null`.
- A Dependabot PR with failing checks stays pending (`pr.pending` reason
  `checks-failed`); nothing changes on it. A PR with a foreign commit goes to
  approval as `manual-fix`; when it is stuck it goes straight to the
  hand-over.
- `CLAUDE_CODE_OAUTH_TOKEN` is no longer used and can be deleted from the
  Secret; the agent image no longer contains Claude Code. The token also no
  longer needs the Actions permission.
- Stored conflict rows keep working. New columns are added by migration;
  `headRef` and `baseRef` appear after the next agent run.

### Upgrading

1. Remove `fixer:` and `fixAfterHours` from your overlay's config.
2. To use the console, create the three Secret keys and the GitHub App
   **before** you apply the new manifests (otherwise the status server stays in
   `CreateContainerConfigError`), pin `FIX_SHELL_IMAGE` to the release, and
   make the GHCR package `gh-maintainer-fix-shell` public.
3. Re-apply `deploy/base/namespace.yaml`: it now labels the namespace
   `pod-security.kubernetes.io/enforce: restricted` (try
   `kubectl label --dry-run=server --overwrite namespace gh-maintainer
   pod-security.kubernetes.io/enforce=restricted` first).

## [1.4.1] - 2026-12-03

### Fixed

- Release assets: only the app's own desktop bundles, no longer Tauri's
  `linuxdeploy` tools.
- Widget Config view: the Dependabot card shows the stuck-PR ladder
  (`dependabot.conflicts`), which 1.4.0 left out.

## [1.4.0] - 2026-12-03

### Added

- Conflict ladder for stuck Dependabot PRs (`mergeable_state` `dirty` or
  `behind`): `@dependabot rebase` at once, `@dependabot recreate` after
  `dependabot.conflicts.recreateAfterHours` (24), then an AI conflict fix after
  `dependabot.conflicts.fixAfterHours` (48). The fix merges the base branch
  in, resolves the conflicts and goes to the approval queue with the new
  reason `conflict-fix`. A PR with foreign commits goes straight to the fix.
  The fix is retried after `fixer.cooldownHours` while the PR stays stuck;
  two steps are at least 4 hours apart. It stops without running Claude when
  the base changed `.github/workflows` (the token cannot push workflows) or
  when the conflicts are under `.github/`.
- Events `pr.conflict` (with the conflicting files from a `git merge-tree`
  test merge) and `pr.conflict_resolved`; `pr.rebase_requested` carries
  `command`, and conflict fixes carry `kind: conflict`.
- Widget: a Conflicts panel with each stuck PR, its ladder step and its
  conflicting files. The desktop tray notifies about `conflict-fix` approvals.

### Changed

- A conflicting Dependabot PR gets `@dependabot rebase` once per stuck
  episode instead of on every run.
- An out-of-date (`behind`) Dependabot PR is rebased instead of waiting as
  `blocked`; a conflicting PR with foreign commits is resolved before it goes
  to approval. A stuck PR marks its repository `pending`.

## [1.3.0] - 2026-12-02

### Added

- `dependabot.minReleaseAgeHours`: an update that would be auto-merged waits
  until its PR is this many hours old (pending reason `too-new`). Default `0`,
  no wait.
- `dependabot.overrides`: per-repository and per-dependency `autoMergeTypes`
  and `minReleaseAgeHours`. Each setting comes from the first matching
  override that sets it; patterns ignore case. An override with
  `autoMergeTypes: []` also holds allow-listed commit bumps for approval.
- The widget's config view shows the release age, the overrides and the
  configured merge method.

### Fixed

- Below 1.0.0, a minor bump (`0.1.0` to `0.2.0`) and any `0.0.x` change are now
  classified as `major` and need approval; so does a downgrade.
- The agent ignored `dependabot.mergeMethod` and always squash-merged. The
  **Approve** button still squash-merges.

## [1.2.0] - 2026-11-29

### Added

- `dependabot.commitBumps`: dependencies whose git-commit bumps
  (``Bump kiosk-kit from `ef323d4` to `76052bf` ``) are merged automatically
  when green, like a patch. Default: none, so every other commit bump still
  needs approval. The widget's config view lists them.

### Changed

- Versions with identical SemVer build metadata on both sides
  (`1.2.1+spec-1.1.0` to `1.2.3+spec-1.1.0`) are classified without it, so such
  a patch bump is auto-merged. A change in build metadata still needs approval.

### Security

- Desktop app: Tauri 2.13 (gtk 0.19, glib 0.22) replaces glib 0.18, which had
  an unsoundness in `VariantStrIter` (fixed in glib 0.20.0).

## [1.1.1] - 2026-11-29

### Fixed

- A GitHub API read (GET/HEAD) that fails with a 5xx ("Server Error") is
  retried once after 2 seconds, so a single GitHub blip no longer fails a
  repository for the whole run. Writes are not retried on 5xx, because the
  first attempt may have taken effect.

## [1.1.0] - 2026-11-29

### Changed

- Widget Activity panel redesigned: activity is grouped by run (start time,
  duration, totals, live pulse; older runs collapsible) and by repository
  (result, age, events with icons). Messages wrap instead of being cut off,
  approval PR numbers link to GitHub, and scan bookkeeping is folded into a
  single "nothing to do" line.
- Filter chips with counts: All, Changes, Approvals, Findings, Errors.
- The Activity layout follows the panel's own width, so it reads well in the
  narrow desktop window and on phones.

## [1.0.0] - 2026-11-29

First stable release.

### Agent (Kubernetes CronJob, every 2 hours)

- Auto-merges green patch and minor Dependabot pull requests with a squash
  merge pinned to the checked head commit.
- Repairs failing Dependabot pull requests with headless Claude Code in a
  sandbox (no `.github/` changes, no secrets in the diff, time, turn and
  cooldown limits, optional repository allow-list). AI fixes are never merged
  automatically.
- Queues major bumps, AI fixes and PRs with foreign commits as approvals.
- Requests a Dependabot rebase for PRs with merge conflicts.
- Deletes stale branches (no open PR, older than `staleDays`) and branches
  whose PR was merged; protected and `keep` patterns are never touched.
- Security checks: Dependabot, code scanning and secret scanning alerts,
  repository hygiene and a GitHub Actions workflow audit on every run; local
  trivy, gitleaks and osv-scanner scans at most once per `localScanIntervalHours`.
- Dry-run mode that turns every write into an `action.would_*` event.

### Status server and web widget

- Event ingest, SQLite store, live Server-Sent Events stream, approve and
  reject with re-checks (green, mergeable, branch protection).
- Approvals whose PR was merged or closed elsewhere close automatically after
  every run and at server start.
- `GET /info`: server version and commit, owner and the live agent config.
- Web widget: approval queue, isometric repository city, severity keys with
  finding lists, commit-graph activity feed, and the Agent config and About
  views. Light and dark theme.

### Desktop app (Linux, macOS, Windows)

- Tray app with five states (idle, running, approvals waiting,
  critical/error, disconnected) and native notifications.
- Settings screen with connection test, notifications, start at login and
  always on top; About window; single instance; close to tray.
- Packages: `.deb`, AppImage, universal `.dmg`, `.msi` and NSIS installer.

### Deployment

- Install-neutral kustomize base, opt-in components for Traefik basic auth
  and a cert-manager private CA, and a copyable example overlay. The owner has
  no default and must be a valid GitHub login.
- linux/amd64 images on GHCR with SBOM and build provenance:
  `ghcr.io/pierrejochem/gh-maintainer-agent` and
  `ghcr.io/pierrejochem/gh-maintainer-status-server`.

### Documentation

- Documentation site with quick start, installation guide, user manual,
  desktop guide, operations, troubleshooting, configuration, events and
  security reference: https://pierrejochem.github.io/gh-maintainer/

[1.7.0]: https://github.com/pierrejochem/gh-maintainer/releases/tag/v1.7.0
[1.6.0]: https://github.com/pierrejochem/gh-maintainer/releases/tag/v1.6.0
[1.5.1]: https://github.com/pierrejochem/gh-maintainer/releases/tag/v1.5.1
[1.5.0]: https://github.com/pierrejochem/gh-maintainer/releases/tag/v1.5.0
[1.4.1]: https://github.com/pierrejochem/gh-maintainer/releases/tag/v1.4.1
[1.4.0]: https://github.com/pierrejochem/gh-maintainer/releases/tag/v1.4.0
[1.3.0]: https://github.com/pierrejochem/gh-maintainer/releases/tag/v1.3.0
[1.2.0]: https://github.com/pierrejochem/gh-maintainer/releases/tag/v1.2.0
[1.1.1]: https://github.com/pierrejochem/gh-maintainer/releases/tag/v1.1.1
[1.1.0]: https://github.com/pierrejochem/gh-maintainer/releases/tag/v1.1.0
[1.0.0]: https://github.com/pierrejochem/gh-maintainer/releases/tag/v1.0.0
