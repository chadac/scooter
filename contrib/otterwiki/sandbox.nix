# otterwiki's sandbox half: wiki-sync, which publishes the workspace's wiki/ folder to the
# wiki as the conversation's owner, and the `wiki-sync` command that pulls wiki edits down.
{ config, lib, pkgs, ... }:

let
  cfg = config.services.scooterWikiSync;
  src = builtins.path { path = ./sync; name = "scooter-wiki-sync"; };
  # Units and agent shells may lack the pod env, so fill it from PID 1.
  wikiSync = pkgs.writeShellApplication {
    name = "wiki-sync";
    runtimeInputs = [ pkgs.coreutils pkgs.gnused pkgs.git ];
    runtimeEnv = {
      WIKI_SYNC_FOLDER = cfg.folder;
      WIKI_SYNC_QUIET_SECONDS = toString cfg.quietSeconds;
    };
    text = ''
      for var in BROKER_URL BROKER_TOKEN_PATH CONVERSATION_ID CONVERSATION_URL SCOOTER_SELF_URL SCOOTER_SELF_TOKEN_PATH; do
        if [ -z "''${!var:-}" ]; then
          value=$(tr '\0' '\n' < /proc/1/environ | sed -n "s/^$var=//p" | head -1 || true)
          export "$var=$value"
        fi
      done
      exec ${pkgs.python3}/bin/python3 -I ${src}/wiki_sync.py "$@"
    '';
  };
in
{
  options.services.scooterWikiSync = {
    enable = lib.mkEnableOption "publishing workspace docs to the wiki" // { default = true; };
    folder = lib.mkOption {
      type = lib.types.str;
      default = "wiki";
      description = ''
        Workspace folder that mirrors the wiki: `<folder>/Designs/2026-12/x.md` publishes to
        the page `Designs/2026-12/x`. Nothing is deleted, and wiki edits come down only with
        `wiki-sync pull`.
      '';
    };
    quietSeconds = lib.mkOption {
      type = lib.types.ints.positive;
      default = 30;
      description = "How long a file must go unchanged before it is published, so a burst of edits is one commit.";
    };
  };

  config = lib.mkIf cfg.enable {
    environment.systemPackages = [ wikiSync ];
    systemd.services.scooter-wiki-sync = {
      description = "Publish workspace docs to the wiki";
      wantedBy = [ "multi-user.target" ];
      after = [ "network.target" ];
      script = "exec ${wikiSync}/bin/wiki-sync serve";
      serviceConfig = {
        Restart = "always";
        RestartSec = 10;
        # Room for the final flush on stop.
        TimeoutStopSec = 60;
      };
    };
  };
}
