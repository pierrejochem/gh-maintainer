#!/usr/bin/env bash
# Tests for scripts/lib/seed-checks.sh (the seed script's safety checks and test.js).
# Never runs the seed script and never contacts GitHub: `gh` is a shell stub.
# Usage: bash scripts/seed-sandbox.test.sh
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/seed-checks.sh
source "$here/lib/seed-checks.sh"

fails=0
ok() { echo "ok   $1"; }
ko() { echo "FAIL $1" >&2; fails=$((fails + 1)); }
expect_ok() { if "${@:2}" 2>/dev/null; then ok "$1"; else ko "$1"; fi; }
expect_fail() { if "${@:2}" 2>/dev/null; then ko "$1"; else ok "$1"; fi; }

# --- valid_owner
expect_ok 'owner pierrejochem' valid_owner pierrejochem
expect_ok 'owner with digits and dash' valid_owner my-org-42
expect_fail 'owner empty' valid_owner ''
expect_fail 'owner with slash' valid_owner 'evil/repo'
expect_fail 'owner with space' valid_owner 'a b'
expect_fail 'owner with dot-dot' valid_owner '..'
expect_fail 'owner with shell metachar' valid_owner 'a;rm'
expect_fail 'owner with newline' valid_owner $'a\nb'

# --- require_private (gh stubbed)
GH_REPLY=''
GH_EXIT=0
gh() { [[ "$*" == "repo view o/r --json isPrivate --jq .isPrivate" ]] || { echo "unexpected gh $*" >&2; return 99; }; echo "$GH_REPLY"; return "$GH_EXIT"; }
GH_REPLY=true; expect_ok 'private repo accepted' require_private o/r
GH_REPLY=false; expect_fail 'public repo refused' require_private o/r
GH_REPLY=''; GH_EXIT=1; expect_fail 'unreadable visibility refused' require_private o/r
GH_EXIT=0

# --- test.js fails for every lodash except 4.17.20
if command -v node >/dev/null 2>&1; then
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  sandbox_test_js >"$tmp/test.js"
  for v in 4.17.20 4.17.21 4.17.19 5.0.0; do
    mkdir -p "$tmp/node_modules/lodash"
    echo "module.exports = { VERSION: '$v' };" >"$tmp/node_modules/lodash/index.js"
    if (cd "$tmp" && node test.js >/dev/null 2>&1); then res=pass; else res=fail; fi
    want=fail; [[ "$v" == 4.17.20 ]] && want=pass
    if [[ "$res" == "$want" ]]; then ok "test.js with lodash $v: $res"; else ko "test.js with lodash $v: $res (want $want)"; fi
  done
else
  echo "skip test.js checks: node not found"
fi

if [[ "$fails" -gt 0 ]]; then echo "$fails failed" >&2; exit 1; fi
echo "all passed"
