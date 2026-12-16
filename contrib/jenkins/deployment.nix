# jenkins's deployment half: mount the session Secret into the broker and tell
# the workspace where Jenkins is.
{ config, lib, ... }:

let
  ccfg = config.contribs.jenkins;
  on = config.scooter.broker.enable && ccfg.enable && ccfg.url != "";
in
{
  config = lib.mkIf on {
    scooter.broker.extraVolumes = [
      {
        name = "jenkins-session";
        secret = {
          secretName = ccfg.sessionSecret;
          items = [ { key = "cookie"; path = "cookie"; } ];
          optional = true;
        };
      }
    ];
    scooter.broker.extraVolumeMounts = [
      { name = "jenkins-session"; mountPath = "/var/run/scooter/jenkins"; readOnly = true; }
    ];
    scooter.workspace.pod.extraEnv = [
      { name = "JENKINS_URL"; value = lib.removeSuffix "/" ccfg.url; }
    ];
  };
}
