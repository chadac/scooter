#!/usr/bin/env bash
# check-image-coverage.sh — every image a module tells a deploy to pull must be
# published, and every published image must be size-benchmarked, built on PRs and
# have a ghcrImages content-tag ref.
set -uo pipefail
cd "$(dirname "$0")/.." || exit

fail=0
note() { echo "  - $1"; fail=1; }

# What the modules tell deploys to pull (the registryPrefix defaults).
mapfile -t referenced < <(
  grep -rhoE '\$\{cfg\.registryPrefix\}[a-z-]+' modules/*.nix \
    | sed 's/${cfg.registryPrefix}//' | sort -u
)
# What CI publishes: "<image> <flake attr>" per image-deploy image (nix/ci).
mapfile -t published_attrs < <(
  nix eval --raw .#legacyPackages.x86_64-linux.image-deploy \
    --apply 'm: builtins.concatStringsSep "\n" (map (n: "${n} ${m.${n}.attr}") (builtins.attrNames m))' \
    2>/dev/null
)
[ "${#published_attrs[@]}" -gt 0 ] || { echo "could not evaluate .#image-deploy"; exit 1; }
mapfile -t published < <(printf '%s\n' "${published_attrs[@]}" | cut -d' ' -f1)
# What the size benchmark measures, keyed by flake attr, since stripping "-image"
# breaks on agent-host-image-claude.
mapfile -t benchmarked < <(
  grep -oE '^\s+\[[a-z-]+\]=' scripts/image-sizes.sh | tr -d ' []=' | sort -u
)

echo "referenced by modules: ${#referenced[@]} | published: ${#published[@]} | benchmarked: ${#benchmarked[@]}"

echo "modules reference an image that is never published:"
for r in "${referenced[@]}"; do
  # agent-workspace-os is the workspace image; it publishes under that exact name.
  printf '%s\n' "${published[@]}" | grep -qx "$r" || note "$r (give its scooter.images entry a package, or add it to nix/ci extraImages)"
done
[ "$fail" = 0 ] && echo "  (none)"

# Compare on the attr side, since attr names differ from image names (ui-image ->
# agent-ui).
echo "published images missing from the size benchmark:"
missing_bench=0
while read -r img attr; do
  printf '%s\n' "${benchmarked[@]}" | grep -qx "$attr" || {
    echo "  - $img (attr $attr not in scripts/image-sizes.sh KIND map)"; missing_bench=1; fail=1
  }
done < <(printf '%s\n' "${published_attrs[@]}")
[ "$missing_bench" = 0 ] && echo "  (none)"

# Every published image must also be built on PRs (ci.yml's image-build matrix),
# or it can break on a PR and only fail at publish time on main.
echo "published images missing from ci.yml's PR image-build matrix:"
mapfile -t pr_built < <(
  awk '/^  image-build:/,/^  image-build-report:/' .github/workflows/ci.yml \
    | grep -oE '\{ attr: [a-z-]+' | sed 's/{ attr: //' | sort -u
)
missing_pr=0
while read -r img attr; do
  printf '%s\n' "${pr_built[@]}" | grep -qx "$attr" || {
    echo "  - $img (add attr $attr to ci.yml's image-build matrix)"; missing_pr=1; fail=1
  }
done < <(printf '%s\n' "${published_attrs[@]}")
[ "$missing_pr" = 0 ] && echo "  (none)"

# Every published image must have a content-tagged ref in ghcrImages, or the ghcr
# render falls back to the module default `:latest`.
echo "published images missing a ghcrImages content-tag ref:"
missing_ref=0
refs_json=$(nix build .#ghcr-image-refs --no-link --print-out-paths 2>/dev/null)
if [ -n "$refs_json" ] && [ -f "$refs_json" ]; then
  for img in "${published[@]}"; do
    # agent-host-claude is split out for the unfree eval (ghcrImageClaude) and
    # remote-agent is never referenced by a cluster manifest.
    case "$img" in agent-host-claude|remote-agent) continue ;; esac
    grep -q "/${img}:" "$refs_json" || {
      echo "  - $img (add it to ghcrImages in flake.nix, else the ghcr render uses :latest)"
      missing_ref=1; fail=1
    }
  done
  [ "$missing_ref" = 0 ] && echo "  (none)"
else
  echo "  (skipped — could not build .#ghcr-image-refs)"
fi

exit "$fail"
