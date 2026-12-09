# `contribs.<name>.permissions`: each contrib's folded rules as its own ConfigMap,
# all mounted at one directory the broker loads at startup.

{ config, lib, ... }:

let
  dir = "/etc/scooter/permissions";
  perms = import ../contrib/permissions.nix { inherit lib; };
  cfg = config.scooter;
  # A tokenproxy that declares capabilities denies whatever they don't cover.
  baseLayers = c: lib.optional (c.type == "tokenproxy" && c.permissions.capabilities != { }) { rules = { }; unclassified = "deny"; };
  docs = lib.filterAttrs (_: d: d != null) (lib.mapAttrs (name: c: perms.render name c.permissions (baseLayers c))
    (lib.filterAttrs (_: c: c.enable) config.contribs));
  checked = lib.mapAttrs (name: d:
    let c = config.contribs.${name}; in
    if c.type != "tokenproxy" then
      throw "contribs.${name}.permissions: only tokenproxy contribs enforce permissions so far"
    else if c.tokenproxy.readOnly || c.tokenproxy.methods != null then
      throw "contribs.${name}: set tokenproxy.readOnly/methods or permissions, not both"
    else d) docs;
  configMap = name: "scooter-permissions-${name}";
in
{
  options.scooter.permissions.documents = lib.mkOption {
    type = lib.types.attrsOf lib.types.anything;
    readOnly = true;
    internal = true;
    default = checked;
    description = "Each contrib's permissions as the broker reads them, keyed by contrib name.";
  };

  config = lib.mkIf (cfg.broker.enable && checked != { }) {
    kubernetes.resources.configMaps = lib.mapAttrs' (name: d: lib.nameValuePair (configMap name) {
      metadata = { name = configMap name; namespace = cfg.namespace; };
      data."${name}.json" = builtins.toJSON d;
    }) checked;
    scooter.broker = {
      extraEnv = [ { name = "PERMISSIONS_DIR"; value = dir; } ];
      extraVolumes = [ {
        name = "scooter-permissions";
        projected.sources = lib.mapAttrsToList (name: _: { configMap.name = configMap name; }) checked;
      } ];
      extraVolumeMounts = [ { name = "scooter-permissions"; mountPath = dir; readOnly = true; } ];
      # The files are read once at startup, so any change must roll the pod.
      podAnnotations."checksum/permissions" = builtins.hashString "sha256" (builtins.toJSON checked);
    };
  };
}
