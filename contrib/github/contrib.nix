{ lib, ... }:
let
  clib = import ../lib.nix { inherit lib; };
  # GitHub's catalog and the layers a deployment composes; none is on by default.
  # REST paths match github.com and GHES (`/api/v3`) alike.
  permissions =
    let
      layer = clib.permissionLayer;
      rest = p: "{,/api/v3}/repos/*/*${p}";
      push = { kind = "git"; git.service = "receive-pack"; };
    in
    {
      capabilities = {
        "repo.read" = {
          description = "Clone, fetch and read repositories, issues and pull requests.";
          match = [
            { kind = "git"; git.service = "upload-pack"; }
            { method = "GET|HEAD"; path = rest "{,/**}"; }
            { graphql.type = "query"; }
          ];
          tools = [ "github_pr_summary" "github_attachment" ];
        };
        "repo.push" = {
          description = "Push commits to any branch, by git or the contents and git data APIs.";
          match = [
            push
            { method = "PUT|DELETE"; path = rest "/contents/**"; }
            { method = "POST|PATCH|DELETE"; path = rest "/git/**"; }
            { graphql = { type = "mutation"; field = "createCommitOnBranch"; }; }
          ];
        };
        "repo.push.default" = {
          description = "Push to main or master.";
          match = [
            (lib.recursiveUpdate push { git.ref = "refs/heads/{main,master}"; })
            { method = "PATCH|DELETE"; path = rest "/git/refs/heads/{main,master}"; }
          ];
        };
        "pr.write" = {
          description = "Open, edit and comment on pull requests and issues.";
          match = [
            { method = "POST|PATCH|PUT|DELETE"; path = rest "/{pulls,issues}{,/**}"; }
            { graphql = { type = "mutation"; field = "{create,update,close,reopen}{PullRequest,Issue}*"; }; }
            { graphql = { type = "mutation"; field = "{add,update,delete}*{Comment,Review}*"; }; }
            { graphql = { type = "mutation"; field = "{resolve,unresolve}ReviewThread"; }; }
          ];
          tools = [ "github_comment" "github_resolve_thread" ];
        };
        "pr.merge" = {
          description = "Merge pull requests or enable auto-merge.";
          match = [
            { method = "PUT"; path = rest "/pulls/*/merge"; }
            { graphql = { type = "mutation"; field = "{mergePullRequest,enablePullRequestAutoMerge,enqueuePullRequest}"; }; }
          ];
        };
        "actions.run" = {
          description = "Dispatch, re-run or cancel workflows.";
          match = [ { method = "POST|PUT|DELETE"; path = rest "/actions/**"; } ];
        };
        "repo.admin" = {
          description = "Change settings, collaborators, hooks, branch protection; delete repos.";
          match = [
            { method = "PATCH|DELETE"; path = rest ""; }
            { method = "POST|PUT|PATCH|DELETE"; path = rest "/{collaborators,hooks,branches/*/protection,keys,environments}{,/**}"; }
          ];
        };
      };

      profiles = {
        # Everything but pushing to the default branch and administering repos.
        standard = layer {
          rules = { "*" = "allow"; "repo.push.default" = "deny"; "repo.admin" = "deny"; };
          unclassified = "allow";
        };
        # A mixin: reads only; nothing is pushed, merged, commented or run.
        read-only = layer {
          rules = { "repo.push" = "deny"; "pr.write" = "deny"; "pr.merge" = "deny"; "actions.run" = "deny"; "repo.admin" = "deny"; };
          unclassified = "deny";
        };
      };
    };
in
{
  contribs.github = { config, ... }: {
    options = {
      appId = lib.mkOption {
        type = lib.types.str;
        default = "";
        description = "GitHub App ID (GITHUB_APP_ID).";
      };

      installationId = lib.mkOption {
        type = lib.types.str;
        default = "";
        description = ''
          GitHub App installation ID (GITHUB_APP_INSTALLATION_ID). With `owners` empty,
          every agent token comes from this installation. With `owners` set, it is the
          fallback for requests that name no listed account, and may be left empty to
          use the first owner's installation.
        '';
      };

      owners = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ ];
        example = [ "my-user" "my-org" ];
        description = ''
          The GitHub accounts (users or orgs) this App serves. When set, the broker
          gives each request a token from the App's installation on the account the
          request names (its repo path, or `gh`'s GraphQL `owner`), and webhooks drop
          events from any other account. Installations on unlisted accounts are never
          used, so this is required before making the App public.
        '';
      };

      host = lib.mkOption {
        type = lib.types.str;
        default = "github.com";
        example = "github.example.com";
        description = ''
          The GitHub host: `github.com`, or a GitHub Enterprise Server hostname. The
          broker's forge proxy, http-proxy and App token minting, the webhooks' API
          calls, and `gh` in the sandbox all target it.
        '';
      };

      forgePolicy = lib.mkOption {
        type = lib.types.str;
        default = "";
        example = "my_scooter_policies.github:policy";
        description = ''
          A `module:attr` naming a ForgePolicy (scooter_broker_lib.forge) the broker
          checks on every GitHub request it makes for an agent: git push/fetch through
          the forge proxy, `gh`, the http-proxy and the agent tools. The module must be
          importable by the broker. Empty (the default) allows everything the App allows.
        '';
      };

      webhooksEnabled = lib.mkOption {
        type = lib.types.bool;
        default = config.enable;
        defaultText = lib.literalExpression "config.contribs.github.enable";
        description = "Enable webhooks.";
      };

      commentSignature = lib.mkOption {
        type = lib.types.str;
        default = "";
        example = "— ExampleBot";
        description = ''
          A line appended to every GitHub comment, review and reply the agent posts
          (via `gh`, the REST API through the forge proxy, or `github_comment`), once.
          With `tokenSecret` the agent posts as the token's user; the signature tells
          its comments apart, and webhooks drop comments that end with it so the agent
          is not fed its own replies. Empty (the default) changes nothing. Sets
          `SCOOTER_COMMENT_SIGNATURE` on the broker and webhooks.
        '';
      };

      prNotifications = lib.mkOption {
        type = lib.types.enum [ "actionable" "all" ];
        default = "actionable";
        description = ''
          Which CI and merge-queue events reach a PR's conversation. `actionable` sends
          CI failures (merge-queue runs included), re-runs, the first pass after a
          failure, and an enqueue or auto-merge that something still holds. `all` also
          sends one summary whenever every check on the PR's head commit has finished,
          and every enqueue or auto-merge. Summaries of non-Actions checks need the App
          subscribed to *Check suite* as well as *Workflow run*.
        '';
      };

      userAuth = {
        enable = lib.mkEnableOption ''
          acting as the user on GitHub in their private conversations. Each user links
          their account on Settings → GitHub, through the App's user authorization
          (OAuth) or a fine-grained PAT. In the App's settings, turn on "Expire user
          authorization tokens" and set the callback URL to
          `https://<ingress host>/contrib-api/github/callback`. To have Scooter add each
          user's SSH key to their account, grant the "Git SSH keys" account permission
        '';

        clientId = lib.mkOption {
          type = lib.types.str;
          default = "";
          example = "Iv23liAbCdEf";
          description = "The GitHub App's client ID. Empty leaves only the PAT option.";
        };

        clientSecretSecret = clib.mkSecretOption {
          key = "client-secret";
          holds = "the GitHub App client secret";
          nullable = true;
          description = "Secret holding the GitHub App's client secret, in the broker namespace.";
        };
      };

      privateKeySecret = clib.mkSecretOption {
        key = "private-key";
        holds = "the PEM";
        nullable = true;
        description = ''
          Secret holding the GitHub App private key (PEM). The secret must exist in
          the broker namespace.

          Enabling this contrib enables the GitHub provider, backed by a GitHub App:
          it vends installation tokens for git/HTTPS and the API. Set this or
          `tokenSecret`.
        '';
      };
      tokenSecret = clib.mkSecretOption {
        key = "token";
        holds = "the token";
        nullable = true;
        description = ''
          Secret holding a GitHub token (a PAT, say) the broker uses for every agent
          request in place of an App, so agents act as that token's user. Set this instead of
          `privateKeySecret`; with a token, set `commitAs` too, since there is no App
          bot to author commits.
        '';
      };
      commitAs = lib.mkOption {
        type = lib.types.nullOr (lib.types.submodule {
          options = {
            name = lib.mkOption { type = lib.types.str; example = "Alice"; };
            email = lib.mkOption { type = lib.types.str; example = "alice@example.com"; };
          };
        });
        default = null;
        description = ''
          Who sandbox commits are authored by when no linked account applies, in
          place of the App's bot. Mostly for `tokenSecret`: the token's user.
        '';
      };
    };

    config = {
      src = ./.;
      links.typeAliases = lib.importJSON ./scooter_contrib_github/link_type_aliases.json;
      sandbox.module = ./sandbox.nix;
      # The tool card the UI renders for github_comment.
      ui.tools.github_comment = { argKey = "body"; action = "commented on GitHub"; };
      # A PR or issue reads "#12 <title>" in the Linked panel and the sidebar.
      ui.linkView.entry = "ui/LinkView.tsx";

      # pyjwt+cryptography sign the RS256 App JWT that both halves mint.
      # Its own database (contrib_github) for linked user accounts.
      db = lib.mkIf config.userAuth.enable {
        enable = true;
        tables.github_user_tokens = { };
      };

      ui.settingsTabs = lib.mkIf config.userAuth.enable [{
        label = "GitHub";
        order = 55;
        entry = "ui/SettingsTab.tsx";
        api = true;
      }];

      services.broker = {
        enable = true;
        pythonDeps = ps: [ ps.pyjwt ps.cryptography ps.aiosqlite ];
        env = {
          GITHUB_USER_AUTH_ENABLED = lib.boolToString config.userAuth.enable;
          GITHUB_APP_CLIENT_ID = lib.mkIf (config.userAuth.clientId != "") config.userAuth.clientId;
          GITHUB_APP_CLIENT_SECRET = lib.mkIf (config.userAuth.clientSecretSecret != null) config.userAuth.clientSecretSecret;
          GITHUB_HOST = config.host;
          GITHUB_APP_ID = config.appId;
          # Empty would fail the broker's int parse.
          GITHUB_APP_INSTALLATION_ID = lib.mkIf (config.installationId != "") config.installationId;
          GITHUB_APP_OWNERS = lib.concatStringsSep "," config.owners;
          # A throw only when rendered: the repo's own build enables github with neither.
          GITHUB_APP_PRIVATE_KEY = lib.mkIf (config.tokenSecret == null) (
            if config.privateKeySecret != null then config.privateKeySecret
            else throw "contribs.github: set privateKeySecret (a GitHub App) or tokenSecret (a token).");
          GITHUB_TOKEN = lib.mkIf (config.tokenSecret != null) config.tokenSecret;
          GITHUB_COMMIT_NAME = lib.mkIf (config.commitAs != null) config.commitAs.name;
          GITHUB_COMMIT_EMAIL = lib.mkIf (config.commitAs != null) config.commitAs.email;
          GITHUB_FORGE_POLICY = lib.mkIf (config.forgePolicy != "") config.forgePolicy;
          SCOOTER_COMMENT_SIGNATURE = lib.mkIf (config.commentSignature != "") config.commentSignature;
        };
      };
      # Opt in with `contribs.github.permissions.profile`; forgePolicy still applies.
      inherit permissions;
      services.webhooks = {
        enable = true;
        pythonDeps = ps: [ ps.pyjwt ps.cryptography ];
        # The same App identifies the agent's own comments.
        env = {
          GITHUB_HOST = config.host;
          GITHUB_ENABLED = lib.boolToString config.webhooksEnabled;
          GITHUB_PR_NOTIFICATIONS = config.prNotifications;
          GITHUB_APP_ID = config.appId;
          GITHUB_APP_OWNERS = lib.concatStringsSep "," config.owners;
          GITHUB_APP_PRIVATE_KEY = lib.mkIf (config.privateKeySecret != null) config.privateKeySecret;
          SCOOTER_COMMENT_SIGNATURE = lib.mkIf (config.commentSignature != "") config.commentSignature;
        };
      };
    };
  };
}
