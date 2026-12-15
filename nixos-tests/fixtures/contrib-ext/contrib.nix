# A contrib declared outside contrib/, as a deployment would.
{
  contribs.ext-demo = {
    enable = true;
    src = ./.;
    workspace.module = ./workspace.nix;
    # A store copy, vendored like an external flake.lock.
    workspace.stubs.flakeLock = builtins.path { path = ../../../flake.lock; name = "flake.lock"; };
  };
}
