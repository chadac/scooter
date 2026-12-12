# `contribs.<name>.type = "tokenproxy"`: tell the broker each API and mount its token
# at <dir>/<name>/token, so a provider needs only Nix (broker/providers/tokenproxy.py).

{ config, lib, ... }:

let
  dir = "/var/run/scooter/tokenproxy";
  # An empty url leaves it off, so a preset contrib can ship enabled before it is pointed anywhere.
  proxies = lib.filterAttrs (_: c: c.enable && c.type == "tokenproxy" && c.tokenproxy.url != "") config.contribs;
  withToken = lib.filterAttrs (_: c: c.tokenproxy.credential.kind != "none") proxies;
  volume = name: "tokenproxy-${name}";
  # `readOnly` is shorthand for a methods list; a throw, since kubenix has no `assertions` option.
  methodsOf = name: t:
    if t.readOnly && t.methods != null then
      throw "contribs.${name}.tokenproxy: set readOnly or methods, not both"
    else if t.readOnly then [ "GET" "HEAD" "OPTIONS" ]
    else t.methods;

  # A warning: the token itself may already confine the API.
  warnOpen = v: lib.foldr (name: lib.warn ("contribs.${name}: a tokenproxy with no permissions.capabilities, "
    + "tokenproxy.readOnly or tokenproxy.methods lets the agent send anything its token allows; "
    + "set permissions.unclassified = \"allow\" to say that is meant, or \"deny\" to refuse it"))
    v config.scooter.permissions.openTokenproxies;
in
{
  config = lib.mkIf (config.scooter.broker.enable && proxies != { }) {
    scooter.broker.extraEnv = [
      { name = "TOKENPROXY_PROVIDERS"; value = warnOpen (builtins.toJSON (lib.mapAttrs (name: c: {
          inherit (c.tokenproxy) url apiPrefixes;
          methods = methodsOf name c.tokenproxy;
          credential = { inherit (c.tokenproxy.credential) kind headerName; }
            // lib.optionalAttrs (c.tokenproxy.credential.source != null) { inherit (c.tokenproxy.credential) source; };
        }) proxies)); }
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
