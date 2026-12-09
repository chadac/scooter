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
  configMap = name: "scooter-permissions-${name}";
in
{
  config = lib.mkIf (cfg.broker.enable && docs != { }) {
    kubernetes.resources.configMaps = lib.mapAttrs' (name: d: lib.nameValuePair (configMap name) {
      metadata = { name = configMap name; namespace = cfg.namespace; };
      data."${name}.json" = builtins.toJSON d;
    }) docs;
    scooter.broker = {
      extraEnv = [
        { name = "PERMISSIONS"; value = builtins.toJSON (builtins.attrNames docs); }
        { name = "PERMISSIONS_DIR"; value = dir; }
      ];
      extraVolumes = [ {
        name = "scooter-permissions";
        projected.sources = lib.mapAttrsToList (name: _: { configMap.name = configMap name; }) docs;
      } ];
      extraVolumeMounts = [ { name = "scooter-permissions"; mountPath = dir; readOnly = true; } ];
      # The files are read once at startup, so any change must roll the pod.
      podAnnotations."checksum/permissions" = builtins.hashString "sha256" (builtins.toJSON docs);
    };
  };
}
