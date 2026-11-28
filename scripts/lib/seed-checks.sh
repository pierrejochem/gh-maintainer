# shellcheck shell=bash
# Helpers for scripts/seed-sandbox.sh, kept separate so scripts/seed-sandbox.test.sh
# can test them without running the seed script (and without contacting GitHub).
# Sourced, not executed.

# valid_owner OWNER: 0 when OWNER is a plain GitHub login (letters, digits, '-').
valid_owner() {
  [[ "${1-}" =~ ^[A-Za-z0-9-]+$ ]]
}

# require_private REPO: 0 when `gh` reports REPO as private; prints why and returns 1 otherwise.
# Never seed (write to) an existing public or internal repo.
require_private() {
  local private
  private="$(gh repo view "$1" --json isPrivate --jq .isPrivate)" || {
    echo "could not read the visibility of $1" >&2
    return 1
  }
  if [[ "$private" != "true" ]]; then
    echo "refusing: $1 exists and is not private" >&2
    return 1
  fi
}

# sandbox_test_js: the seeded test.js. It fails for any lodash other than 4.17.20,
# so every Dependabot bump (4.17.21 or later) breaks CI.
sandbox_test_js() {
  cat <<'JS'
// Simulates a breaking dependency bump: passes only on lodash 4.17.20.
const _ = require('lodash');
if (_.VERSION !== '4.17.20') {
  console.error(`lodash ${_.VERSION} breaks this project (simulated breaking change)`);
  process.exit(1);
}
console.log(`ok: lodash ${_.VERSION}`);
JS
}
