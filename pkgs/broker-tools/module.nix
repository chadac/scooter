{ config, lib, buildPkgs, ... }:
{
  # The broker CLI the workspace's commands call.
  scooter.packages.scooter-broker-tools = lib.mkDefault (buildPkgs.callPackage ./. { }).agent-broker;
}
