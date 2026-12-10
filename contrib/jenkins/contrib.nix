# What jenkins is; its deployment half is ./deployment.nix. A Jenkins controller's
# API on a session cookie re-read per request from a mounted Secret (something outside
# the cluster keeps it signed in), read-only unless allowWrites.
{ lib, ... }:
let
  inherit (lib) mkOption types;
in
{
  contribs.jenkins = { config, ... }: {
    options = {
      url = mkOption {
        type = types.str;
        default = "";
        example = "https://jenkins.example.com";
        description = "The Jenkins controller, with its context path if it has one. Empty leaves the provider off.";
      };
      sessionSecret = mkOption {
        type = types.str;
        default = "jenkins-session";
        description = ''
          Secret in the broker namespace whose key `cookie` is the whole Cookie header
          Jenkins accepts, e.g. `JSESSIONID.1a2b3c4d=…`. A Jenkins behind SSO (SAML, OIDC)
          has no usable API token: something outside the cluster (the deployment's own
          sign-in helper) signs in and rewrites this Secret before the session expires. The
          broker mounts it and re-reads it on every request, so a refresh applies within the
          kubelet's Secret sync (about a minute) and with no restart. A missing or lapsed
          cookie makes Jenkins answer with its login page, which the skill tells the agent
          to report.
        '';
      };
      allowWrites = mkOption {
        type = types.bool;
        default = false;
        description = ''
          Drop the read allowlist: building, stopping, replaying and configuring jobs, the
          script consoles and secret-bearing reads (job configs, workspaces) all go through.
          Off: only GET, HEAD and OPTIONS on job, view and build pages, `api/json|xml`,
          console logs, pipeline stages (`wfapi`), test reports, artifacts, the queue and
          `whoAmI` pass, and never with a `token` query; the rest get 403 with
          `X-Scooter-Policy`. `/logout` stays refused when on, since it would end the session
          every conversation shares.
        '';
      };
    };

    config = {
      src = ./.;
      services.broker = {
        enable = true;
        env = {
          JENKINS_URL = config.url;
          JENKINS_ALLOW_WRITES = lib.boolToString config.allowWrites;
          JENKINS_SESSION_FILE = "/var/run/scooter/jenkins/cookie";
        };
      };
      skills."scooter-jenkins.md" = ./skills/scooter-jenkins.md;
      # Opt in with `contribs.jenkins.permissions.profile`; allowWrites still applies.
      permissions = import ./permissions.nix { inherit lib; };
    };
  };
}
