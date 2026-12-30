# Scooter's own workflows, rendered by first-ci-kit.
_:
let
  inherit (import ./lib.nix) secret;
in
{
  imports = [
    ./docs.nix
    ./release.nix
    ./update-flake-lock.nix
  ];

  perSystem =
    { config, pkgs, ... }:
    {
      # The generated workflows as committed YAML; `just ci-workflows` copies them.
      packages.ci-workflows = pkgs.runCommand "ci-workflows" { nativeBuildInputs = [ pkgs.yq-go ]; } ''
        mkdir $out
        for f in ${config.legacyPackages.ci-pipelines-github-actions}/*.yml; do
          { echo '# Generated from nix/ci by first-ci-kit: edit there, then run `just ci-workflows`.'
            yq --prettyPrint --output-format yaml "$f"; } > $out/$(basename "$f")
        done
      '';

      checks.ci-workflows-up-to-date = pkgs.runCommand "ci-workflows-up-to-date" { } ''
        for f in ${config.packages.ci-workflows}/*.yml; do
          diff -u ${../../.github/workflows}/$(basename "$f") "$f"
        done
        touch $out
      '';
    };

  scooter.ci.image-deploy = {
    enable = true;
    pipeline = "publish-images";
    extraImages = {
      agent-host-claude = {
        attr = "agent-host-image-claude";
        image = "ghcr.io/chadac-me/scooter/agent-host-claude";
        unfree = true;
      };
      remote-agent = {
        attr = "remote-agent-image";
        image = "ghcr.io/chadac-me/scooter/remote-agent";
        unfree = true;
      };
    };
    setupSteps = [ { block = "nix"; } ];
    jobDefaults = {
      github-actions.env = {
        REGISTRY_USER = "\${{ github.actor }}";
        REGISTRY_PASSWORD = secret "GITHUB_TOKEN";
        # A fork publishes to its own ghcr.
        REGISTRY_PREFIX = "ghcr.io/\${{ github.repository_owner }}/scooter/";
        # Set by release.yml, which tags images with the release version.
        VERSION = "\${{ inputs.version }}";
      };
    };
  };

  first-ci-kit.pipelineDefaults = {
    stepBlocks.nix = {
      description = "Install Nix with the scooter binary cache";
      steps = _: [
        { github-actions.uses = "nixbuild/nix-quick-install-action@v30"; }
        {
          github-actions = {
            uses = "cachix/cachix-action@v15";
            "with" = {
              name = "scooter";
              authToken = secret "CACHIX_AUTH_TOKEN";
            };
          };
        }
      ];
    };
  };

  first-ci-kit.pipelines.publish-images = {
    github-actions.settings = {
      name = "Publish images (ghcr.io)";
      on = {
        push.branches = [ "main" ];
        workflow_dispatch = { };
        workflow_call.inputs.version = {
          type = "string";
          required = true;
        };
      };
      concurrency = {
        group = "publish-images-\${{ github.ref }}-\${{ inputs.version }}";
        cancel-in-progress = true;
      };
    };

    # Cachix GC evicts it; a cold goose build outlasts the queue.
    jobs.pin-agent = {
      github-actions.runs-on = "ubuntu-latest";
      # GHA-only: it feeds the Actions cache.
      gitlab-ci.enable = false;
      steps = [
        { block = "nix"; }
        # Push first: a pin must name a path already cached.
        {
          run = ''
            out=$(nix build .#agent --no-link --print-out-paths)
            cachix push scooter "$out"
            cachix pin scooter agent-x86_64-linux "$out" --keep-revisions 3
          '';
        }
        # Fallback for when Cachix can't serve it; see restore-agent.
        {
          github-actions = {
            id = "agent-nar";
            run = ''
              .github/scripts/agent-nar.sh save "$RUNNER_TEMP/agent-nar"
              echo "key=$(.github/scripts/agent-nar.sh key)" >> "$GITHUB_OUTPUT"
            '';
          };
        }
        {
          github-actions = {
            uses = "actions/cache/save@v4";
            "with" = {
              path = "\${{ runner.temp }}/agent-nar";
              key = "\${{ steps.agent-nar.outputs.key }}";
            };
          };
        }
      ];
    };
  };
}
