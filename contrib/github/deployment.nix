# github's deployment half: env that points `gh` in every workspace pod at the forge
# proxy, and the OAuth callback URL user auth hands GitHub.
{ config, lib, ... }:

let
  ccfg = config.contribs.github;
  host = config.scooter.ingress.host;
  hosts = lib.unique ([ ccfg.host ] ++ lib.mapAttrsToList (_: p: p.host) ccfg.profiles);
in
{
  config = lib.mkIf (config.scooter.broker.enable && ccfg.enable) {
    # Placeholder tokens; the forge proxy swaps in each host's real one. gh reads
    # GH_TOKEN for github.com and GH_ENTERPRISE_TOKEN for every other host.
    scooter.workspace.pod.extraEnv =
      lib.optional (lib.elem "github.com" hosts) { name = "GH_TOKEN"; value = "scooter-forge-proxy"; }
      ++ lib.optional (lib.any (h: h != "github.com") hosts) { name = "GH_ENTERPRISE_TOKEN"; value = "scooter-forge-proxy"; }
      ++ lib.optional (ccfg.host != "github.com") { name = "GH_HOST"; value = ccfg.host; }
      # The gh wrapper (./workspace.nix) picks GH_HOST from a clone's remote among these.
      ++ [
        { name = "SCOOTER_GH_DEFAULT_HOST"; value = ccfg.host; }
        { name = "SCOOTER_GH_HOSTS"; value = lib.concatStringsSep " " hosts; }
      ];

    # The relay maps /contrib-api/github/<x> to the broker's /github/user/<x>.
    scooter.broker.extraEnv = lib.mkIf ((ccfg.userAuth.enable || lib.any (p: p.userAuth.enable) (lib.attrValues ccfg.profiles)) && host != "") [
      { name = "GITHUB_OAUTH_REDIRECT_URL"; value = "https://${host}/contrib-api/github/callback"; }
    ];
  };
}
