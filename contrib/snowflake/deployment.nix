# snowflake's deployment half: mount the session-token Secret into the broker.
{ config, lib, ... }:

let
  ccfg = config.contribs.snowflake;
  on = config.scooter.broker.enable && ccfg.enable && ccfg.account != "";
in
{
  config = lib.mkIf on {
    scooter.broker.extraVolumes = [
      { name = "snowflake-tokens"; secret = { secretName = ccfg.tokensSecret; optional = true; }; }
    ];
    scooter.broker.extraVolumeMounts = [
      { name = "snowflake-tokens"; mountPath = "/var/run/scooter/snowflake"; readOnly = true; }
    ];
  };
}
