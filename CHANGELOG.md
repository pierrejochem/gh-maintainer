# Changelog

All notable changes to gh-maintainer. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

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

[1.4.1]: https://github.com/pierrejochem/gh-maintainer/releases/tag/v1.4.1
[1.4.0]: https://github.com/pierrejochem/gh-maintainer/releases/tag/v1.4.0
[1.3.0]: https://github.com/pierrejochem/gh-maintainer/releases/tag/v1.3.0
[1.2.0]: https://github.com/pierrejochem/gh-maintainer/releases/tag/v1.2.0
[1.1.1]: https://github.com/pierrejochem/gh-maintainer/releases/tag/v1.1.1
[1.1.0]: https://github.com/pierrejochem/gh-maintainer/releases/tag/v1.1.0
[1.0.0]: https://github.com/pierrejochem/gh-maintainer/releases/tag/v1.0.0
