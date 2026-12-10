# What spinnaker is; its deployment half is ./deployment.nix. Spinnaker's Gate API
# on a session cookie re-read per request from a mounted Secret (something outside
# the cluster keeps it signed in), read-only unless allowWrites.
{ lib, ... }:
let
  inherit (lib) mkOption types;
in
{
  contribs.spinnaker = { config, ... }: {
    options = {
      gateUrl = mkOption {
        type = types.str;
        default = "";
        example = "https://spinnaker-gate.example.com";
        description = "Gate, Spinnaker's API (not Deck, the UI). Empty leaves the provider off.";
      };
      sessionSecret = mkOption {
        type = types.str;
        default = "spinnaker-session";
        description = ''
          Secret in the broker namespace whose key `cookie` is the whole Cookie header Gate
          accepts, e.g. `SESSION=…`. Gate usually sits behind SSO, so there is no API token:
          something outside the cluster (the deployment's own sign-in helper) signs in and
          rewrites this Secret before the session expires. The broker mounts it and re-reads
          it on every request, so a refresh applies within the kubelet's Secret sync (about a
          minute) and with no restart. A missing or lapsed cookie makes Gate answer with a
          302 to its login page, which the skill tells the agent to report.
        '';
      };
      allowWrites = mkOption {
        type = types.bool;
        default = false;
        description = ''
          Let methods other than GET, HEAD and OPTIONS through (triggering, cancelling or
          editing pipelines). Off: they get 403 with `X-Scooter-Policy`, as do the GETs that
          act: `/auth/logout`, `evaluateExpression` and `/proxies/`. Logout stays refused
          when on, since it would end the session every conversation shares.
        '';
      };
    };

    config = {
      src = ./.;
      services.broker = {
        enable = true;
        env = {
          SPINNAKER_GATE_URL = config.gateUrl;
          SPINNAKER_ALLOW_WRITES = lib.boolToString config.allowWrites;
          SPINNAKER_SESSION_FILE = "/var/run/scooter/spinnaker/cookie";
        };
      };
      skills."scooter-spinnaker.md" = ./skills/scooter-spinnaker.md;
      # Opt in with `contribs.spinnaker.permissions.profile`; allowWrites still applies.
      permissions = import ./permissions.nix { inherit lib; };
    };
  };
}
