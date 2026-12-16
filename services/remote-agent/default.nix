{ lib, buildNpmPackage, nodejs, makeWrapper, scooter-claude-sdk-provider ? null, claude-code ? null, ... }:

# The bring-your-own-Claude container app: drives the user's local Claude via
# @scooter/claude-sdk-provider and tunnels tool-exec back to the cloud workspace over
# a WebSocket. The bin is wrapped so a glibc `claude` CLI is on PATH.

buildNpmPackage {
  pname = "scooter-remote-agent";
  version = "0.0.0";
  src = lib.cleanPackageSource ./.;

  npmDepsHash = "sha256-1IBHrmPuDFmMxBSRkFKl+1Paq0r52Br5Kg+8yTObph4=";
  # The v2 fetcher resolves the SDK's transitive deps from the lockfile.
  npmDepsFetcherVersion = 2;

  nativeBuildInputs = [ makeWrapper ];

  # Peer resolution would reach the registry (ENOTCACHED offline).
  npmFlags = [ "--legacy-peer-deps" ];
  dontNpmPrune = true;

  # Symlink the separately-built provider so it resolves at build and runtime.
  postConfigure = lib.optionalString (scooter-claude-sdk-provider != null) ''
    mkdir -p node_modules/@scooter
    ln -s ${scooter-claude-sdk-provider}/lib/node_modules/@scooter/claude-sdk-provider \
      node_modules/@scooter/claude-sdk-provider
  '';

  # Install the whole tree and a wrapped bin with a glibc `claude` on PATH, so the
  # SDK spawns it instead of its bundled musl binary.
  installPhase = ''
    runHook preInstall
    mkdir -p $out/lib/scooter-remote-agent
    cp -r dist package.json node_modules $out/lib/scooter-remote-agent/
    # The SDK runs CLAUDE_CODE_COMMAND, so drop its bundled binaries.
    rm -rf $out/lib/scooter-remote-agent/node_modules/@anthropic-ai/claude-agent-sdk-*
    makeWrapper ${nodejs}/bin/node $out/bin/scooter-remote-agent \
      --add-flags $out/lib/scooter-remote-agent/dist/main.js \
      ${lib.optionalString (claude-code != null) "--set CLAUDE_CODE_COMMAND ${claude-code}/bin/claude --prefix PATH : ${claude-code}/bin"}
    runHook postInstall
  '';

  meta = {
    description = "Bring-your-own-Claude remote agent (drives local Claude, tunnels tools to the cloud workspace)";
    mainProgram = "scooter-remote-agent";
  };
}
