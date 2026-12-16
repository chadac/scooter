# code-server's declaration: a browser VS Code in the workspace whose chat continues
# this conversation. Workspace-only, so its whole surface is ./workspace.nix; the
# AHP server it bridges to is ./ahp and the code-server release is ./code-server-bin.
# `enable` stays opt-in like every other contrib; this repo's own builds turn it on
# in .github/deployment/config.nix.
{
  contribs.code-server = {
    src = ./.;
    workspace.module = ./workspace.nix;
  };
}
