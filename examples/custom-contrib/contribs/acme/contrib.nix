# What the acme contrib is. Its deployment half is ./deployment.nix. A made-up
# issue tracker at `url`, read-only through the forge proxy and at agent-broker acme/…,
# on a token re-read per request from a mounted Secret.
{ lib, ... }:

let
  inherit (lib) mkOption types;
in
{
  contribs.acme = { config, ... }: {
    options = {
      url = mkOption {
        type = types.str;
        default = "https://api.acme.example";
        description = "The Acme API.";
      };
      tokenSecret = mkOption {
        type = types.str;
        default = "acme-token";
        description = "Secret holding key `token`, mounted into the broker and re-read per request.";
      };
    };

    config = {
      src = ./.;
      services.broker = {
        enable = true;
        env.ACME_URL = config.url;
      };
      skills."acme.md" = ./skills/acme.md;
    };
  };
}
