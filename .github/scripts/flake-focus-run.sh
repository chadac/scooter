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
fi

# shellcheck disable=SC2086  # FLAKE_KNOBS is validated KEY=value pairs without spaces.
for kv in ${FLAKE_KNOBS:-}; do export "${kv?}"; done

if [[ -n "${FLAKE_CPU_THROTTLE:-}${FLAKE_NETWORK:-}" ]]; then
  export NODE_OPTIONS="${NODE_OPTIONS:-} --require $scripts/flake-knobs.cjs"
fi

if [[ -n "${FLAKE_STRESS:-}" ]]; then
  cpu_load="$(sed -E 's/^cpu=([0-9]+).*/\1/' <<<"$FLAKE_STRESS")"
  io="$(sed -nE 's/.*,io=([0-9]+)$/\1/p' <<<"$FLAKE_STRESS")"
  stress_ng="$(nix build --no-link --print-out-paths nixpkgs#stress-ng)/bin/stress-ng"
  setsid "$stress_ng" --cpu 0 --cpu-load "$cpu_load" ${io:+--io "$io"} \
    >"${RUNNER_TEMP:-/tmp}/flake-stress.log" 2>&1 &
  knob_stress_pid=$!
  # A knob that silently failed would misreport the experiment.
  sleep 2
  if ! kill -0 "$knob_stress_pid" 2>/dev/null; then
    echo "::error::flake-stress did not start:"; cat "${RUNNER_TEMP:-/tmp}/flake-stress.log"; exit 1
  fi
fi

# shellcheck disable=SC2329  # invoked by the EXIT trap
cleanup() {
  [[ -z "${stress_pid:-}" ]] || kill -- "-$stress_pid" 2>/dev/null || true
  [[ -z "${knob_stress_pid:-}" ]] || kill -- "-$knob_stress_pid" 2>/dev/null || true
  true
}
trap cleanup EXIT

opts=("--reporter=list,json")
[[ "${FLAKE_TRACE:-}" == on ]] && opts+=(--trace on)
results="${FLAKE_RESULTS_DIR:-test-results}"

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

select=(-g "$FLAKE_PATTERN")
# shellcheck disable=SC2206  # FLAKE_SPECS is a sanitised, space-separated list.
[[ "$FLAKE_MODE" == contention ]] && select=($FLAKE_SPECS)

if [[ "${FLAKE_COLD:-}" != each ]]; then
  "${pw[@]}" "${select[@]}" --repeat-each="$FLAKE_REPEAT" "${opts[@]}" --output "$results"
  exit
fi

# Fresh stack per repetition: new process (fast), restarted agent-host (full).
out="$PLAYWRIGHT_JSON_OUTPUT_NAME"
parts=()
rc=0
for ((i = 1; i <= FLAKE_REPEAT; i++)); do
  echo "::group::cold repetition $i/$FLAKE_REPEAT"
  if [[ "$FLAKE_TARGET" == full ]]; then
    curl -fsS -X POST "${E2E_ROLLOUT_HOOK:?}/restart" || echo "::warning::agent-host restart failed before repetition $i"
  else
    pkill -f scooter-e2e-pg 2>/dev/null || true
  fi
  part="${out%.json}.cold-$i.json"
  PLAYWRIGHT_JSON_OUTPUT_NAME="$part" "${pw[@]}" "${select[@]}" "${opts[@]}" --output "$results/cold-$i" || rc=1
  parts+=("$part")
  echo "::endgroup::"
done
node "$scripts/flake-merge-reports.mjs" "$out" "${parts[@]}"
exit "$rc"
