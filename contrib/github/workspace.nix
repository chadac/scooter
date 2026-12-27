# github's workspace half: `gh`, a nix-stubs shim (./stubs.nix) that
# materialises on first use. It authenticates through the broker's forge proxy
# (GH_TOKEN is a placeholder the proxy replaces), so it holds no credential. A
# wrapper (./gh-wrapper.sh) sends it to the host of the clone's remote.
{ lib, pkgs, ... }:
let
  wrapper = pkgs.writeShellScriptBin "gh"
    (lib.replaceStrings [ "@gh@" ] [ "${pkgs.gh}/bin/gh" ] (builtins.readFile ./gh-wrapper.sh));
in
{
  environment.systemPackages = [ (lib.hiPrio wrapper) pkgs.gh ];
}
