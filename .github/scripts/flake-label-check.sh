#!/usr/bin/env bash
# Fails a PR with a `flake-test:` line but no flake label.
set -euo pipefail

body="${PR_BODY:-}"
labels="${LABELS:-}"

if [[ ",$labels," == *",flake-check,"* || ",$labels," == *",e2e-full-flake-check,"* ]]; then
  exit 0
fi

# Fenced lines are examples, not a claim about this PR.
if printf '%s\n' "$body" \
  | awk '/^[[:space:]]*(```|~~~)/ { fenced = !fenced; next } !fenced' \
  | grep -qiE '^[[:space:]]*flake-test:'; then
  echo "::error::The PR description has a 'flake-test:' line but neither flake" \
       "label, so no focused check runs. Add 'e2e-full-flake-check' for a flake" \
       "seen on e2e-full (k3d), or 'flake-check' for one on the fast stack or vitest." \
       "A hardening PR with no flake claim drops the 'flake-test:' line instead."
  exit 1
fi
