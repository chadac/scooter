#!/usr/bin/env bash
# The `flake-runner: vitest` run of the `flake-focus` job: FLAKE_SPECS ×FLAKE_REPEAT
# (with `-t FLAKE_PATTERN` unless contention) from the current directory, merged
# into a Playwright-shaped report at $1. Exits 1 if any repetition failed.
set -uo pipefail

out="$1"
here="$(cd "$(dirname "$0")" && pwd)"
runs="$(mktemp -d)"
filter=()
[[ "${FLAKE_MODE:-targeted}" == targeted ]] && filter=(-t "$FLAKE_PATTERN")

# The workspace packages tests import resolve to their build output, as in `just typecheck`.
npm -w services/claude-sdk-provider run build \
  && npm -w @scooter/schema run build \
  && npm -w @scooter/svcauth run build || exit 1

rc=0
for i in $(seq 1 "$FLAKE_REPEAT"); do
  echo "::group::vitest repetition $i/$FLAKE_REPEAT"
  # shellcheck disable=SC2086  # FLAKE_SPECS is a sanitised, space-separated list.
  npx vitest run $FLAKE_SPECS "${filter[@]}" \
    --reporter=default --reporter=json --outputFile.json="$runs/run-$i.json" || rc=1
  echo "::endgroup::"
done

node "$here/vitest-flake-report.mjs" "$runs"/run-*.json >"$out"
exit "$rc"
