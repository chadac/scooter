# The contrib schema, lib-only because it is imported by the package build, the
# workspace image and the kubenix platform, and only the first has a `pkgs`.
{ lib, options, ... }:

let
  # A contrib.nix may set only its own contrib and its dependsOn.
  checkDeps = contribs:
    let
      known = builtins.attrNames contribs;
      owner = file: builtins.match ".*/contrib/([^/]+)/contrib\\.nix" (toString file);
      # False once a deployment mkForces the contrib, dropping its dependsOn too.
      inEffect = self: lib.any (d: owner d.file == [ self ])
        options.contribs.valueMeta.attrs.${self}.configuration.options.src.definitionsWithLocations;
      undeclared = lib.concatMap (def:
        let o = owner def.file; self = lib.head o; in
        lib.optionals (o != null && contribs ? ${self} && inEffect self)
          (map (n: "contrib/${self}/contrib.nix sets contribs.${n} but its dependsOn omits \"${n}\"")
            (lib.filter (n: n != self && !(lib.elem n contribs.${self}.dependsOn))
              (builtins.attrNames def.value))))
        options.contribs.definitionsWithLocations;
      unknown = lib.concatMap (n:
        map (d: "contribs.${n}.dependsOn names \"${d}\", which is not a contrib")
          (lib.filter (d: !(lib.elem d known)) contribs.${n}.dependsOn))
        known;
      problems = undeclared ++ unknown;
    in
    if problems == [ ] then contribs
    else throw "contrib dependencies:\n  ${lib.concatStringsSep "\n  " problems}";
in
{
  options.contribs = lib.mkOption {
    default = { };
    description = ''
      Contribs by name — integration packages that plug into a service via entry
      points.

      ONE tree per integration, holding both halves of it: `contrib/<name>/contrib.nix`
      declares what the contrib IS (`src`, `services`, `ui`, `skills`) and whatever
      deployment options it needs, and an operator configures those under
      `contribs.<name>`. `enable` is the single gate — it says whether this build
      contains the integration at all — and `shipGate` in modules/platform.nix fails
      the render for a contrib configured but not shipped.

      The per-contrib options are declared by each contrib using the strict module
      form, which is why `shorthandOnlyDefinesConfig` stays false below.
    '';
    apply = checkDeps;
    type = lib.types.attrsOf (lib.types.submoduleWith {
      # A contrib may use the strict module form and declare its own options.
      modules = [ ./submodule.nix ];
    });
  };
}
