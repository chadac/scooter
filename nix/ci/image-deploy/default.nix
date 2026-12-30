# flakeModules.ci-image-deploy: a first-ci-kit pipeline that publishes scooter.images.
{ first-ci-kit, evalPlatformWith }:
{ config, lib, self, ... }:
let
  inherit (lib) mkOption types;
  cfg = config.scooter.ci.image-deploy;

  # Every arch shares the x86_64 content tag manifests name.
  refPlatform = evalPlatformWith {
    system = "x86_64-linux";
    modules = [ cfg.module ];
  };
  platformImages = lib.filterAttrs (_: i: i.package != null) refPlatform.config.scooter.images;
  allNames = lib.attrNames platformImages ++ lib.attrNames cfg.extraImages;
  names = lib.subtractLists cfg.excludeImages allNames;
  isUnfree = n: cfg.extraImages.${n}.unfree or false;

  archType = types.submodule {
    options = {
      docker = mkOption {
        type = types.str;
        description = "Docker arch name, the per-arch tag suffix.";
      };
      github-actions.runs-on = mkOption {
        type = types.str;
        description = "Runner label that builds this arch natively.";
      };
      gitlab-ci.tags = mkOption {
        type = types.listOf types.str;
        description = "Runner tags that build this arch natively.";
      };
    };
  };
in
{
  imports = [ first-ci-kit.flakeModule ];

  options.scooter.ci.image-deploy = {
    enable = lib.mkEnableOption "the image publishing pipeline";

    pipeline = mkOption {
      type = types.str;
      default = "image-deploy";
      description = "first-ci-kit pipeline name, so also the workflow file name.";
    };

    module = mkOption {
      type = types.deferredModule;
      default = { };
      description = ''
        Your Scooter config module, as passed to `scooter.lib.evalPlatform`. Every image in
        its `scooter.images` with a package is built and pushed to that image's `ref`.
      '';
    };

    extraImages = mkOption {
      type = types.attrsOf (types.submodule {
        options = {
          attr = mkOption {
            type = types.str;
            description = "This flake's `packages` attr that builds the image.";
          };
          image = mkOption {
            type = types.str;
            description = "Registry path, no tag.";
          };
          unfree = mkOption {
            type = types.bool;
            default = false;
            description = "Evaluate with NIXPKGS_ALLOW_UNFREE=1 and --impure.";
          };
        };
      });
      default = { };
      description = "Images outside `scooter.images`, built from this flake's packages.";
    };

    excludeImages = mkOption {
      type = types.listOf types.str;
      default = [ ];
      description = "Image names not to publish.";
    };

    arches = mkOption {
      type = types.attrsOf archType;
      default = {
        x86_64-linux = {
          docker = "amd64";
          github-actions.runs-on = "ubuntu-latest";
          gitlab-ci.tags = [ "saas-linux-small-amd64" ];
        };
        aarch64-linux = {
          docker = "arm64";
          github-actions.runs-on = "ubuntu-24.04-arm";
          gitlab-ci.tags = [ "saas-linux-small-arm64" ];
        };
      };
      description = "Arches every image is built for, keyed by Nix system.";
    };

    gitlab-ci.image = mkOption {
      type = types.str;
      default = "nixos/nix:latest";
      description = "Job image on GitLab CI; it must provide Nix.";
    };

    setupSteps = mkOption {
      type = types.listOf types.anything;
      default = [
        { github-actions.uses = "cachix/install-nix-action@f0447bf06aa65bf41cbcb8dc59be1676534b620c"; } # v32
      ];
      description = ''
        first-ci-kit steps that set up Nix before each job. The default installs it on
        GitHub Actions; GitLab CI jobs run in `gitlab-ci.image`, which has it.
      '';
    };

    jobDefaults = mkOption {
      type = types.deferredModule;
      default = { };
      description = ''
        A first-ci-kit job module merged into every job: Nix and cache setup steps, and
        registry credentials as `REGISTRY_USER`/`REGISTRY_PASSWORD` env (unset means no
        login), e.g. `gitlab-ci.variables.REGISTRY_USER = "$CI_REGISTRY_USER"`.
        `REGISTRY_PREFIX` pushes under another prefix than the images' refs, and a
        release sets `VERSION` to tag images with it instead of `latest`.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    perSystem =
      { system, pkgs, ... }:
      let
        platform = evalPlatformWith {
          inherit system;
          buildSystem = system;
          modules = [ cfg.module ];
        };
        mkScripts =
          n:
          let
            extra = cfg.extraImages.${n} or null;
            ref =
              if extra == null then
                platformImages.${n}.ref
              else
                {
                  inherit (extra) image;
                  tag = refPlatform.config.scooter.imagesContentTag self.packages.x86_64-linux.${extra.attr};
                };
            package =
              if extra == null then platform.config.scooter.images.${n}.package else self.packages.${system}.${extra.attr};
          in
          import ./scripts.nix {
            inherit pkgs ref;
            name = n;
            inherit (package) copyTo;
          }
          // {
            attr = if extra == null then platformImages.${n}.attr else extra.attr;
          };
      in
      {
        legacyPackages.image-deploy = lib.genAttrs names mkScripts;
      };

    first-ci-kit.pipelines.${cfg.pipeline} =
      { ci-lib, ... }:
      let
        v = ci-lib.variants.ref;
        run =
          script: args:
          lib.optionalString (lib.any isUnfree names) ''
            if [ "${v "unfree"}" = true ]; then export NIXPKGS_ALLOW_UNFREE=1; set -- --impure; fi
          ''
          + ''nix run "$@" ".#image-deploy.${v "image_name"}.${script}" -- ${args}'';
        nixConfig = "experimental-features = nix-command flakes";
        imageVars = n: {
          image_name = n;
          unfree = lib.boolToString (isUnfree n);
        };
      in
      {
        github-actions.settings.on = lib.mkDefault {
          push.branches = [ "main" ];
          workflow_dispatch = { };
        };
        github-actions.settings.permissions = {
          contents = "read";
          packages = "write";
        };

        jobs.publish = {
          imports = [ cfg.jobDefaults ];
          steps = cfg.setupSteps;
          gitlab-ci.image = cfg.gitlab-ci.image;
          gitlab-ci.variables.NIX_CONFIG = nixConfig;
          variants = lib.listToAttrs (
            lib.concatMap (
              n:
              lib.mapAttrsToList (
                _: arch:
                lib.nameValuePair "${n}-${arch.docker}" {
                  vars = imageVars n // {
                    arch = arch.docker;
                    runner = arch.github-actions.runs-on;
                    runner_tag = lib.head arch.gitlab-ci.tags;
                  };
                }
              ) cfg.arches
            ) names
          );
          github-actions.runs-on = v "runner";
          github-actions.strategy.fail-fast = false;
          gitlab-ci.tags = [ (v "runner_tag") ];
          commands = [ (run "push" "${v "arch"}") ];
        };

        jobs.manifest = {
          imports = [ cfg.jobDefaults ];
          steps = cfg.setupSteps;
          gitlab-ci.image = cfg.gitlab-ci.image;
          gitlab-ci.variables.NIX_CONFIG = nixConfig;
          github-actions.runs-on = lib.mkDefault "ubuntu-latest";
          needs = [ { job = "publish"; } ];
          # One failed (image, arch) leg must not block every manifest.
          runAlways = true;
          variants = lib.genAttrs names (n: { vars = imageVars n; });
          github-actions.strategy.fail-fast = false;
          env.PLATFORMS = lib.concatMapStringsSep "," (a: "linux/${a.docker}") (lib.attrValues cfg.arches);
          commands = [ (run "manifest" "\"\${VERSION:-}\"") ];
        };
      };
  };
}
