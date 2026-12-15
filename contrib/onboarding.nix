# The onboarding tour's steps: every enabled contrib's `onboarding.steps`, in order.
# Lib-only, so examples/check.nix can drive it with fixtures.
{ lib }:

let
  resolveAnchors = import ./ui-anchors.nix { inherit lib; };

  stepsOf = anchors: name: c: lib.mapAttrsToList
    (id: s:
      let where = "contribs.${name}.onboarding.steps.\"${id}\""; in
      assert lib.assertMsg (builtins.match "[a-z][a-z0-9-]{0,39}" id != null)
        "${where}: the id must match ^[a-z][a-z0-9-]{0,39}$";
      assert lib.assertMsg (s.settingsTab == null || (!(lib.elem s.settingsTab [ "users" "roles" ]) && anchors ? "settings.${s.settingsTab}"))
        "${where}: settingsTab \"${toString s.settingsTab}\" is not a settings tab of this deployment that chat may show";
      assert lib.assertMsg (s.anchor == null || anchors ? ${s.anchor})
        "${where}: anchor \"${toString s.anchor}\" is not a UI anchor of this deployment";
      {
        inherit id;
        contrib = name;
        inherit (s) title why order settingsTab anchor optional;
      })
    (lib.filterAttrs (_: s: s.enable) c.onboarding.steps);
in

# contribs: the enabled contribs, name -> config. Returns the steps sorted by order, then id.
contribs:
let
  steps = lib.concatLists (lib.mapAttrsToList (stepsOf (resolveAnchors contribs)) contribs);
  owners = lib.foldl' (acc: s: acc // { ${s.id} = (acc.${s.id} or [ ]) ++ [ s.contrib ]; }) { } steps;
  clashes = lib.filterAttrs (_: cs: lib.length cs > 1) owners;
in
if clashes != { } then
  throw ("contribs' onboarding.steps: ${lib.concatStringsSep "; " (lib.mapAttrsToList
    (id: cs: "\"${id}\" is declared by contribs ${lib.concatStringsSep " and " cs}") clashes)}")
else lib.sort (a: b: if a.order != b.order then a.order < b.order else a.id < b.id) steps
