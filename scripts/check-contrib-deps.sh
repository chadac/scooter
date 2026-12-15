#!/usr/bin/env bash
# check-contrib-deps.sh — CI scopes tests by each contrib's dependsOn, parsed
# without Nix (scripts/ci-scope.mjs); fail if that parse differs from the eval.
set -euo pipefail
cd "$(dirname "$0")/.."

evaluated=$(nix eval --impure --json --expr '
  let
    lib = (builtins.getFlake (toString ./.)).inputs.nixpkgs.lib;
    ev = lib.evalModules {
      specialArgs = { inherit lib; };
      modules = [ ./contrib/all-modules.nix ];
    };
  in lib.mapAttrs (_: c: c.dependsOn) ev.config.contribs' | jq -S .)
parsed=$(node scripts/ci-scope.mjs deps | jq -S .)

if [ "$evaluated" != "$parsed" ]; then
  echo "❌ scripts/ci-scope.mjs misreads dependsOn; write it as a literal list in contrib/<name>/contrib.nix:" >&2
  diff <(echo "$evaluated") <(echo "$parsed") >&2 || true
  exit 1
fi
echo "✅ contrib deps: ci-scope.mjs matches the eval"
