# JupyterLab, the chat in its sidebar, and jupyter-mcp-server.
{
  contribs.jupyter = {
    src = ./.;
    workspace.module = ./workspace.nix;
    skills."scooter-jupyter.md" = ./skills/scooter-jupyter.md;
  };
}
