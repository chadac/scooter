#!/usr/bin/env bash
# Merge each shard's flake reports into one experiment, before the verdict.
# Usage: flake-focus-merge.sh <artifacts-dir> <shards>
#   <artifacts-dir>/<one dir per shard>/ holds flake-report.json, and
#   flake-baseline.json and flake-repro-meta.json when those ran.
# Writes flake-report.json and flake-baseline.json here, and emits `reported=`
# (shards with a report) and `repro_dir=` (a meta.json for `flake-repro.mjs verify`).
set -euo pipefail

dir="${1:?usage: flake-focus-merge.sh <artifacts-dir> <shards>}"
shards="${2:?usage: flake-focus-merge.sh <artifacts-dir> <shards>}"
scripts="$(cd "$(dirname "$0")/../../scripts" && pwd)"

pr=() base=() metas=()
for d in "$dir"/*/; do
  [[ -f "$d/flake-report.json" ]] && pr+=("$d/flake-report.json")
  [[ -f "$d/flake-baseline.json" ]] && base+=("$d/flake-baseline.json")
  [[ -f "$d/flake-repro-meta.json" ]] && metas+=("$d/flake-repro-meta.json")
done

echo "${#pr[@]} of $shards shard(s) produced a report"
(( ${#pr[@]} == shards )) || echo "::warning::only ${#pr[@]} of $shards flake shards produced a report; the verdict counts their runs alone"
# No file at all, rather than an empty merge, so the report says "no report".
(( ${#pr[@]} )) && node "$scripts/flake-merge-reports.mjs" flake-report.json "${pr[@]}"
(( ${#base[@]} )) && node "$scripts/flake-merge-reports.mjs" flake-baseline.json "${base[@]}"

repro_dir=""
if (( ${#metas[@]} )); then
  # Every shard must have fetched the same script.
  n="$(node -e 'const fs=require("fs");console.log(new Set(process.argv.slice(1).map(f=>JSON.parse(fs.readFileSync(f)).sha)).size)' "${metas[@]}")"
  if [[ "$n" != 1 ]]; then
    echo "::error::the flake shards ran different versions of the repro script; re-run."
    exit 1
  fi
  repro_dir="${RUNNER_TEMP:-/tmp}/flake-repro-merged"
  mkdir -p "$repro_dir"
  cp "${metas[0]}" "$repro_dir/meta.json"
fi

{
  echo "reported=${#pr[@]}"
  echo "repro_dir=$repro_dir"
} >>"${GITHUB_OUTPUT:-/dev/null}"
