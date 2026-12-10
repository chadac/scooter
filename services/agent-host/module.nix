{ config, lib, buildPkgs, ... }:

let
  cfg = config.scooter.config;
in
{
  scooter.packages = {
    # The ACP agent.
    scooter-agent = lib.mkDefault (buildPkgs.goose-cli.overrideAttrs (old: {
      # Sanitizes Bedrock tool names; drop once nixpkgs goose has it.
      patches = (old.patches or [ ]) ++ [ ./goose-bedrock-tool-name.patch ];
    }));
    scooter-agent-host = lib.mkDefault (buildPkgs.callPackage ./. { });
  };

  scooter.images.agent-host = { config, ... }: {
    options.claude.enable = lib.mkEnableOption "bake the unfree claude CLI into this image";
    options.claude.package = lib.mkOption {
      type = lib.types.package;
      default = buildPkgs.claude-code;
      defaultText = lib.literalExpression "buildPkgs.claude-code";
      description = ''
        The claude CLI `claude.enable` bakes in. nixpkgs' is unfree, so the default
        needs unfree allowed; set a package from a nixpkgs that allows it to avoid that.
      '';
    };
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
        claudeCode = config.claude.package;
        inherit (config) extraPackages;
      });
      attr = "agent-host-image";
      refKey = "agentHost";
    };
  };
}
