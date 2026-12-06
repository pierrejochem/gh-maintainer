#!/bin/bash
# fix-shell entrypoint: leave a ready (conflicted) checkout at /work/$REPO,
# then idle as PID 1 so the terminal bridge can exec a shell into it.
# Env: REPO OWNER HEAD_REF BASE_REF (required), GIT_USER_NAME, GIT_USER_EMAIL
# (optional), FIX_SHELL_GIT_BASE (test hook, default https://github.com).
# The token is read from /secrets/token at use time by a git credential helper;
# it never appears in argv, the environment or the output.
set -euo pipefail

die() { echo "fix-shell: $1" >&2; exit "${2:-64}"; }

for v in REPO OWNER HEAD_REF BASE_REF; do
  [ -n "${!v:-}" ] || die "missing $v"
done
[ -f /secrets/token ] && [ -r /secrets/token ] && [ -s /secrets/token ] || die "missing /secrets/token"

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
  helper_tpl='!f() { h=; while IFS= read -r l; do case $l in host=*) h=${l#host=};; esac; done; [ "$h" = "__HOST__" ] || exit 0; echo username=x-access-token; printf "password=%s\n" "$(cat /secrets/token)"; }; f'
  git config --global "credential.$base.helper" "${helper_tpl/__HOST__/$host}"
  git config --global "credential.$base.useHttpPath" true
elif [[ "$base" != file://* ]]; then
  die "invalid FIX_SHELL_GIT_BASE"
fi
git config --global user.name "${GIT_USER_NAME:-gh-maintainer fix shell}"
git config --global user.email "${GIT_USER_EMAIL:-noreply@github.com}"
export GIT_TERMINAL_PROMPT=0

log "cloning $OWNER/$REPO ($HEAD_REF)"
git clone --single-branch --branch "$HEAD_REF" "$base/$OWNER/$REPO.git" "/work/$REPO" \
  || die "clone failed" 1
cd "/work/$REPO"
log "fetching $BASE_REF"
git fetch origin "+refs/heads/$BASE_REF:refs/remotes/origin/$BASE_REF" \
  || die "fetch failed" 1

rc=0
merge_out=$(git merge --no-ff --no-commit "origin/$BASE_REF" 2>&1) || rc=$?
echo "$merge_out"
if git rev-parse -q --verify MERGE_HEAD >/dev/null; then
  n=$(git diff --name-only --diff-filter=U | wc -l)
  log "ready, $n conflicted files"
elif [ "$rc" -ne 0 ] && [[ "$merge_out" != *"Already up to date"* ]]; then
  log "merge failed (${merge_out%%$'\n'*})"
else
  log "already up to date"
fi

cat <<HINT
fix-shell: 1. resolve the conflicts in the files listed by: git status
fix-shell: 2. git add <files>
fix-shell: 3. git commit
fix-shell: 4. git push origin HEAD
fix-shell: note: pushes touching .github/workflows are refused (the app token has no Workflows permission)
HINT

# bash stays PID 1 so SIGTERM ends the pod at once.
trap 'exit 0' TERM INT
sleep infinity &
wait $!
