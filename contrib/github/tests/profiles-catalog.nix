# contribs.github.permissions with `work` and `partner` GHES profiles beside the root on
# github.com: each shipped stack, and the examples in docs/tutorial/contribs.md.
# Regenerate profiles-catalog.json (examples/check.nix fails while it is stale) with
#   nix eval --json --impure --expr 'import ./contrib/github/tests/profiles-catalog.nix {}' | jq -S . > contrib/github/tests/profiles-catalog.json
{ lib ? (builtins.getFlake (toString ../../..)).inputs.nixpkgs.lib }:

let
  perms = import ../../permissions.nix { inherit lib; };
  github = extra: import ../permissions.nix {
    inherit lib;
    host = "github.com";
    profiles = { work.host = "ghe.example.com"; partner.host = "ghe.partner.example"; };
    catalog = (github { }).catalog // extra;
  };
  render = cfg:
    let g = github (cfg.catalog or { }); in
    perms.render "github" (lib.evalModules {
      modules = [ { inherit (perms) options; } { inherit (g) capabilities profiles; } (removeAttrs cfg [ "catalog" ]) ];
    }).config [ ];
in
{
  standard = render { profile = [ "standard" ]; };
  "standard+read-only" = render { profile = [ "standard" "read-only" ]; };
  examples = lib.mapAttrs (_: render) (import ./permission-examples.nix);
}
