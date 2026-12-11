# A tokenproxy contrib's tests/ have no package to run in: run them on its deployed permissions.
{ lib, runCommand, scooterBrokerLib }:

name: c:
let
  perms = import ./permissions.nix { inherit lib; };
  # As modules/contrib-permissions.nix renders a tokenproxy with capabilities.
  base = lib.optional (c.permissions.capabilities != { }) { rules = { }; unclassified = "deny"; };
  python = scooterBrokerLib.pythonModule.withPackages (ps: [ ps.pytest ps.pytest-asyncio scooterBrokerLib ]);
in
runCommand "scooter-contrib-${name}-tests" {
  nativeBuildInputs = [ python ];
  SCOOTER_PERMISSION_PROFILES = builtins.toFile "${name}-permissions.json"
    (builtins.toJSON { default = perms.render name c.permissions base; });
} ''
  cp -r ${c.src}/tests tests
  chmod -R u+w tests
  HOME=$TMPDIR python -m pytest -q -p no:cacheprovider -o asyncio_mode=auto tests
  touch $out
''
