#!/bin/bash
# fix-shell entrypoint: leave a ready (conflicted) checkout at /work/$REPO,
# then idle as PID 1 so the terminal bridge can exec a shell into it.
# Env: REPO OWNER HEAD_REF BASE_REF (required), GIT_USER_NAME, GIT_USER_EMAIL
# (optional), FIX_SHELL_GIT_BASE, FIX_SHELL_WORK, FIX_SHELL_SECRETS (test hooks,
# defaults https://github.com, /work, /secrets).
# When done (or when clone/fetch failed) it writes the summary and next steps to
# $WORK/.motd and then creates $WORK/.ready; the pod's readiness probe waits for
# .ready and the terminal bridge prints .motd before opening the shell.
# The token is read from /secrets/token at use time by a git credential helper;
# it never appears in argv, the environment or the output.
set -euo pipefail

work="${FIX_SHELL_WORK:-/work}"
secrets="${FIX_SHELL_SECRETS:-/secrets}"

# bash stays PID 1 so SIGTERM ends the pod at once, even during clone/fetch:
# long commands run in the background and are waited for, so the trap fires.
trap 'kill $(jobs -p) 2>/dev/null; exit 0' TERM INT

# run_cap FILE CMD...: run CMD in the background with output in FILE; returns its status.
run_cap() { local out=$1; shift; "$@" >"$out" 2>&1 & wait $!; }

die() { echo "fix-shell: $1" >&2; exit "${2:-64}"; }

for v in REPO OWNER HEAD_REF BASE_REF; do
  [ -n "${!v:-}" ] || die "missing $v"
done
[ -f "$secrets/token" ] && [ -r "$secrets/token" ] && [ -s "$secrets/token" ] || die "missing $secrets/token"

[[ "$REPO" =~ ^[A-Za-z0-9._-]{1,100}$ && "$REPO" != . && "$REPO" != .. ]] || die "invalid REPO"
[[ "$OWNER" =~ ^[A-Za-z0-9-]{1,39}$ ]] || die "invalid OWNER"

check_ref() {
  local name=$1 value=$2
  [[ "$value" != -* && "$value" != *[[:space:][:cntrl:]]* ]] || die "invalid $name"
  [[ "$value" != *..* && "$value" != *[~^:?*\[\\]* ]] || die "invalid $name"
  git check-ref-format --branch "$value" >/dev/null 2>&1 || die "invalid $name"
}
check_ref HEAD_REF "$HEAD_REF"
check_ref BASE_REF "$BASE_REF"

log() { echo "fix-shell: $*"; }
base="${FIX_SHELL_GIT_BASE:-https://github.com}"

mkdir -p "$HOME"
# The helper is scoped to the configured host and re-checks the host git asks
# about, so a redirect, extra remote or submodule on another host gets nothing.
# file:// (test hook) never asks for credentials, so no helper is configured.
if [[ "$base" =~ ^https://([A-Za-z0-9.-]+(:[0-9]{1,5})?)$ ]]; then
  host=${BASH_REMATCH[1]}
  helper_tpl='!f() { h=; while IFS= read -r l; do case $l in host=*) h=${l#host=};; esac; done; [ "$h" = "__HOST__" ] || exit 0; echo username=x-access-token; printf "password=%s\n" "$(cat __TOKEN__)"; }; f'
  helper_tpl=${helper_tpl/__TOKEN__/$secrets/token}
  git config --global "credential.$base.helper" "${helper_tpl/__HOST__/$host}"
  git config --global "credential.$base.useHttpPath" true
elif [[ "$base" != file://* ]]; then
  die "invalid FIX_SHELL_GIT_BASE"
fi
git config --global user.name "${GIT_USER_NAME:-gh-maintainer fix shell}"
git config --global user.email "${GIT_USER_EMAIL:-noreply@github.com}"
export GIT_TERMINAL_PROMPT=0

# idle_with MESSAGE...: publish the message as the motd, mark ready and idle.
# Used for clone/fetch failures so the user sees the reason in the terminal.
idle_with() {
  printf '%s\n' "$@" >"$work/.motd"
  touch "$work/.ready"
  sleep infinity &
  wait $!
}

tmp=$(mktemp)
log "cloning $OWNER/$REPO ($HEAD_REF)"
if ! run_cap "$tmp" git clone --single-branch --branch "$HEAD_REF" "$base/$OWNER/$REPO.git" "$work/$REPO"; then
  cat "$tmp"
  log "clone failed"
  idle_with "fix-shell: clone of $OWNER/$REPO ($HEAD_REF) failed: $(head -n1 "$tmp")" \
    "fix-shell: close this session and try again"
fi
cat "$tmp"
cd "$work/$REPO"
log "fetching $BASE_REF"
if ! run_cap "$tmp" git fetch origin "+refs/heads/$BASE_REF:refs/remotes/origin/$BASE_REF"; then
  cat "$tmp"
  log "fetch failed"
  idle_with "fix-shell: fetching $BASE_REF failed: $(head -n1 "$tmp")" \
    "fix-shell: the branch is cloned but not merged; close this session and try again"
fi
cat "$tmp"

rc=0
run_cap "$tmp" git merge --no-ff --no-commit "origin/$BASE_REF" || rc=$?
merge_out=$(cat "$tmp")
echo "$merge_out"
if git rev-parse -q --verify MERGE_HEAD >/dev/null; then
  n=$(git diff --name-only --diff-filter=U | wc -l)
  summary="ready, $n conflicted files"
elif [ "$rc" -ne 0 ] && [[ "$merge_out" != *"Already up to date"* ]]; then
  summary="merge failed (${merge_out%%$'\n'*})"
else
  summary="already up to date"
fi
log "$summary"

hint=$(cat <<HINT
fix-shell: 1. resolve the conflicts in the files listed by: git status
fix-shell: 2. git add <files>
fix-shell: 3. git commit
fix-shell: 4. git push origin HEAD
fix-shell: note: pushes touching .github/workflows are refused (the app token has no Workflows permission)
HINT
)
echo "$hint"
printf 'fix-shell: %s\n%s\n' "$summary" "$hint" >"$work/.motd"
touch "$work/.ready"

sleep infinity &
wait $!
