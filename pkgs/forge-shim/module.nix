{ config, lib, buildPkgs, ... }:
{
  # The workspace's local forge proxy shim.
  scooter.packages.scooter-forge-shim = lib.mkDefault (buildPkgs.callPackage ./. { });
}
