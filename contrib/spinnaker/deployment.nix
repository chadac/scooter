# spinnaker's deployment half: mount the session Secret into the broker and tell
# the workspace where Gate is.
{ config, lib, ... }:

let
  ccfg = config.contribs.spinnaker;
  on = config.scooter.broker.enable && ccfg.enable && ccfg.gateUrl != "";
in
{
  config = lib.mkIf on {
    scooter.broker.extraVolumes = [
      {
        name = "spinnaker-session";
        secret = {
          secretName = ccfg.sessionSecret;
          items = [ { key = "cookie"; path = "cookie"; } ];
          optional = true;
        };
      }
    ];
    scooter.broker.extraVolumeMounts = [
      { name = "spinnaker-session"; mountPath = "/var/run/scooter/spinnaker"; readOnly = true; }
    ];
    scooter.workspace.pod.extraEnv = [
      { name = "SPINNAKER_GATE_URL"; value = lib.removeSuffix "/" ccfg.gateUrl; }
    ];
  };
}
