#!/usr/bin/env bash
# The patched goose as a one-path binary cache, for the Actions cache.
#   agent-nar.sh key | save DIR | restore DIR
set -euo pipefail

cachix=https://scooter.cachix.org

out=$(nix eval --raw .#agent.outPath)
hash=$(basename "$out" | cut -c1-32)

case "${1:-}" in
  key)
    echo "agent-nar-$hash"
    ;;

  save)
    dir=$2
    nix-store --check-validity "$out"
    # Cachix's signed narinfo, so the import verifies on any runner.
    narinfo=$(curl -fsS --retry 3 "$cachix/$hash.narinfo")
    want=$(nix-store --query --hash "$out")
    got=$(sed -n 's/^NarHash: //p' <<<"$narinfo")
    [ "$want" = "$got" ] || { echo "::error::Cachix NarHash $got is not the local $want"; exit 1; }
    mkdir -p "$dir/nar"
    printf 'StoreDir: /nix/store\nWantMassQuery: 0\nPriority: 50\n' >"$dir/nix-cache-info"
    nix-store --dump "$out" | zstd -q -T0 >"$dir/nar/$hash.nar.zst"
    {
      grep -vE '^(URL|Compression|FileHash|FileSize):' <<<"$narinfo"
      printf 'URL: nar/%s.nar.zst\nCompression: zstd\n' "$hash"
    } >"$dir/$hash.narinfo"
    echo "saved $out ($(du -h "$dir/nar/$hash.nar.zst" | cut -f1))"
    ;;

  # Never fails the job: the bring-up still falls back to Cachix.
  restore)
    dir=$2
    if nix-store --check-validity "$out" 2>/dev/null; then
      echo "$out is already in the store"
      exit 0
    fi
    if [ ! -f "$dir/$hash.narinfo" ]; then
      echo "::warning::no cached $out; the bring-up will try Cachix"
      exit 0
    fi
    # --no-recursive needs the references; cache.nixos.org has them.
    mapfile -t refs < <(sed -n 's/^References: //p' "$dir/$hash.narinfo" | tr ' ' '\n' | grep -v "^$hash-" | sed 's|^|/nix/store/|')
    if [ ${#refs[@]} -gt 0 ] && ! nix-store --realise "${refs[@]}" >/dev/null; then
      echo "::warning::could not fetch goose's references; the bring-up will try Cachix"
      exit 0
    fi
    if nix copy --no-recursive --from "file://$(realpath "$dir")" "$out"; then
      echo "restored $out from the Actions cache"
    else
      echo "::warning::restoring $out failed; the bring-up will try Cachix"
    fi
    ;;

  *)
    echo "usage: $0 key | save DIR | restore DIR" >&2
    exit 2
    ;;
esac
