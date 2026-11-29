#!/usr/bin/env bash
# Creates and seeds the PRIVATE sandbox repo $OWNER/gh-maintainer-sandbox
# for the gh-maintainer end-to-end dry run (docs/RUNBOOK.md, "Sandbox e2e").
#
# Idempotent: if the repo exists it is not recreated, and only missing pieces
# are seeded. Every step checks the remote first. Works in a fresh
# `mktemp -d` clone and never touches the repository you run it from.
#
# Seeds:
#   main                                   package.json (lodash 4.17.20, exact) + package-lock.json,
#                                          test.js (fails on any lodash but 4.17.20), .github/workflows/ci.yml
#                                          (actions/checkout@v4, no `permissions`), .github/dependabot.yml
#                                          (npm, weekly). No SECURITY.md on purpose.
#   old-feature                            one commit backdated ~120 days (author + committer date)
#   merged-feature                         a PR that is merged; the branch is kept (stale-after-merge)
#   dependabot/npm_and_yarn/lodash-4.17.21 PR "Bump lodash from 4.17.20 to 4.17.21"; its CI fails
#
# NOTE: that "Dependabot" PR is authored by YOU (the gh user), not by
# dependabot[bot]. The agent only processes PRs whose author is dependabot[bot],
# so the e2e run will NOT treat it as a Dependabot PR (no merge/fix/approval).
# To exercise the real Dependabot path, .github/dependabot.yml enables
# Dependabot version updates (npm, weekly); first close the fake PR and delete
# its branch, or Dependabot's own branch name collides with it.
#
# Requires: gh (authenticated, with the `workflow` scope to push ci.yml:
# `gh auth refresh -s workflow`), git (with user.name/user.email), npm (to write
# the lockfiles), GNU date.
#
# Safety: OWNER must match ^[A-Za-z0-9-]+$, and an existing repo is only seeded
# when it is private. Checks live in scripts/lib/seed-checks.sh and are tested
# by scripts/seed-sandbox.test.sh (which never contacts GitHub).
#
# Usage: scripts/seed-sandbox.sh [--yes]
#   --yes   skip the confirmation prompt
#   OWNER   env, defaults to the account `gh` is logged in as
set -euo pipefail

# shellcheck source=scripts/lib/seed-checks.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/seed-checks.sh"

usage() { echo "usage: $0 [--yes]" >&2; exit 2; }

assume_yes=false
for arg in "$@"; do
  case "$arg" in
    --yes | -y) assume_yes=true ;;
    -h | --help) usage ;;
    *) echo "unknown argument: $arg" >&2; usage ;;
  esac
done

OWNER="${OWNER:-$(gh api user --jq .login)}"
valid_owner "$OWNER" || { echo "invalid OWNER (want letters, digits and '-' only): $OWNER" >&2; exit 2; }
REPO="$OWNER/gh-maintainer-sandbox"
BASE=main
OLD_BRANCH=old-feature
MERGED_BRANCH=merged-feature
DEP_BRANCH=dependabot/npm_and_yarn/lodash-4.17.21
DEP_TITLE="Bump lodash from 4.17.20 to 4.17.21"

for cmd in gh git npm date; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "missing required command: $cmd" >&2; exit 1; }
done
gh auth status >/dev/null 2>&1 || { echo "gh is not authenticated (run: gh auth login)" >&2; exit 1; }
OLD_DATE="$(date -u -d '120 days ago' +%Y-%m-%dT%H:%M:%SZ)" \
  || { echo "GNU date is required (date -d)" >&2; exit 1; }

# Read-only check before asking.
repo_exists=false
if gh repo view "$REPO" >/dev/null 2>&1; then repo_exists=true; fi

if [[ "$repo_exists" == true ]]; then
  # Never seed (push to, open PRs on) an existing public or internal repo.
  require_private "$REPO" || exit 1
  echo "Repo $REPO exists: missing pieces will be seeded, nothing is recreated."
else
  echo "Repo $REPO does not exist: it will be created as a PRIVATE repo and seeded."
fi
if [[ "$assume_yes" != true ]]; then
  ans=""
  read -r -p "Create/seed $REPO? [y/N] " ans || ans=""
  case "$ans" in
    y | Y | yes | YES) ;;
    *) echo "aborted" >&2; exit 1 ;;
  esac
fi

# ---- writes start here
if [[ "$repo_exists" != true ]]; then
  echo "==> creating private repo $REPO"
  gh repo create "$REPO" --private --description "gh-maintainer e2e sandbox (seeded by scripts/seed-sandbox.sh)"
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
work="$tmp/sandbox"
gh repo clone "$REPO" "$work" -- --quiet
cd "$work"

remote_has_branch() { git ls-remote --exit-code --heads origin "$1" >/dev/null 2>&1; }
# Number of PRs (any state) whose head is branch $1 and whose state is $2 (open|merged|closed|all).
pr_count() { gh pr list --repo "$REPO" --head "$1" --state "$2" --json number --jq 'length'; }
commit_if_staged() { git diff --cached --quiet || git commit --quiet -m "$1"; }

write_base_files() {
  [[ -f package.json ]] || cat >package.json <<'EOF'
{
  "name": "gh-maintainer-sandbox",
  "version": "1.0.0",
  "private": true,
  "description": "Sandbox for gh-maintainer end-to-end runs",
  "scripts": {
    "test": "node test.js"
  },
  "dependencies": {
    "lodash": "4.17.20"
  }
}
EOF
  [[ -f test.js ]] || sandbox_test_js >test.js
  [[ -f package-lock.json ]] || npm install --package-lock-only --ignore-scripts --no-audit --no-fund --silent
  mkdir -p .github/workflows
  # Intentionally unpinned action and no `permissions` key (expected findings).
  [[ -f .github/workflows/ci.yml ]] || cat >.github/workflows/ci.yml <<'EOF'
name: ci
on:
  push:
    branches: [main]
  pull_request:
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
      - run: npm test
EOF
  [[ -f .github/dependabot.yml ]] || cat >.github/dependabot.yml <<'EOF'
version: 2
updates:
  - package-ecosystem: npm
    directory: /
    schedule:
      interval: weekly
EOF
  git add package.json package-lock.json test.js .github/workflows/ci.yml .github/dependabot.yml
}

# ---- main
if remote_has_branch "$BASE"; then
  git checkout --quiet "$BASE"
else
  # Empty repo: start main from scratch (first pushed branch becomes the default).
  git symbolic-ref HEAD "refs/heads/$BASE"
fi
write_base_files
commit_if_staged "chore: seed sandbox (lodash 4.17.20, ci workflow)"
if git rev-parse --verify --quiet HEAD >/dev/null; then
  echo "==> pushing $BASE"
  git push --quiet origin "$BASE"
fi

# ---- old-feature: tip commit backdated > 90 days
if remote_has_branch "$OLD_BRANCH"; then
  echo "==> $OLD_BRANCH exists, skipping"
else
  echo "==> creating $OLD_BRANCH (commit dated $OLD_DATE)"
  git checkout --quiet -B "$OLD_BRANCH" "$BASE"
  echo "Abandoned experiment." >OLD_FEATURE.md
  git add OLD_FEATURE.md
  GIT_AUTHOR_DATE="$OLD_DATE" GIT_COMMITTER_DATE="$OLD_DATE" git commit --quiet -m "wip: old feature"
  git push --quiet origin "$OLD_BRANCH"
fi

# ---- merged-feature: merged PR, branch kept
git fetch --quiet origin
if [[ "$(pr_count "$MERGED_BRANCH" merged)" -gt 0 ]]; then
  if remote_has_branch "$MERGED_BRANCH"; then
    echo "==> $MERGED_BRANCH has a merged PR, skipping"
  else
    # A previous non-dry run deleted it: restore it at the merged PR's head sha.
    pr="$(gh pr list --repo "$REPO" --head "$MERGED_BRANCH" --state merged --json number --jq '.[0].number')"
    sha="$(gh pr view "$pr" --repo "$REPO" --json headRefOid --jq .headRefOid)"
    echo "==> restoring $MERGED_BRANCH at $sha (PR #$pr)"
    git push --quiet origin "$sha:refs/heads/$MERGED_BRANCH"
  fi
else
  if ! remote_has_branch "$MERGED_BRANCH"; then
    echo "==> creating $MERGED_BRANCH"
    git checkout --quiet -B "$MERGED_BRANCH" "origin/$BASE"
    echo "Notes added by a merged PR." >NOTES.md
    git add NOTES.md
    git commit --quiet -m "docs: add notes"
    git push --quiet origin "$MERGED_BRANCH"
  fi
  if [[ "$(pr_count "$MERGED_BRANCH" open)" -eq 0 ]]; then
    gh pr create --repo "$REPO" --base "$BASE" --head "$MERGED_BRANCH" \
      --title "docs: add notes" --body "Seeded by gh-maintainer seed-sandbox.sh; merged so the branch is stale."
  fi
  echo "==> merging $MERGED_BRANCH PR (branch kept)"
  # GitHub computes mergeability asynchronously right after creation: retry briefly.
  for attempt in 1 2 3 4 5; do
    if gh pr merge "$MERGED_BRANCH" --repo "$REPO" --merge; then break; fi
    [[ "$attempt" -lt 5 ]] || { echo "could not merge the $MERGED_BRANCH PR; re-run this script" >&2; exit 1; }
    sleep 5
  done
fi

# ---- fake Dependabot PR (authored by you, see NOTE at the top)
git fetch --quiet origin
if remote_has_branch "$DEP_BRANCH"; then
  echo "==> $DEP_BRANCH exists, not re-pushing"
else
  echo "==> creating $DEP_BRANCH"
  git checkout --quiet -B "$DEP_BRANCH" "origin/$BASE"
  npm install lodash@4.17.21 --save-exact --package-lock-only --ignore-scripts --no-audit --no-fund --silent
  git add package.json package-lock.json
  git commit --quiet -m "$DEP_TITLE"
  git push --quiet origin "$DEP_BRANCH"
fi
if [[ "$(pr_count "$DEP_BRANCH" all)" -gt 0 ]]; then
  echo "==> a PR for $DEP_BRANCH already exists, skipping"
else
  gh pr create --repo "$REPO" --base "$BASE" --head "$DEP_BRANCH" --title "$DEP_TITLE" \
    --body "Simulated Dependabot bump (authored by a user, not dependabot[bot]). CI fails on purpose."
fi

echo "==> done: https://github.com/$REPO"
