# Option helpers shared by the contribs' declarations.
{ lib }:

let
  inherit (lib) mkOption types;
in
rec {
  # A key in a Kubernetes Secret in the service's namespace.
  secretRef = { key, holds }: types.submodule {
    options = {
      name = mkOption { type = types.str; description = "Secret name (in the service's namespace)."; };
      key = mkOption { type = types.str; default = key; description = "Secret key holding ${holds}."; };
    };
  };

  # A Secret option; `nullable` makes it optional, defaulting to null.
  mkSecretOption = { key, holds, description, nullable ? false, example ? null }: mkOption ({
    type = (if nullable then types.nullOr else lib.id) (secretRef { inherit key holds; });
    inherit description;
  } // lib.optionalAttrs nullable { default = null; }
    // lib.optionalAttrs (example != null) { inherit example; });

  # Effects at one priority: mixin denies use 100, guards 1000.
  pinned = priority: lib.mapAttrs (_: effect: { inherit effect priority; });

  # A shipped permissions layer whose every effect a deployment may override.
  permissionLayer = { rules, unclassified }: {
    rules = lib.mapAttrs (_: lib.mkDefault) rules;
    unclassified = lib.mkDefault unclassified;
  };
}
