# update-flake-lock.yml: a weekly `nix flake update` PR, opened as chadac-bot.
_:
let
  inherit (import ./lib.nix) gh secret;
in
{
  first-ci-kit.pipelines.update-flake-lock = {
    gitlab-ci.generate = false;
    github-actions.settings = {
      name = "update-flake-lock";
      on = {
        workflow_dispatch = { };
        # Weekly, Sunday 00:00 UTC.
        schedule = [ { cron = "0 0 * * 0"; } ];
      };
      permissions = {
        contents = "write";
        pull-requests = "write";
      };
    };

    jobs.lockfile = {
      # Its PAT lives in the main-only chadac-bot environment.
      github-actions = {
        runs-on = "ubuntu-latest";
        environment = "chadac-bot";
      };
      steps = [
        { block = "nix"; }
        {
          github-actions = {
            name = "Update flake.lock";
            id = "update";
            run = ''
              set -euo pipefail
              nix flake update 2>&1 | tee /tmp/flake-update.log
              {
                echo 'summary<<FLAKE_UPDATE_EOF'
                sed -n '/Updated input/,$p' /tmp/flake-update.log
                echo 'FLAKE_UPDATE_EOF'
              } >> "$GITHUB_OUTPUT"
            '';
          };
        }
        # Every stubs.lock must match the bumped flake.lock, or eval fails.
        {
          name = "Regenerate every stubs.lock against the bumped nixpkgs";
          run = ''
            nix run --inputs-from . nix-stubs#nix-stubs -- gen \
              --system x86_64-linux --system aarch64-linux --system aarch64-darwin
          '';
        }
        # Advisory: CI on the PR is the real gate.
        {
          github-actions = {
            name = "nix flake show (post-update evaluation sanity)";
            continue-on-error = true;
            run = "nix flake show";
          };
        }
        {
          github-actions = {
            name = "Open the bump PR";
            uses = "peter-evans/create-pull-request@5f6978faf089d4d20b00c7766989d076bb2fc7f1"; # v8.1.1
            "with" = {
              # A PR opened by GITHUB_TOKEN triggers no workflows, so ci.yml would skip it.
              token = secret "CHADAC_BOT_TOKEN";
              branch = "update_flake_lock_action";
              delete-branch = true;
              title = "chore: update flake.lock";
              commit-message = "chore: update flake.lock";
              labels = ''
                dependencies
                automated
              '';
              add-paths = ''
                flake.lock
                modules/workspace-os/stubs.lock
                contrib/*/stubs.lock
                nixos-tests/fixtures/contrib-ext/stubs.lock
              '';
              body = ''
                Automated weekly `nix flake update`, with every
                `stubs.lock` regenerated against the bumped
                nixpkgs so the flake still evaluates. A marimo bump in nixpkgs
                moves the notebook service's pin too; check the notebook still opens.

                ```
                ${gh "steps.update.outputs.summary"}
                ```
              '';
            };
          };
        }
      ];
    };
  };
}
