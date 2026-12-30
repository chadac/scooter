# Push and manifest scripts for one image, run by the deploy pipeline.
{ pkgs, name, ref, copyTo ? null }:
let
  # Default to empty: runners' v1 registries.conf breaks skopeo.
  preamble = ''
    if [ -z "''${CONTAINERS_REGISTRIES_CONF:-}" ]; then
      CONTAINERS_REGISTRIES_CONF=$(mktemp)
      export CONTAINERS_REGISTRIES_CONF
    fi
    repo=${pkgs.lib.escapeShellArg ref.image}
    # Push elsewhere, e.g. a fork's ghcr, which needs lowercase.
    if [ -n "''${REGISTRY_PREFIX:-}" ]; then
      repo="''${REGISTRY_PREFIX,,}''${repo##*/}"
    fi
    registry=''${repo%%/*}
    if [ -n "''${REGISTRY_PASSWORD:-}" ]; then
      printf '%s' "$REGISTRY_PASSWORD" | skopeo login "$registry" -u "$REGISTRY_USER" --password-stdin
    fi
    tag=${pkgs.lib.escapeShellArg ref.tag}
  '';
in
{
  push = pkgs.writeShellApplication {
    name = "image-deploy-push-${name}";
    runtimeInputs = [ pkgs.skopeo ];
    text = preamble + ''
      archtag="$tag-''${1:?usage: push <docker-arch>}"
      if skopeo inspect "docker://$repo:$archtag" >/dev/null 2>&1; then
        echo "== $repo:$archtag already published; skipping =="
        exit 0
      fi
      ${copyTo}/bin/copy-to "docker://$repo:$archtag"
    '';
  };

  manifest = pkgs.writeShellApplication {
    name = "image-deploy-manifest-${name}";
    runtimeInputs = [ pkgs.skopeo pkgs.manifest-tool ];
    text = preamble + ''
      # ARCH, not ARCHVARIANT, which expands arm64 to arm64v8.
      flags=()
      if [ -n "''${REGISTRY_PASSWORD:-}" ]; then flags=(--username "$REGISTRY_USER" --password "$REGISTRY_PASSWORD"); fi
      # For a plain-HTTP registry, e.g. a local one.
      if [ -n "''${REGISTRY_PLAIN_HTTP:-}" ]; then flags+=(--plain-http); fi
      manifest-tool "''${flags[@]}" \
        push from-args --ignore-missing \
        --platforms "''${PLATFORMS:-linux/amd64,linux/arm64}" \
        --template "$repo:$tag-ARCH" \
        --target "$repo:$tag"
      # A release gets its version tag; otherwise latest follows.
      alias=''${1:-latest}
      skopeo --insecure-policy copy --all "docker://$repo:$tag" "docker://$repo:$alias"
      echo "== $repo:$tag is multi-arch; $alias -> it =="
    '';
  };
}
