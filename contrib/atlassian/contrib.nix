# What atlassian is; its deployment half is ./deployment.nix. It also enables and
# configures contribs.jira, which keeps Jira's tools, webhooks and links.
{ lib, config, ... }:
let
  inherit (lib) mkOption types;
  clib = import ../lib.nix { inherit lib; };
  atl = config.contribs.atlassian;
  token = atl.auth == "token";
  # Under token auth a product runs only with its site and token.
  on = p: atl.${p}.enable && (!token || (atl.${p}.siteUrl != "" && atl.${p}.tokenSecret != null));
  hostOf = url: let m = builtins.match "[A-Za-z]+://([^/:?#]+).*" url; in if m == null then "" else lib.toLower (lib.head m);

  # Per-product options for auth = "token".
  tokenSite = name: key: {
    siteUrl = mkOption {
      type = types.str;
      default = "";
      example = if name == "Jira" then "https://jira.corp.example.com" else "https://acme.atlassian.net";
      description = ''
        Under `auth = "token"`, the ${name} site root, with any context path
        (`https://corp.example.com/${lib.toLower name}`). Its host is the one the forge
        proxy intercepts, so use the hostname the workspace calls, not an alias.
      '';
    };
    flavor = mkOption {
      type = types.enum [ "cloud" "dc" ];
      default = if atl.email != "" then "cloud" else "dc";
      defaultText = lib.literalExpression ''if email != "" then "cloud" else "dc"'';
      description = ''
        `cloud` (*.atlassian.net) or `dc` (Data Center / Server). It sets the API
        paths: Confluence DC has no `/wiki` prefix and only the v1 content API.
      '';
    };
    tokenSecret = clib.mkSecretOption {
      inherit key;
      holds = "the ${name} token";
      nullable = true;
      description = ''
        Under `auth = "token"`, a Secret in the broker namespace holding a Cloud API
        token for `email` (id.atlassian.com → Security → API tokens) or a Data Center
        personal access token. Mounted as a file and re-read on every request. Null
        leaves ${name} off.
      '';
    };
  };
  creds = lib.optionalAttrs (atl.credentialsSecret != null) {
    ATLASSIAN_CLIENT_ID = { inherit (atl.credentialsSecret) name; key = atl.credentialsSecret.clientIdKey; };
    ATLASSIAN_CLIENT_SECRET = { inherit (atl.credentialsSecret) name; key = atl.credentialsSecret.clientSecretKey; };
  } // lib.optionalAttrs (atl.cloudId != "") { ATLASSIAN_CLOUD_ID = atl.cloudId; };

  # deployment.nix mounts each product's token at <dir>/<product>/token.
  tokenEnv =
    let
      sameHost = on "jira" && on "confluence" && hostOf atl.jira.siteUrl == hostOf atl.confluence.siteUrl;
    in
    # The forge proxy picks a token by host, so one host can't hold two.
    assert !sameHost || atl.jira.tokenSecret == atl.confluence.tokenSecret || throw ''
      contribs.atlassian: Jira and Confluence share the host ${hostOf atl.jira.siteUrl}, so they
      need the same tokenSecret (jira.tokenSecret and confluence.tokenSecret differ).
    '';
    {
      ATLASSIAN_AUTH = "token";
      ATLASSIAN_EMAIL = atl.email;
      ATLASSIAN_TOKENS_DIR = "/var/run/scooter/atlassian";
    } // lib.concatMapAttrs (p: P: lib.optionalAttrs (on p) {
      "ATLASSIAN_${P}_SITE_URL" = atl.${p}.siteUrl;
      "ATLASSIAN_${P}_FLAVOR" = atl.${p}.flavor;
    }) { jira = "JIRA"; confluence = "CONFLUENCE"; };
in
{
  contribs.atlassian = { config, ... }: {
    options.auth = mkOption {
      type = types.enum [ "oauth" "token" ];
      default = "oauth";
      description = ''
        `oauth`: one OAuth app (`credentialsSecret`, `cloudId`) for every product,
        through `api.atlassian.com`. `token`: each product on its own site
        (`jira.siteUrl`, `confluence.siteUrl`) with an API token or Data Center
        personal access token, for a user or site with no OAuth app. Either way the
        `jira_*` and `confluence_*` tools work, and so does `curl` to the site.
      '';
    };

    options.email = mkOption {
      type = types.str;
      default = "";
      example = "me@acme.com";
      description = ''
        Under `auth = "token"`, the Atlassian account the Cloud API tokens belong to:
        the token goes upstream as Basic `email:token`. Leave it empty for Data Center
        personal access tokens, which go as Bearer.
      '';
    };

    options.credentialsSecret = mkOption {
      default = null;
      example = { name = "atlassian-oauth"; };
      description = ''
        Secret in the broker namespace holding the Atlassian OAuth app's client
        id and secret (a service account's client-credentials app). One app
        serves every product: give it the Jira and Confluence scopes the agent
        may use, since those scopes are the upper limit on what it can do. Null
        leaves the integration configured but inert.
      '';
      type = types.nullOr (types.submodule {
        options = {
          name = mkOption { type = types.str; description = "Secret name."; };
          clientIdKey = mkOption { type = types.str; default = "ATLASSIAN_CLIENT_ID"; description = "Key holding the client id."; };
          clientSecretKey = mkOption { type = types.str; default = "ATLASSIAN_CLIENT_SECRET"; description = "Key holding the client secret."; };
        };
      });
    };

    options.cloudId = mkOption {
      type = types.str;
      default = "";
      example = "1324a887-45db-1bf4-1e99-ef0ff456d421";
      description = ''
        The site's cloud id, from `https://<site>.atlassian.net/_edge/tenant_info`.
        Only `api.atlassian.com/ex/<product>/<cloudId>/` paths get the token.
      '';
    };

    options.siteUrl = mkOption {
      type = types.str;
      default = "";
      example = "https://acme.atlassian.net";
      description = ''
        The site root, for the human links of issues and pages the agent
        creates. The proxy intercepts only `api.atlassian.com`.
      '';
    };

    options.forgePolicy = mkOption {
      type = types.str;
      default = "";
      example = "my_scooter_policies.atlassian:policy";
      description = ''
        A `module:attr` naming a ForgePolicy (scooter_broker_lib.forge) the broker
        checks on every proxied Atlassian request before injecting the token.
        The product is in `path`. Empty allows everything the app's scopes allow.
      '';
    };

    options.jira = tokenSite "Jira" "JIRA_TOKEN" // {
      enable = mkOption {
        type = types.bool;
        default = true;
        description = ''
          Proxy Jira (`/ex/jira/<cloudId>/`) and ship Jira's agent tools, issue
          links and UI (contribs.jira).
        '';
      };
      webhooksEnabled = mkOption {
        type = types.bool;
        default = false;
        description = ''
          Serve `/webhooks/jira` for a Jira admin webhook. Set `JIRA_WEBHOOK_SECRET`
          in the webhooks Secret (`scooter.webhooks.secretName`) and the same value
          as the webhook's Secret in Jira; without both, every delivery gets a 401.
        '';
      };
    };

    options.confluence = tokenSite "Confluence" "CONFLUENCE_TOKEN" // {
      enable = mkOption {
        type = types.bool;
        default = true;
        description = ''
          Proxy Confluence (`/ex/confluence/<cloudId>/`, or the site under
          `auth = "token"`) and ship its agent tools (`confluence_*`), page links and UI.
        '';
      };
    };

    config = {
      src = ./.;
      dependsOn = [ "jira" ];
      services.broker = {
        enable = true;
        env = (if token then tokenEnv else creds) // {
          ATLASSIAN_PRODUCTS = lib.concatStringsSep " " (lib.filter on [ "jira" "confluence" ]);
          ATLASSIAN_SITE_URL = lib.mkIf (config.siteUrl != "") config.siteUrl;
          ATLASSIAN_FORGE_POLICY = lib.mkIf (config.forgePolicy != "") config.forgePolicy;
        };
        # jira's OAuth source, plus Confluence's Markdown conversion.
        pythonDeps = ps: [ ps.scooterContrib.jira ps.markdown-it-py ps.markdownify ps.beautifulsoup4 ];
      };
      # The Confluence chip, icon and cards; Jira's live in contribs.jira.
      ui = lib.mkIf (on "confluence") {
        sources.atlassian-confluence = {
          label = "Confluence"; icon = ./confluence.svg; color = "#1868DB"; linkProvider = true;
        };
        tools.confluence_comment = {
          source = "atlassian-confluence";
          argKey = "body";
          action = "commented on Confluence";
        };
        tools.confluence_create_page = {
          source = "atlassian-confluence";
          argKey = "title";
          action = "created a Confluence page";
        };
      };
      skills."scooter-atlassian.md" = ./skills/scooter-atlassian.md;
      # Opt in with `contribs.atlassian.permissions.profile`; forgePolicy still applies.
      permissions = import ./permissions.nix { inherit lib; };
    };
  };

  # Jira's webhooks need this client; the broker env already has it.
  # mkIf per field: element-level mkIf recurses through attrsOf.
  contribs.jira = lib.mapAttrs (_: lib.mkIf (atl.enable && on "jira")) {
    enable = true;
    fromAtlassian = true;
    siteUrl = if token then atl.jira.siteUrl else atl.siteUrl;
    webhooksEnabled = atl.jira.webhooksEnabled;
    services.webhooks.env = creds;
  };
}
