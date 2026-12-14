# `contribs.<name>.permissions`: each contrib's folded rules as its own ConfigMap,
# all mounted at one directory the broker loads at startup.

{ config, lib, ... }:

let
  dir = "/etc/scooter/permissions";
  perms = import ../contrib/permissions.nix { inherit lib; };
  cfg = config.scooter;
  # A tokenproxy that declares capabilities denies whatever they don't cover.
  baseLayers = c: lib.optional (c.type == "tokenproxy" && c.permissions.capabilities != { }) { rules = { }; unclassified = "deny"; };
  render = perms.renderWith {
    inherit (cfg.permissions) defaultApprovers;
    roles = builtins.attrNames cfg.roles ++ [ "admin" ];
    unfillable = cfg.unfillableRoles;
  };
  # A grants contrib (AWS) enforces its own.
  docs = lib.filterAttrs (_: d: d != null) (lib.mapAttrs (name: c: render name c.permissions (baseLayers c))
    (lib.filterAttrs (_: c: c.enable && c.permissions.mode == "request") config.contribs));
  configMap = name: "scooter-permissions-${name}";
  # Tokenproxies limiting nothing: no capabilities, methods or unclassified.
  open = builtins.attrNames (lib.filterAttrs (name: c: c.enable && c.type == "tokenproxy" && c.tokenproxy.url != ""
    && c.permissions.capabilities == { } && !(docs ? ${name}) && !c.tokenproxy.readOnly && c.tokenproxy.methods == null)
    config.contribs);
  asks = lib.any (d: lib.any (r: builtins.isAttrs r && r.effect == "ask") (builtins.attrValues d.rules)) (builtins.attrValues docs);
in
{
  options.scooter.permissions = {
    defaultApprovers = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      example = [ "role:admin" ];
      description = ''
        Who may approve an `ask` rule when neither the rule nor its contrib names
        approvers. Empty leaves it to the conversation owner.
      '';
    };
    openTokenproxies = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      readOnly = true;
      internal = true;
      default = open;
      description = "Tokenproxy contribs that limit nothing the agent sends; the render warns about each.";
    };
    fgaTypes = lib.mkOption {
      type = lib.types.attrsOf lib.types.anything;
      readOnly = true;
      internal = true;
      default = lib.optionalAttrs asks { permission.approver = [ "user" "role#member" ]; };
      description = "The OpenFGA type `ask` approvers are written on, when any rule asks.";
    };
  };

  config = lib.mkIf (cfg.broker.enable && docs != { }) {
    # Where the agent-host relays an `ask` card's answer (scooter_broker_lib.permission_asks).
    scooter.approvals = lib.mkIf asks {
      permissions = {
        brokerPrefix = "/permissions/approvals";
        pendingPath = "/permissions/approvals/pending";
        inboxPath = "/permissions/approvals/inbox";
        grantsPrefix = "/permissions/grants";
      };
    };
    kubernetes.resources.configMaps = lib.mapAttrs' (name: d: lib.nameValuePair (configMap name) {
      metadata = { name = configMap name; namespace = cfg.namespace; };
      data."${name}.json" = builtins.toJSON d;
    }) docs;
    scooter.broker = {
      extraEnv = [
        { name = "PERMISSIONS"; value = builtins.toJSON (builtins.attrNames docs); }
        { name = "PERMISSIONS_DIR"; value = dir; }
        # A change rolls the pod; a stale mount stops startup.
        { name = "PERMISSIONS_SHA256"; value = builtins.toJSON (lib.mapAttrs (_: d: builtins.hashString "sha256" (builtins.toJSON d)) docs); }
      ];
      extraVolumes = [ {
        name = "scooter-permissions";
        projected.sources = lib.mapAttrsToList (name: _: { configMap.name = configMap name; }) docs;
      } ];
      extraVolumeMounts = [ { name = "scooter-permissions"; mountPath = dir; readOnly = true; } ];
    };
  };
}
