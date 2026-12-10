# The shipped profile stacks as accounts.json renders them for account `dev`.
# profiles.json caches it for the Python tests; check.nix flags drift.
{ lib }:

let
  render = profile:
    let c = (lib.evalModules {
      specialArgs = { inherit lib; };
      modules = [ ../../spec.nix ../contrib.nix {
        contribs.aws = {
          accounts.dev = { account_id = "1"; broker_role_arn = "arn:aws:iam::1:role/b"; enabled = true; };
          permissions.profile = lib.mkForce profile;
        };
      } ];
    }).config.contribs.aws;
    in (import ../lib/render.nix { inherit lib; } { } c).dev.permissions;
in
{
  guarded = render [ "guarded" ];
  standard = render [ "standard" ];
  "standard+read-only" = render [ "standard" "read-only" ];
}
