# The single-machine preset behind `nix run .#local` (docs/tutorial/local.md): one
# user on a trusted machine, a single-node cluster (k3d) with no auth proxy (a Traefik
# middleware stamps that user's identity instead), no RWX storage and no ingress
# controller beyond k3s's Traefik, and the published images.
#
# Import it from a deployment's own module too (`imports = [ scooter.kubenixModules.local ]`);
# every setting is a `mkDefault`, so the deployment's values win.
{ config, lib, ... }:
let
  inherit (lib) mkOption mkDefault types literalExpression;
  cfg = config.scooter.local;
  agentHost = config.scooter.images.agent-host;
  inherit (config.scooter.config) buildPkgs;

  # The claude-code provider's catalog, by capability.
  claudeModels = {
    "claude-opus-5-5" = { default = true; hint = "Capable and fast enough for most work."; };
    "claude-sonnet-5-5" = { hint = "Fast: simple edits, config fixes, small PRs."; };
    "claude-haiku-5-5" = { hint = "Fastest and cheapest: quick lookups, trivial edits."; };
    "claude-fable-5-1" = { hint = "Most capable, slowest: the hardest reasoning and long agentic work."; };
  };

  # The github_copilot provider's catalog: Copilot's own (dotted) ids. Which of them a
  # seat may use is GitHub's policy. goose streams GPT replies but not Claude's through
  # Copilot (those arrive as one block per turn), so a GPT model is the default.
  copilotModels = {
    "gpt-5.4" = { default = true; hint = "Capable and fast enough for most work; streams."; };
    "claude-sonnet-4.6" = { hint = "Fast: simple edits, config fixes, small PRs. Answers arrive in one block."; };
    "claude-opus-4.7" = { hint = "Most capable, slowest: the hardest reasoning. Answers arrive in one block."; };
  };

  # scooter.images.<name>.local.build: one more option on every image.
  localImage = { name, config, ... }: {
    options.local.build = mkOption {
      type = types.bool;
      default = false;
      description = ''
        For `scooter.lib.mkLocal`: build this image on this machine and import it into
        the cluster, instead of pulling the published one. For a branch or contrib CI
        hasn't published. On macOS the build runs in a `nixos/nix` container in the
        Docker VM, so it needs no Linux builder.
      '';
    };
    # mkLocal sets the tag: the content hash of the build for the Docker VM's Linux.
    config.ref.image = lib.mkIf config.local.build (lib.mkOverride 40 "scooter-local/${name}");
  };

  # contribs.<name>.local.refresh: one more option on every contrib.
  localContrib = { config, ... }: {
    options.local.refresh = mkOption {
      type = types.bool;
      default = false;
      description = ''
        For a contrib whose token a person must sign in again for, such as an SSO session:
        when it is missing, a JWT about to expire, or refused with a 401 (or whatever a
        custom `tokenproxy.credential.source` counts as refused), the broker asks
        `scooter-local refresher` for it and sends the request once more after the new
        value is mounted. A `type = "tokenproxy"` contrib asks for
        `tokenproxy.credential.secret`; another contrib asks only if it supports it
        (Databricks: key `<workspace>` of `tokensSecret`), and otherwise ignores this.
      '';
    };
  };

  optedIn = lib.filterAttrs (_: c: c.enable && c.local.refresh) config.contribs;
  refreshing = lib.filterAttrs (_: c: c.type == "tokenproxy") optedIn;
in
{
  options.scooter.images = mkOption {
    type = types.attrsOf (types.submoduleWith { modules = [ localImage ]; });
  };
  options.contribs = mkOption {
    type = types.attrsOf (types.submoduleWith { modules = [ localContrib ]; });
  };

  options.scooter.local = {
    provider = mkOption {
      type = types.enum [ "claude-code" "anthropic" "ollama" "copilot" ];
      default = "claude-code";
      description = ''
        Which model provider the preset configures: `claude-code` (a Claude
        subscription token, the agent-host-claude image), `anthropic` (an Anthropic
        API key through goose), `ollama` (a server on the host through goose) or
        `copilot` (a GitHub Copilot seat, through goose's github_copilot provider).
      '';
    };
    agentHostClaudeTag = mkOption {
      type = types.str;
      default = "@AGENT_HOST_CLAUDE_TAG@";
      description = ''
        The published `agent-host-claude` tag for the `claude-code` provider. The
        default is a placeholder that `scooter-local up` replaces with the tag it
        resolves for this revision; a deployment importing the preset sets the tag
        (see "Running on a Claude subscription" in the deploy docs).
      '';
    };
    anthropic.secret = mkOption {
      type = types.str;
      default = "agent-anthropic-key";
      description = "For the `anthropic` provider: the Secret holding the API key under `api-key`.";
    };
    copilot.secret = mkOption {
      type = types.str;
      default = "agent-copilot-token";
      description = ''
        For the `copilot` provider: the Secret holding a GitHub token of a user with a
        Copilot seat under `token`. goose exchanges it for a Copilot API token.
      '';
    };
    ollama = {
      host = mkOption {
        type = types.str;
        default = "@OLLAMA_HOST@";
        example = "http://host.k3d.internal:11434";
        description = ''
          For the `ollama` provider: the server URL as seen from inside the cluster.
          The default is a placeholder scooter-local fills in (k3d's host alias).
        '';
      };
      model = mkOption {
        type = types.str;
        default = "@OLLAMA_MODEL@";
        example = "qwen2.5-coder:7b";
        description = ''
          For the `ollama` provider: the model id. The default is a placeholder
          scooter-local fills in with the model chosen at `up`.
        '';
      };
    };
    user = mkOption {
      type = types.str;
      default = "@LOCAL_USER@";
      example = "alice";
      description = ''
        The one user, as the identity header the ingress sets on every request
        (`scooter.auth.userHeader`). Without it every caller is the `anonymous` user,
        whom the contrib APIs (kanban, personal tokens) refuse. The default is a
        placeholder scooter-local fills in at `up` (`SCOOTER_LOCAL_USER`, else the login
        name). Characters: `[A-Za-z0-9._@+-]`.
      '';
    };
    email = mkOption {
      type = types.str;
      default = "@LOCAL_EMAIL@";
      example = "alice@example.com";
      description = ''
        The user's email, as `scooter.auth.emailHeader`. The default is a placeholder
        scooter-local fills in at `up` (`SCOOTER_LOCAL_EMAIL`, else `git config
        user.email`, else empty, which sends none).
      '';
    };
    dns.forward = mkOption {
      type = types.attrsOf (types.nonEmptyListOf types.str);
      default = { };
      example = { "corp.example.com" = [ "192.168.5.1" ]; };
      description = ''
        Nameservers for some domains, in place of the cluster's upstream DNS: names only
        a VPN's split DNS knows, say. The addresses are as the Docker VM sees them (on
        colima the host is `192.168.5.1`).
      '';
    };
    dns.hosts = mkOption {
      type = types.attrsOf types.str;
      default = { };
      example = { "host.k3d.internal" = "192.168.5.2"; };
      description = ''
        Fixed addresses for names, answered by the cluster's DNS. k3d's own
        `host.k3d.internal` entry is lost when k3s restarts, and on colima it points at
        the Docker network's gateway, which doesn't reach the host's loopback; colima's
        `192.168.5.2` does.
      '';
    };
    credentials = mkOption {
      type = types.attrsOf (types.attrsOf (types.submodule {
        options = {
          file = mkOption {
            type = types.nullOr types.str;
            default = null;
            example = "/run/secrets/github_token";
            description = "A host file holding the value; trailing whitespace is dropped.";
          };
          command = mkOption {
            type = types.nullOr types.str;
            default = null;
            example = "databricks auth token --profile dev -o json | jq -r .access_token";
            description = ''
              A `bash -c` command whose stdout is the value. Runs on the host, with its PATH,
              no stdin, and a time limit (`SCOOTER_LOCAL_CREDENTIAL_TIMEOUT` seconds, default
              120), so a command waiting on a sign-in can't stall the sync.
            '';
          };
          login = mkOption {
            type = types.nullOr types.str;
            default = null;
            example = "databricks auth login --profile dev";
            description = ''
              A `bash -c` command that signs in again, opening a browser if it must. It runs
              only when the broker asks for this key (`scooter-local refresher`) and the
              `command` fails or returns the value the Secret already has; then the `command`
              runs once more. Limited to `SCOOTER_LOCAL_LOGIN_TIMEOUT` seconds (default 150).
            '';
          };
          fix = mkOption {
            type = types.nullOr types.str;
            default = null;
            example = "databricks auth login --profile dev";
            description = "What to run when the source fails, shown by `scooter-local status`.";
          };
        };
      }));
      default = { };
      example = literalExpression ''
        {
          github-pat.token.file = "/run/secrets/github_token";
          databricks-tokens.dev.command = "databricks auth token --profile dev -o json | jq -r .access_token";
        }
      '';
      description = ''
        Secrets read from the host: `<secret>.<key>` is one key, from a `file` or a
        `command`. `scooter-local up` writes them before deploying and `scooter-local
        sync` refreshes them. A source that fails keeps the key's current value; a
        changed Secret restarts the Deployments that read it as env.

        A broker credential that opts into refreshing (a `tokenproxy` contrib's
        `local.refresh`, say) asks `scooter-local refresher` for its key when the
        token is missing, expiring or refused, and retries the request once the new
        value is mounted.
      '';
    };
    refresherPort = mkOption {
      type = types.port;
      default = 47321;
      description = ''
        The port `scooter-local refresher` listens on (`SCOOTER_LOCAL_REFRESHER_PORT`
        overrides it at run time) and the broker reaches at `host.k3d.internal`, through
        `scooter.broker.credentialRefresh.url`.
      '';
    };
    assetsHostPath = mkOption {
      type = types.str;
      default = "/var/lib/scooter/assets";
      description = ''
        Host directory on the single node backing the agent-host's assets volume
        (the platform's `conversationController.assets.hostPath` escape hatch);
        scooter-local bind-mounts its state directory there.
      '';
    };
  };

  config = {
    scooter = lib.mkMerge [
      {
        namespace = mkDefault "scooter";
        ui.enable = mkDefault true;
        broker.enable = mkDefault true;
        # `scooter-local refresher` on the host; a credential asks only if it opts in.
        broker.credentialRefresh.url = mkDefault "http://host.k3d.internal:${toString cfg.refresherPort}";
        broker.extraEnv = lib.optional (refreshing != { }) {
          name = "TOKENPROXY_REFRESH";
          value = builtins.toJSON (lib.mapAttrs (_: c: c.tokenproxy.credential.secret) refreshing);
        } ++ lib.optional (optedIn != { }) {
          # Every opted-in contrib, for ones whose own provider picks the Secret key.
          name = "CREDENTIAL_REFRESH_CONTRIBS";
          value = builtins.toJSON (lib.attrNames optedIn);
        };

        # SECURITY: one user on their own machine. The router trusts whatever identity
        # header arrives (none: the `anonymous` user), so this must only ever be
        # reachable from that machine; scooter-local binds the port to 127.0.0.1.
        auth.enforce = mkDefault false;

        # k3s ships Traefik, and a host-less rule is a catch-all, so the stock Ingress
        # serves http://localhost:<port> with nothing else installed. The middleware
        # below stamps the one user's identity on every request (and overwrites any
        # copy a client sent).
        ingress = {
          enable = mkDefault true;
          className = mkDefault "traefik";
          annotations."traefik.ingress.kubernetes.io/router.middlewares" =
            mkDefault "${config.scooter.namespace}-local-identity@kubernetescrd";
        };

        # Plain-runc k3d cannot confine; the one trusted user accepts that.
        sandboxUserNamespace = mkDefault false;
        allowUnconfinedSandbox = mkDefault true;

        # One of everything.
        replicas = mkDefault 1;
        statelessReplicas = mkDefault 1;
        conversationController = {
          replicas = mkDefault 1;
          routerReplicas = mkDefault 1;
          # The controller autoscales agent-host from a warm fleet of two; here one pod
          # serves up to podCap conversations before a second is worth its memory.
          minReplicas = mkDefault 1;
          # No RWX provisioner on a single node: hostPath for the assets volume, and
          # no history mirror (conversation history lives in Postgres).
          assets.hostPath = mkDefault cfg.assetsHostPath;
          historyMirror.enable = mkDefault false;
        };

        # Sized for a laptop; the agent can still ask for `medium`.
        sandboxSizes = mkDefault {
          small = { cpu = "1"; memory = "2Gi"; hint = "Scripts, small repos."; default = true; };
          medium = { cpu = "2"; memory = "4Gi"; hint = "Builds and test suites."; };
        };
        idleSuspendMs = mkDefault (30 * 60 * 1000);

        # Linked PRs (the sidebar and board badges) live in the webhooks database's
        # resource_links, which exists only with webhooks on. No provider is set up and
        # there is no receiver Ingress, so nothing is reachable from outside.
        webhooks.enable = mkDefault true;

        agent.name = mkDefault "Scooter";
      }
      # The in-cluster Claude Code SDK on a subscription token (`claude setup-token`).
      (lib.mkIf (cfg.provider == "claude-code") {
        agent = {
          provider = mkDefault "claude-code";
          claudeCode.tokenSecret = mkDefault "agent-claude-code-token";
          availableModels.claude-code = mkDefault claudeModels;
        };
        # The claude CLI is unfree, so the platform cannot pick this image (or compute
        # its tag) itself; scooter-local fills the tag in at `up` (issue #824).
        images.agent-host.ref = lib.mkIf (!agentHost.local.build) {
          image = mkDefault "${config.scooter.registryPrefix}agent-host-claude";
          tag = lib.mkOverride 20 cfg.agentHostClaudeTag;
        };
        # local.build: the claude variant; choosing this provider opts into its unfree CLI.
        images.agent-host.claude = lib.mkIf agentHost.local.build {
          enable = true;
          package = mkDefault (import buildPkgs.path {
            inherit (buildPkgs.stdenv.hostPlatform) system;
            config.allowUnfreePredicate = p: lib.getName p == "claude-code";
          }).claude-code;
        };
      })
      # goose's Anthropic provider on an API key.
      (lib.mkIf (cfg.provider == "anthropic") {
        agent = {
          provider = mkDefault "anthropic";
          secretEnv.ANTHROPIC_API_KEY = mkDefault { secret = cfg.anthropic.secret; key = "api-key"; };
          availableModels.goose = mkDefault claudeModels;
        };
      })
      # goose's Ollama provider against a server on the host.
      (lib.mkIf (cfg.provider == "ollama") {
        agent = {
          provider = mkDefault "ollama";
          env.OLLAMA_HOST = mkDefault cfg.ollama.host;
          availableModels.goose.${cfg.ollama.model} = mkDefault {
            default = true;
            hint = "The local Ollama model.";
          };
        };
      })
      # goose's GitHub Copilot provider on a seat's GitHub token. goose keeps the
      # exchanged Copilot token under the agent-host's $HOME (an emptyDir), never in a
      # sandbox; a rollout wipes it and goose exchanges again on the next launch.
      (lib.mkIf (cfg.provider == "copilot") {
        agent = {
          provider = mkDefault "github_copilot";
          secretEnv.GITHUB_COPILOT_TOKEN = mkDefault { secret = cfg.copilot.secret; key = "token"; };
          availableModels.copilot = mkDefault copilotModels;
        };
      })
    ];

    # Traefik's Middleware (k3s installs the CRD), here only to set the identity
    # headers; an empty value makes Traefik remove the header.
    kubernetes.customTypes = [{
      group = "traefik.io";
      version = "v1alpha1";
      kind = "Middleware";
      attrName = "traefikMiddlewares";
      module = { freeformType = types.attrsOf types.anything; };
    }];
    kubernetes.resources.traefikMiddlewares.local-identity = {
      metadata.namespace = config.scooter.namespace;
      spec.headers.customRequestHeaders = {
        ${config.scooter.auth.userHeader} = cfg.user;
        ${config.scooter.auth.emailHeader} = cfg.email;
      };
    };

    # k3s's CoreDNS imports the `*.server` blocks of this optional ConfigMap.
    kubernetes.resources.configMaps.coredns-custom = lib.mkIf (cfg.dns.forward != { } || cfg.dns.hosts != { }) {
      metadata.namespace = "kube-system";
      data =
        let both = builtins.attrNames (builtins.intersectAttrs cfg.dns.forward cfg.dns.hosts);
        in
        if both != [ ] then
          throw "scooter.local.dns: ${lib.concatStringsSep ", " both} in both dns.forward and dns.hosts"
        else
          lib.mapAttrs' (domain: servers: lib.nameValuePair "${domain}.server" ''
            ${domain}:53 {
              forward . ${toString servers}
              cache 30
            }
          '') cfg.dns.forward
          // lib.mapAttrs' (name: address: lib.nameValuePair "${name}.server" ''
            ${name}:53 {
              hosts {
                ${address} ${name}
              }
            }
          '') cfg.dns.hosts;
    };

    # The contribs that need no credentials.
    contribs = {
      ask-user.enable = mkDefault true;
      commits.enable = mkDefault true;
      duckduckgo.enable = mkDefault true;
      files.enable = mkDefault true;
      handoff.enable = mkDefault true;
      kanban.enable = mkDefault true;
      personalization.enable = mkDefault true;
      settings.enable = mkDefault true;
      tour.enable = mkDefault true;
      shares.enable = mkDefault true;
      skills.enable = mkDefault true;
    };
  };
}
