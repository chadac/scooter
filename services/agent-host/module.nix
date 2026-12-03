{ config, lib, buildPkgs, ... }:

let
  cfg = config.scooter.config;
in
{
  scooter.packages = {
    # Pinned: goose >=1.57 runs shell/write/edit on agent-host.
    scooter-agent = lib.mkDefault ((buildPkgs.callPackage ../../pkgs/goose/package.nix { }).overrideAttrs (old: {
      patches = (old.patches or [ ]) ++ [ ../../pkgs/goose/compaction-countdown.patch ];
    }));
    scooter-agent-host = lib.mkDefault (buildPkgs.callPackage ./. { });
  };

  scooter.images.agent-host = { config, ... }: {
    options.claude.enable = lib.mkEnableOption "bake the unfree claude CLI into this image";
    options.extraPackages = lib.mkOption {
      type = lib.types.listOf lib.types.package;
      default = [ ];
      description = "Extra packages baked into the image, their bin/ on PATH.";
    };

    config = {
      package = lib.mkDefault (import ./image.nix {
        inherit lib;
        pkgs = buildPkgs;
        inherit (cfg) n2c imageLayers;
        agentHost = buildPkgs.scooter-agent-host;
        agent = buildPkgs.scooter-agent;
        withClaudeCode = config.claude.enable;
        inherit (config) extraPackages;
      });
      attr = "agent-host-image";
      refKey = "agentHost";
    };
  };
}
