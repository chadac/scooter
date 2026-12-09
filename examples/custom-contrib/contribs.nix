# acme in the platform eval, and in the image builds beside the published set
# (setting deploymentModules replaces the default).
scooter:
{
  imports = [ ./contribs/acme/contrib.nix ./contribs/acme/deployment.nix ];
  scooter.config.deploymentModules = [
    "${scooter}/.github/deployment/config.nix"
    ./contribs/acme/contrib.nix
    { contribs.acme.enable = true; }
  ];
}
