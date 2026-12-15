# otterwiki's sandbox half: wiki-sync, which publishes the workspace's wiki/ folder
# to the wiki as the conversation's owner, add-and-overwrite only.
{ config, lib, pkgs, ... }:

let
  cfg = config.services.scooterWikiSync;
  src = builtins.path { path = ./sync; name = "scooter-wiki-sync"; };
in
{
  options.services.scooterWikiSync = {
    enable = lib.mkEnableOption "publishing workspace docs to the wiki" // { default = true; };
    folder = lib.mkOption {
      type = lib.types.str;
      default = "wiki";
      description = ''
        Workspace folder that mirrors the wiki: `<folder>/Designs/2026-12/x.md` publishes to
        the page `Designs/2026-12/x`. Add-and-overwrite only; nothing comes back or is deleted.
      '';
    };
    quietSeconds = lib.mkOption {
      type = lib.types.ints.positive;
      default = 30;
      description = "How long a file must go unchanged before it is published, so a burst of edits is one commit.";
    };
  };

  config = lib.mkIf cfg.enable {
    systemd.services.scooter-wiki-sync = {
      description = "Publish workspace docs to the wiki";
      wantedBy = [ "multi-user.target" ];
      after = [ "network.target" ];
      environment = {
        WIKI_SYNC_FOLDER = cfg.folder;
        WIKI_SYNC_QUIET_SECONDS = toString cfg.quietSeconds;
      };
      # Units inherit no pod env, so read these from PID 1.
      script = ''
        for var in BROKER_URL BROKER_TOKEN_PATH CONVERSATION_ID CONVERSATION_URL SCOOTER_SELF_URL SCOOTER_SELF_TOKEN_PATH; do
          if [ -z "''${!var:-}" ]; then
            value=$(tr '\0' '\n' < /proc/1/environ | sed -n "s/^$var=//p" | head -1 || true)
            export "$var=$value"
          fi
        done
        exec ${pkgs.python3}/bin/python3 -I ${src}/wiki_sync.py
      '';
      path = [ pkgs.coreutils pkgs.gnused ];
      serviceConfig = {
        Restart = "always";
        RestartSec = 10;
        # Room for the final flush on stop.
        TimeoutStopSec = 60;
      };
    };
  };
}
