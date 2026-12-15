# otterwiki's sandbox half: wiki-sync, which publishes the workspace's design docs
# to the wiki as the conversation's owner and brings wiki edits back.
{ config, lib, pkgs, ... }:

let
  cfg = config.services.scooterWikiSync;
  src = builtins.path { path = ./sync; name = "scooter-wiki-sync"; };
in
{
  options.services.scooterWikiSync = {
    enable = lib.mkEnableOption "publishing workspace docs to the wiki" // { default = true; };
    folders = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { designs = "Designs"; research = "Research"; };
      description = ''
        Workspace folder -> wiki page prefix. `designs/x.md` publishes to `Designs/x`, and a
        folder's `report.md` to the folder's own page (`research/t/report.md` to `Research/t`).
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
        WIKI_SYNC_FOLDERS = builtins.toJSON cfg.folders;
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
