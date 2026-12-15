# docker's declaration: a nested dockerd for containers and k3d.
{
  contribs.docker = {
    src = ./.;
    workspace.module = ./workspace.nix;
    skills."scooter-docker.md" = ./skills/scooter-docker.md;
  };
}
