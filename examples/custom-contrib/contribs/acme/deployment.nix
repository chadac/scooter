# acme's deployment half: mount the token Secret where the provider reads it.
{ config, lib, ... }:

let
  ccfg = config.contribs.acme;
in
{
  config = lib.mkIf (config.scooter.broker.enable && ccfg.enable) {
    scooter.broker.extraVolumes = [
      { name = "acme-token"; secret = { secretName = ccfg.tokenSecret; optional = true; }; }
    ];
    scooter.broker.extraVolumeMounts = [
      { name = "acme-token"; mountPath = "/var/run/scooter/acme"; readOnly = true; }
    ];
  };
}
