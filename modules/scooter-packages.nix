# Every first-party package, built in the platform eval.
# Built here so a deployment's config reaches the builds.
{ config, lib, pkgs, ... }:

let
  inherit (lib) mkOption types literalExpression;
  cfg = config.scooter.config;

  # Every exported module re-sets the inputs; the last wins.
  lastWins = lib.mkOptionType {
    name = "flake-inputs";
    description = "flake inputs";
    merge = _: defs: (lib.last defs).value;
  };

  # fastmcp 3.4.x is marked broken against mcp>=2; pin mcp_1 until fastmcp supports it (PR #906).
  mcpOverlay = _: prev: {
    pythonPackagesExtensions = prev.pythonPackagesExtensions ++ [ (pf: pp: {
      mcp = pf.mcp_1;
      # mcp_1 sends an `issuer` field this test does not expect.
      fastmcp = pp.fastmcp.overridePythonAttrs (o: {
        disabledTests = (o.disabledTests or [ ]) ++ [ "test_storage_data_structure" ];
      });
    }) ];
  };

  # lib.cleanPackageSource, for every package's src.
  libOverlay = _: prev: { lib = prev.lib.extend (import ../nix/package-source.nix); };

  # A contrib's own packages, from beside each declaration, as platform.nix does deployment.nix.
  contribPackageModules = lib.filter builtins.pathExists (map (p: builtins.dirOf p + "/module.nix")
    (import ../contrib/all-modules.nix).imports);
in
{
  imports = [
    ../services/all-modules.nix
    ../lib/all-modules.nix
    ../pkgs/all-modules.nix
    ../contrib/module.nix
  ] ++ contribPackageModules;

  # Render and build machines can differ, so no plain `pkgs`.
  config._module.args = {
    kubePkgs = pkgs;
    buildPkgs = cfg.buildPkgs;
  };

  options.scooter.packages = mkOption {
    type = types.lazyAttrsOf types.package;
    default = { };
    description = ''
      Every first-party package, by its `scooter-*` name. Each is also in
      `scooter.config.buildPkgs`, so one package's dependencies resolve to the
      others: setting `scooter.packages.scooter-lib = myFork;` rebuilds
      everything that uses it, images included.
    '';
  };

  options.scooter.config = mkOption {
    default = { };
    description = "What shapes `scooter.packages`: the package set they build from, and helpers.";
    type = types.submodule {
      options = {
        buildSystem = mkOption {
          type = types.str;
          default = "x86_64-linux";
          description = ''
            The system the packages and images are built for: the cluster's
            nodes, not the machine rendering the manifests. Published images
            are x86_64-linux.
          '';
        };

        inputs = mkOption {
          type = lastWins;
          internal = true;
          description = "Scooter's flake inputs: nixpkgs, nix2container, nix-stubs, uv-nix.";
        };

        buildPkgs = mkOption {
          type = types.raw;
          default = import cfg.inputs.nixpkgs {
            system = cfg.buildSystem;
            overlays = [ libOverlay mcpOverlay (_: _: config.scooter.packages) ];
          };
          defaultText = literalExpression "Scooter's nixpkgs, with scooter.packages overlaid";
          description = ''
            The package set every package builds from. It has `scooter.packages`
            overlaid, so `callPackage` resolves them by name. To build on another
            nixpkgs, overlay `config.scooter.packages` onto it the same way.
            Modules receive it as `buildPkgs`; `kubePkgs` is the rendering machine's set.
          '';
        };

        n2c = mkOption {
          type = types.raw;
          default = cfg.inputs.nix2container.packages.${cfg.buildSystem}.nix2container;
          defaultText = literalExpression "nix2container for this system";
          internal = true;
          description = "The nix2container builder the images use.";
        };

        imageLayers = mkOption {
          type = types.raw;
          default = import ../pkgs/image-layers.nix { inherit lib; inherit (cfg) n2c; pkgs = cfg.buildPkgs; };
          defaultText = literalExpression "pkgs/image-layers.nix";
          internal = true;
          description = "Runtime layers the service images share.";
        };

        deploymentModules = mkOption {
          type = types.listOf types.raw;
          default = [ ../.github/deployment/config.nix ];
          defaultText = literalExpression "[ ./.github/deployment/config.nix ]";
          description = ''
            The contrib config the broker, webhooks and workspace images are built with.
            Setting it replaces the published set, so a deployment adding a contrib of its
            own lists `"''${scooter}/.github/deployment/config.nix"`, the contrib's
            `contrib.nix`, and `{ contribs.<name>.enable = true; }`
            (`examples/custom-contrib`).
          '';
        };

        mkScooterTask = mkOption {
          type = types.raw;
          readOnly = true;
          description = "Packages a Python system task; see nix/scooter-task.nix.";
        };

        contribs = mkOption {
          type = types.raw;
          readOnly = true;
          internal = true;
          description = "The contrib registry built from `deploymentModules`, bucketed by service.";
        };

        workspacePkgs = mkOption {
          type = types.raw;
          defaultText = literalExpression "buildPkgs's nixpkgs with the nix-stubs overlay";
          description = "The package set the workspace image builds from.";
        };

        stubOverlay = mkOption {
          type = types.raw;
          internal = true;
          description = "The nix-stubs overlay `workspacePkgs` is built with.";
        };

        stubOverlayFor = mkOption {
          type = types.raw;
          internal = true;
          description = "deploymentModules -> the nix-stubs overlay for the stub sets those contribs enable.";
        };

        nixStubs = mkOption {
          type = types.raw;
          internal = true;
          description = "The nix-stubs source and extra arguments the in-pod re-converge vendors.";
        };
      };
    };
  };
}
