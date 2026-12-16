# atlassian's deployment half: the products and cloud id or site URLs the workspace
# calls, and under auth = "token" each product's token mounted into the broker.
{ config, lib, ... }:

let
  ccfg = config.contribs.atlassian;
  token = ccfg.auth == "token";
  on = p: ccfg.${p}.enable && (!token || (ccfg.${p}.siteUrl != "" && ccfg.${p}.tokenSecret != null));
  products = lib.filter on [ "jira" "confluence" ];
  live = config.scooter.broker.enable && ccfg.enable;
  volume = p: "atlassian-${p}-token";
in
{
  config = lib.mkIf live {
    # No token: the forge proxy injects its own.
    scooter.workspace.pod.extraEnv =
      [ { name = "ATLASSIAN_PRODUCTS"; value = lib.concatStringsSep " " products; } ]
      ++ lib.optional (!token && ccfg.cloudId != "") { name = "ATLASSIAN_CLOUD_ID"; value = ccfg.cloudId; }
      ++ lib.optionals token (
        [ { name = "ATLASSIAN_AUTH"; value = "token"; } ]
        ++ lib.optional (on "jira") { name = "JIRA_SITE_URL"; value = ccfg.jira.siteUrl; }
        ++ lib.optional (on "confluence") { name = "CONFLUENCE_SITE_URL"; value = ccfg.confluence.siteUrl; }
      );

    scooter.broker.extraVolumes = lib.optionals token (map (p: {
      name = volume p;
      secret = {
        secretName = ccfg.${p}.tokenSecret.name;
        items = [ { inherit (ccfg.${p}.tokenSecret) key; path = "token"; } ];
        optional = true;
      };
    }) products);
    scooter.broker.extraVolumeMounts = lib.optionals token (map (p: {
      name = volume p;
      mountPath = "/var/run/scooter/atlassian/${p}";
      readOnly = true;
    }) products);
  };
}
