# One provider per workspace (databricks-<name>); ./deployment.nix mounts the tokens.
{ lib, ... }:
let
  inherit (lib) mkOption types;
in
{
  contribs.databricks = { config, ... }: {
    options = {
      workspaces = mkOption {
        type = types.attrsOf (types.submodule {
          options.host = mkOption {
            type = types.str;
            example = "https://acme-dev.cloud.databricks.com";
            description = "The workspace URL.";
          };
          options.apps = mkOption {
            type = types.listOf types.str;
            default = [ ];
            example = [ "https://my-app-1234.aws.databricksapps.com" ];
            description = ''
              Databricks App URLs reached with this workspace's token and grant
              (every path, e.g. /logz and /invocations). Exact hosts, or "*" for
              every app the workspace lists (GET /api/2.0/apps) when the broker
              starts; an app created later needs a broker restart. An app another
              workspace lists stays with that workspace.
            '';
          };
          options.auth = mkOption {
            type = types.enum [ "oauth" "pat" ];
            default = "oauth";
            description = ''
              The token kind in key `<name>` of tokensSecret. `"oauth"`: a short-lived
              token (`databricks auth token`); with scooter-local's
              `contribs.databricks.local.refresh`, a missing, expiring or refused one
              asks the host to sign in again. `"pat"`: a personal access token, where
              the workspace allows them; the broker never asks for a new one, so a
              revoked PAT returns the 401.
            '';
          };
          options.forge = mkOption {
            type = types.bool;
            default = true;
            description = ''
              Intercept the workspace host (and its apps) in the sandbox's forge
              proxy. A host belongs to one forge workspace only, so a second
              identity on a host another workspace claims (e.g. a service
              principal's token) sets this false: it is then reached only as
              `agent-broker databricks-<name>/…`, and lists no apps.
            '';
          };
        });
        default = { };
        example = { dev.host = "https://acme-dev.cloud.databricks.com"; };
        description = ''
          Workspaces by name (lowercase, [a-z0-9-]). Each mounts as provider
          `databricks-<name>`; its token is key `<name>` of tokensSecret.
        '';
      };
      grantHours = mkOption {
        type = types.numbers.nonnegative;
        default = 0;
        example = 4;
        description = ''
          Ask the conversation's owner before its first call to a workspace: an
          approval card grants read (GET/HEAD) or read-write access to that workspace
          for this many hours, listed in the Approvals tab to extend or revoke.
          0 sends every call without asking.
        '';
      };
      tokensSecret = mkOption {
        type = types.str;
        default = "databricks-tokens";
        description = ''
          Secret in the broker namespace holding one access token per workspace,
          mounted as files. Optional: a missing key sends no token (401).
        '';
      };
    };

    config =
      let
        # "https://Foo.x:443/p" -> "foo.x", as the broker sees it.
        hostname = u: lib.toLower (lib.head (lib.splitString ":" (lib.head (lib.splitString "/" (lib.last (lib.splitString "://" u))))));
        forgeHosts = lib.concatMap (w: map hostname ([ w.host ] ++ lib.remove "*" w.apps))
          (lib.attrValues (lib.filterAttrs (_: w: w.forge) config.workspaces));
        pathOnly = lib.attrNames (lib.filterAttrs (_: w: !w.forge) config.workspaces);
      in
      {
        src = ./.;

        # Its own database (contrib_databricks), for the grants.
        db = {
          enable = true;
          tables.databricks_grants = { };
        };

        services.broker = {
          enable = true;
          env = {
            DATABRICKS_WORKSPACES = builtins.toJSON (lib.mapAttrs (_: w: w.host) config.workspaces);
            DATABRICKS_APPS = builtins.toJSON (lib.mapAttrs (_: w: w.apps) config.workspaces);
            DATABRICKS_PAT = builtins.toJSON (lib.attrNames (lib.filterAttrs (_: w: w.auth == "pat") config.workspaces));
            # A throw, since kubenix has no `assertions` option.
            DATABRICKS_PATH_ONLY =
              if forgeHosts != lib.unique forgeHosts then
                throw "contribs.databricks: a host or app belongs to two workspaces with forge = true; set forge = false on all but one"
              else if lib.any (w: !w.forge && w.apps != [ ]) (lib.attrValues config.workspaces) then
                throw "contribs.databricks: a workspace with forge = false cannot list apps"
              else builtins.toJSON pathOnly;
            DATABRICKS_TOKENS_DIR = "/var/run/scooter/databricks";
            DATABRICKS_TOKENS_SECRET = config.tokensSecret;
            DATABRICKS_GRANT_MINUTES = toString (builtins.floor (config.grantHours * 60));
          };
        };
        # Workspace access is approved in-conversation, at /databricks/approvals.
        approvals = lib.mkIf (config.grantHours > 0) { grants = true; };
        skills."scooter-databricks.md" = ./skills/scooter-databricks.md;
      };
  };
}
