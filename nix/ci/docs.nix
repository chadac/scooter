# docs.yml publishes the mkdocs site to Pages; docs-check.yml builds it on PRs.
_:
let
  inherit (import ./lib.nix) gh;

  # The option reference derives from modules/.
  paths = [
    "docs/**"
    "mkdocs.yml"
    "modules/**"
    "flake.nix"
    ".github/workflows/docs.yml"
  ];

  buildSite = [
    { block = "nix"; }
    {
      name = "generate the option reference from the modules";
      run = ''
        nix build .#options-doc -o options-result
        SCOOTER_OPTIONS_JSON=options-result/share/doc/nixos/options.json \
          python3 docs/gen_options.py
        echo "generated $(ls docs/reference/options/*.md | wc -l) option pages"
      '';
    }
    {
      name = "build the site";
      run = ''
        pip install mkdocs-material mkdocs-awesome-pages-plugin
        mkdocs build --strict
      '';
    }
  ];
in
{
  first-ci-kit.pipelines.docs = {
    gitlab-ci.generate = false;
    github-actions.settings = {
      name = "Docs (GitHub Pages)";
      on = {
        push = {
          branches = [ "main" ];
          inherit paths;
        };
        workflow_dispatch = { };
      };
      permissions = {
        contents = "read";
        pages = "write";
        id-token = "write";
      };
      concurrency = {
        group = "docs-pages";
        cancel-in-progress = true;
      };
    };

    jobs.build = {
      github-actions.runs-on = "ubuntu-latest";
      steps = buildSite ++ [
        {
          github-actions = {
            uses = "actions/upload-pages-artifact@v3";
            "with".path = "site";
          };
        }
      ];
    };

    jobs.deploy = {
      needs = [ { job = "build"; } ];
      checkout = false;
      github-actions = {
        runs-on = "ubuntu-latest";
        environment = {
          name = "github-pages";
          url = gh "steps.deployment.outputs.page_url";
        };
      };
      steps = [
        {
          github-actions = {
            id = "deployment";
            uses = "actions/deploy-pages@v4";
          };
        }
      ];
    };
  };

  first-ci-kit.pipelines.docs-check = {
    gitlab-ci.generate = false;
    github-actions.settings = {
      name = "Docs validation (PR check)";
      on.pull_request.paths = paths ++ [ ".github/workflows/docs-check.yml" ];
    };
    jobs.validate = {
      github-actions.runs-on = "ubuntu-latest";
      steps = buildSite;
    };
  };
}
