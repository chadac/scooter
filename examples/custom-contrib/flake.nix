# A deployment with a contrib of its own, kept here rather than upstream:
#   nix flake check        # builds acme against the pinned Scooter, running its tests/
#   nix run . -- up        # scooter-local, with acme in the broker
{
  inputs = {
    scooter.url = "github:chadac-me/scooter";
    flake-parts.follows = "scooter/flake-parts";
  };

  outputs = inputs@{ flake-parts, scooter, ... }:
    flake-parts.lib.mkFlake { inherit inputs; } {
      systems = [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ];
      perSystem = { system, ... }:
        let
          module = { imports = [ (import ./contribs.nix scooter) ./scooter.nix ]; };
          local = scooter.lib.mkLocal { inherit system module; };
          # The same config, with the preset mkLocal adds, for the packages it builds.
          platform = scooter.lib.evalPlatform {
            inherit system; buildSystem = system;
            module = { imports = [ "${scooter}/local/preset.nix" module ]; };
          };
        in
        {
          packages.default = local;
          packages.manifests = local.manifests.${local.provider};
          checks.acme-broker = platform.config.scooter.config.contribs.packages.acme.broker;
        };
    };
}
