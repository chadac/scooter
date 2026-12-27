{ lib, ... }:
let
  clib = import ../lib.nix { inherit lib; };
  # ("ghes-a", "TOKEN") -> "GITHUB_PROFILE_GHES_A_TOKEN"; config.py's profile_env.
  profileEnv = n: what: "GITHUB_PROFILE_${lib.toUpper (lib.replaceStrings [ "-" ] [ "_" ] n)}_${what}";

  # How to reach one GitHub host: the root options, and each profile's.
  connectionOptions = { root }: {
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

    host = lib.mkOption ({
      type = lib.types.str;
    } // lib.optionalAttrs root {
      default = "github.com";
    } // {
      example = "github.example.com";
      description = ''
        The GitHub host: `github.com`, or a GitHub Enterprise Server hostname. The
        broker's forge proxy, http-proxy and App token minting, the webhooks' API
        calls, and `gh` in the workspace all target it.
      '';
    });

    userAuth = {
      enable = lib.mkEnableOption ''
        acting as the user on GitHub in their private conversations. Each user links
        their account on Settings → GitHub, through the App's user authorization
        (OAuth) or a fine-grained PAT. In the App's settings, turn on "Expire user
        authorization tokens" and set the callback URL to
        `https://<ingress host>/contrib-api/github/callback`, or for a profile
        `https://<ingress host>/contrib-api/github/<profile>/callback`. To have
        Scooter add each user's SSH key to their account, grant the "Git SSH keys"
        account permission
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
  };

  anyUserAuth = cfg: cfg.userAuth.enable || lib.any (p: p.userAuth.enable) (lib.attrValues cfg.profiles);

  # A throw, since kubenix has no `assertions` option. Two connections on one host
  # must split it by `owners`, with at most one serving every other account.
  checkProfiles = cfg:
    let
      names = lib.attrNames cfg.profiles;
      all = [ cfg ] ++ lib.attrValues cfg.profiles;
      onHost = h: lib.filter (c: c.host == h) all;
      lower = map lib.toLower;
      clash = h:
        let cs = onHost h; owned = lib.concatMap (c: lower c.owners) cs; in
        lib.length (lib.filter (c: c.owners == [ ]) cs) > 1 || lib.length (lib.unique owned) != lib.length owned;
      bad = lib.filter (n: builtins.match "[a-z0-9]([a-z0-9-]*[a-z0-9])?" n == null || n == "default") names;
      # Rules written before capabilities were named per connection.
      p = cfg.permissions;
      bare = lib.filter (k: p.catalog ? ${k})
        (lib.attrNames p.rules ++ lib.concatMap (l: lib.attrNames l.rules) (lib.attrValues p.profiles));
      badHost = lib.filter (n: builtins.match "[a-z0-9.-]+" cfg.profiles.${n}.host == null) names;
      noAuth = lib.filter (n: let p = cfg.profiles.${n}; in
        (p.tokenSecret == null) == (p.privateKeySecret == null) || (p.privateKeySecret != null && p.appId == "")) names;
      clashing = lib.filter clash (lib.unique (map (c: c.host) all));
    in
    if bad != [ ] then throw "contribs.github.profiles: name profiles in lowercase letters, digits and -, not `default` (${lib.concatStringsSep ", " bad})"
    else if badHost != [ ] then throw "contribs.github.profiles: `host` is a lowercase hostname, e.g. github.example.com (${lib.concatStringsSep ", " badHost})"
    else if noAuth != [ ] then throw "contribs.github.profiles: set appId + privateKeySecret (a GitHub App) or tokenSecret, not both (${lib.concatStringsSep ", " noAuth})"
    else if bare != [ ] then throw "contribs.github.permissions: capabilities are named per connection; for ${lib.concatStringsSep ", " bare} write `default.<capability>` (the root), `<profile>.<capability>` or `*.<capability>` (every connection)"
    else if clashing != [ ] then throw "contribs.github.profiles: connections on ${lib.concatStringsSep ", " clashing} need disjoint `owners`, with at most one leaving it empty"
    else builtins.toJSON (lib.mapAttrs (_: p: {
      inherit (p) host owners;
      user_auth = p.userAuth.enable;
      client_id = p.userAuth.clientId;
      app_id = p.appId;
      installation_id = p.installationId;
    }) cfg.profiles);
in
{
  contribs.github = { config, ... }: {
    options = connectionOptions { root = true; } // {
      forgePolicy = lib.mkOption {
        type = lib.types.str;
        default = "";
        example = "my_scooter_policies.github:policy";
        description = ''
          A `module:attr` naming a ForgePolicy (scooter_broker_lib.forge) the broker
          checks on every GitHub request it makes for an agent: git push/fetch through
          the forge proxy, `gh`, the http-proxy and the agent tools. The module must be
          importable by the broker. Empty (the default) allows everything the App allows.
          It checks every connection's requests; `permissions` can tell them apart.
        '';
      };

      permissions = lib.mkOption {
        type = lib.types.submodule {
          options.catalog = lib.mkOption {
            type = lib.types.attrsOf (lib.types.submodule {
              options = {
                description = lib.mkOption {
                  type = lib.types.str;
                  example = "Dispatch the deploy workflow";
                  description = "What it lets the agent do; \" on <host>\" is appended.";
                };
                match = lib.mkOption {
                  type = lib.types.listOf lib.types.attrs;
                  default = [ ];
                  example = [ { method = "POST"; repoPath = "/actions/workflows/deploy.yml/dispatches"; } ];
                  description = "Request shapes, as in `capabilities`; each is pinned to the connection's host.";
                };
                tools = lib.mkOption {
                  type = lib.types.listOf lib.types.str;
                  default = [ ];
                  description = "MCP tools that exercise it, on the root's (`default.*`) copy only.";
                };
                profiles = lib.mkOption {
                  type = lib.types.listOf lib.types.str;
                  default = [ "*" ];
                  example = [ "default" "work-*" ];
                  description = "Globs over the connections that get it: `default` (the root) and profile names.";
                };
              };
            });
            example = lib.literalExpression ''
              { "deploy.run" = { description = "Dispatch the deploy workflow";
                  match = [ { method = "POST"; repo = "acme/deploy"; repoPath = "/actions/workflows/*/dispatches"; } ];
                  profiles = [ "work" ]; }; }
            '';
            description = ''
              The capabilities each connection gets, named `<connection>.<name>` (`default.pulls.write`,
              `work.pulls.write`), so rules can target them. Entries add to the shipped ones, and
              lists merge into theirs.
            '';
          };
        };
      };

      profiles = lib.mkOption {
        type = lib.types.attrsOf (lib.types.submodule {
          options = connectionOptions { root = false; };
        });
        default = { };
        example = lib.literalExpression ''
          {
            # GitHub Enterprise Server, on its own App.
            work = { host = "github.example.com"; appId = "12"; privateKeySecret.name = "ghes-app-key"; };
            # One more org on github.com, on a personal access token.
            oss = { host = "github.com"; owners = [ "my-oss-org" ]; tokenSecret.name = "oss-pat"; };
          }
        '';
        description = ''
          More connections beside the root one, each to a host (github.com or a GHES
          hostname) through its own App or token. `git`, `gh`, the API and the
          `github_*` tools reach every profile's host. On a host several connections
          serve, a request goes to the one whose `owners` lists the account it names,
          else to the one with no `owners`. With `userAuth`, users link an account
          per profile, used for that profile's requests. `permissions` has a copy of
          every capability per profile, as `<profile>.<capability>`. Webhooks, `commitAs`,
          `commentSignature` and `prNotifications` stay with the root.
        '';
      };

      webhooksEnabled = lib.mkOption {
        type = lib.types.bool;
        default = config.enable;
        defaultText = lib.literalExpression "config.contribs.github.enable";
        description = "Enable webhooks.";
      };

      pollPrState = lib.mkOption {
        type = lib.types.bool;
        default = config.enable && !config.webhooksEnabled;
        defaultText = lib.literalExpression "config.contribs.github.enable && !config.contribs.github.webhooksEnabled";
        description = ''
          Check every linked PR that isn't merged or closed once a minute, so its icon in
          the UI turns merged or closed without webhooks. For a deployment GitHub can't
          reach, such as `scooter-local`.
        '';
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


      commitAs = lib.mkOption {
        type = lib.types.nullOr (lib.types.submodule {
          options = {
            name = lib.mkOption { type = lib.types.str; example = "Alice"; };
            email = lib.mkOption { type = lib.types.str; example = "alice@example.com"; };
          };
        });
        default = null;
        description = ''
          Who workspace commits are authored by when no linked account applies, in
          place of the App's bot. Mostly for `tokenSecret`: the token's user.
        '';
      };
    };

    config = {
      src = ./.;
      links.typeAliases = lib.importJSON ./scooter_contrib_github/link_type_aliases.json;
      workspace.module = ./workspace.nix;
      # The tool card the UI renders for github_comment.
      ui.tools.github_comment = { argKey = "body"; action = "commented on GitHub"; };
      # A PR or issue reads "#12 <title>" in the Linked panel and the sidebar.
      ui.linkView.entry = "ui/LinkView.tsx";

      # Machine events; a linked PR gets them by default.
      agent.topics = let
        pr = [ "github:pull_request:" "github:repo:" "github:branch:" ];
        scopes = [ "github:repo:" "github:branch:" ];
      in {
        "github.push" = { description = "A branch is pushed; the body lists the commits."; resources = [ "github:repo:" "github:branch:" ]; inherit scopes; filters = [ "ref" "pusher" ]; };
        "github.ci.completed" = { description = "A workflow run finishes on any branch."; resources = [ "github:repo:" "github:branch:" ]; inherit scopes; filters = [ "workflow" "conclusion" "branch" "event" ]; };
        "github.ci.failed" = { description = "CI fails on a PR, or on its merge group."; resources = pr; inherit scopes; filters = [ "workflow" "base" ]; };
        "github.ci.passed" = { description = "CI goes green on a PR after failing."; resources = pr; inherit scopes; filters = [ "workflow" "base" ]; };
        "github.ci.finished" = { description = "Every check on a PR's head has finished (notifications = \"all\")."; resources = pr; inherit scopes; filters = [ "base" ]; };
        "github.pr.conflict" = { description = "A PR starts conflicting with its base."; resources = pr; inherit scopes; filters = [ "base" ]; };
        "github.pr.merged" = { description = "A PR is merged."; resources = pr; inherit scopes; filters = [ "base" "author" ]; };
        "github.pr.closed" = { description = "A PR is closed without merging."; resources = pr; inherit scopes; filters = [ "base" "author" ]; };
        "github.pr.queued" = { description = "A PR is queued to merge (auto-merge or the merge queue)."; resources = pr; inherit scopes; filters = [ "base" ]; };
        "github.pr.dequeued" = { description = "A PR leaves the merge queue without merging."; resources = pr; inherit scopes; filters = [ "base" "reason" ]; };
      };

      # pyjwt+cryptography sign the RS256 App JWT that both halves mint.
      # Its own database (contrib_github) for linked user accounts.
      db = lib.mkIf (anyUserAuth config) {
        enable = true;
        tables.github_user_tokens = { };
      };

      onboarding.steps.link-github = lib.mkIf (anyUserAuth config) {
        title = "Link your GitHub account";
        why = "So in your private conversations the agent opens pull requests and comments as you, not as a bot.";
        order = 20;
        settingsTab = "github";
      };

      ui.settingsTabs = lib.mkIf (anyUserAuth config) [{
        label = "GitHub";
        section = "integrations";
        order = 10;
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
          GITHUB_PROFILES = checkProfiles config;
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
        } // lib.concatMapAttrs (n: p:
          lib.optionalAttrs (p.privateKeySecret != null) { ${profileEnv n "APP_PRIVATE_KEY"} = p.privateKeySecret; }
          // lib.optionalAttrs (p.tokenSecret != null) { ${profileEnv n "TOKEN"} = p.tokenSecret; }
          // lib.optionalAttrs (p.userAuth.clientSecretSecret != null) { ${profileEnv n "APP_CLIENT_SECRET"} = p.userAuth.clientSecretSecret; }) config.profiles;
      };
      # Opt in with `contribs.github.permissions.profile`; forgePolicy still applies.
      permissions = import ./permissions.nix { inherit lib; inherit (config) host profiles; inherit (config.permissions) catalog; };
      services.webhooks = {
        enable = true;
        pythonDeps = ps: [ ps.pyjwt ps.cryptography ];
        # The same App identifies the agent's own comments.
        env = {
          GITHUB_HOST = config.host;
          GITHUB_ENABLED = lib.boolToString config.webhooksEnabled;
          GITHUB_POLL_PR_STATE = lib.boolToString config.pollPrState;
          # The poll's credential when there's no App.
          GITHUB_TOKEN = lib.mkIf (config.tokenSecret != null) config.tokenSecret;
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
