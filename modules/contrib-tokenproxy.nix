# `contribs.<name>.type = "tokenproxy"`: tell the broker each API and mount its token
# at <dir>/<name>/token, so a provider needs only Nix (broker/providers/tokenproxy.py).

{ config, lib, ... }:

let
  dir = "/var/run/scooter/tokenproxy";
  proxies = lib.filterAttrs (_: c: c.enable && c.type == "tokenproxy") config.contribs;
  withToken = lib.filterAttrs (_: c: c.tokenproxy.credential.kind != "none") proxies;
  volume = name: "tokenproxy-${name}";
  # `readOnly` is shorthand for a methods list; a throw, since kubenix has no `assertions` option.
  methodsOf = name: t:
    if t.readOnly && t.methods != null then
      throw "contribs.${name}.tokenproxy: set readOnly or methods, not both"
    else if t.readOnly then [ "GET" "HEAD" "OPTIONS" ]
    else t.methods;
in
{
  config = lib.mkIf (config.scooter.broker.enable && proxies != { }) {
    scooter.broker.extraEnv = [
      { name = "TOKENPROXY_PROVIDERS"; value = builtins.toJSON (lib.mapAttrs (name: c: {
          inherit (c.tokenproxy) url apiPrefixes;
          methods = methodsOf name c.tokenproxy;
          # The broker then requires <PERMISSIONS_DIR>/<name>.json.
          permissions = config.scooter.permissions.documents ? ${name};
          credential = { inherit (c.tokenproxy.credential) kind headerName; };
        }) proxies); }
      { name = "TOKENPROXY_DIR"; value = dir; }
    ];
    scooter.broker.extraVolumes = lib.mapAttrsToList (name: c: {
      name = volume name;
      secret = {
        secretName = c.tokenproxy.credential.secret.name;
        items = [ { key = c.tokenproxy.credential.secret.key; path = "token"; } ];
        optional = true;
      };
    }) withToken;
    scooter.broker.extraVolumeMounts = lib.mapAttrsToList (name: _: {
      name = volume name;
      mountPath = "${dir}/${name}";
      readOnly = true;
    }) withToken;
  };
}
