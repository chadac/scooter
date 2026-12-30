# release.yml: merging a VERSION bump tags, releases and publishes v<VERSION>.
_:
let
  inherit (import ./lib.nix) gh;
  tag = gh "needs.github-release.outputs.tag";
in
{
  first-ci-kit.pipelines.release = {
    gitlab-ci.generate = false;
    github-actions.settings = {
      name = "Release";
      on = {
        push = {
          branches = [ "main" ];
          paths = [ "VERSION" ];
        };
        workflow_dispatch = { };
      };
      concurrency = {
        group = "release";
        cancel-in-progress = false;
      };
    };

    jobs.github-release = {
      github-actions = {
        name = "tag + GitHub release";
        runs-on = "ubuntu-latest";
        permissions.contents = "write";
        outputs.tag = gh "steps.version.outputs.tag";
      };
      steps = [
        {
          github-actions = {
            name = "read VERSION and its changelog section";
            id = "version";
            run = ''
              set -euo pipefail
              version=$(tr -d '[:space:]' < VERSION)
              if ! [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
                echo "::error file=VERSION::'$version' is not MAJOR.MINOR.PATCH"
                exit 1
              fi
              tag="v''${version}"
              awk -v h="## ''${tag}" '$0 == h { f = 1; next } f && /^## / { exit } f' CHANGELOG.md > "$RUNNER_TEMP/notes.md"
              if ! grep -q '[^[:space:]]' "$RUNNER_TEMP/notes.md"; then
                echo "::error file=CHANGELOG.md::no '## ''${tag}' section"
                exit 1
              fi
              echo "tag=''${tag}" >> "$GITHUB_OUTPUT"
            '';
          };
        }
        {
          name = "create the release";
          env = {
            GH_TOKEN = gh "github.token";
            TAG = gh "steps.version.outputs.tag";
          };
          run = ''
            set -euo pipefail
            if gh release view "$TAG" >/dev/null 2>&1; then
              echo "== $TAG already released; skipping =="
              exit 0
            fi
            gh release create "$TAG" --target "$GITHUB_SHA" --title "$TAG" \
              --notes-file "$RUNNER_TEMP/notes.md"
          '';
        }
      ];
    };

    jobs.images = {
      needs = [ { job = "github-release"; } ];
      github-actions.permissions = {
        contents = "read";
        packages = "write";
      };
      pipelineCall = {
        pipeline = "publish-images";
        inputs.version = tag;
        github-actions.passSecrets = true;
      };
    };

    jobs.flakehub = {
      needs = [ { job = "github-release"; } ];
      checkout.ref = tag;
      github-actions = {
        name = "FlakeHub";
        runs-on = "ubuntu-latest";
        permissions = {
          contents = "read";
          # FlakeHub authenticates the push with the OIDC token.
          id-token = "write";
        };
      };
      steps = [
        { github-actions.uses = "DeterminateSystems/determinate-nix-action@v3"; }
        {
          github-actions = {
            uses = "DeterminateSystems/flakehub-push@v7";
            "with" = {
              visibility = "public";
              inherit tag;
            };
          };
        }
      ];
    };
  };
}
