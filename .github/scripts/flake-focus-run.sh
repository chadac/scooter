#!/usr/bin/env bash
# One side of a flake experiment: `patch` before build, `run` after.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
scripts="$here/../../scripts"
hooks="${FLAKE_REPRO_DIR:-}"
has_hook() { [[ -n "$hooks" && -f "$hooks/$1" ]]; }

if [[ "${1:-}" == patch ]]; then
  has_hook patch || exit 0
  # --index: a flake build sees only files in the git index.
  if ! git apply --index --verbose "$hooks/patch"; then
    echo "::error::the flake-repro patch does not apply to $(git rev-parse --short HEAD)"
    exit 1
  fi
  exit 0
fi
[[ "${1:-}" == run ]] || { echo "usage: $0 patch|run" >&2; exit 2; }

npm install

if has_hook setup; then
  echo "::group::flake-repro setup"
  # Sourced, so the hook's exports reach the test command.
  # shellcheck disable=SC1091
  . "$hooks/setup"
  echo "::endgroup::"
fi

if has_hook stress; then
  # Its own process group, so the cleanup takes down everything it spawned.
  setsid bash "$hooks/stress" >"${RUNNER_TEMP:-/tmp}/flake-repro-stress.log" 2>&1 &
  stress_pid=$!
  trap 'kill -- "-$stress_pid" 2>/dev/null || true' EXIT
fi

trace=()
[[ "${FLAKE_TRACE:-}" == on ]] && trace=(--trace on)

if has_hook test; then
  node "$scripts/flake-repro.mjs" test-loop "$hooks" "$FLAKE_REPEAT" "$PLAYWRIGHT_JSON_OUTPUT_NAME"
  exit 0
fi

if [[ "$FLAKE_RUNNER" == vitest ]]; then
  "$scripts/flake-focus-vitest.sh" "$PLAYWRIGHT_JSON_OUTPUT_NAME"
  exit
fi

if [[ "$FLAKE_TARGET" == full ]]; then
  # The guarded recipe when this checkout has it; an older base may not.
  if just --show e2e-full-run >/dev/null 2>&1; then
    pw=(just e2e-full-run)
  else
    pw=(npx playwright test --project=full)
  fi
else
  pw=(npm run test:e2e --)
fi

# shellcheck disable=SC2086  # FLAKE_SPECS is a sanitised, space-separated list.
if [[ "$FLAKE_MODE" == contention ]]; then
  "${pw[@]}" --repeat-each="$FLAKE_REPEAT" "${trace[@]}" --reporter=list,json $FLAKE_SPECS
else
  "${pw[@]}" -g "$FLAKE_PATTERN" --repeat-each="$FLAKE_REPEAT" "${trace[@]}" --reporter=list,json
fi
