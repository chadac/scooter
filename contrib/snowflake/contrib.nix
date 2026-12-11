# One provider (snowflake) running SQL as the user; ./deployment.nix mounts the session token.
{ lib, ... }:
let
  inherit (lib) mkOption types;
in
{
  contribs.snowflake = { config, ... }: {
    options = {
      account = mkOption {
        type = types.str;
        default = "";
        example = "https://example.snowflakecomputing.com";
        description = "The account URL queries are sent to. Empty disables the provider.";
      };
      tokensSecret = mkOption {
        type = types.str;
        default = "snowflake-tokens";
        description = ''
          Secret in the broker namespace whose key `token` is a Snowflake session
          token (the `token` of a logged-in connector session). Re-read on every
          request, so refreshing it needs no restart. A missing key sends no token.
          With scooter-local's `contribs.snowflake.local.refresh`, a missing or
          refused token asks the host for key `token` of this Secret (signing in
          through the browser if it must), and the query is retried once.
        '';
      };
      role = mkOption {
        type = types.str;
        default = "";
        description = ''
          Role every query runs under unless it names another, which the `role`
          capability of `permissions` decides (by default, a person approves it).
          Empty keeps the session's default. This role, not the statement
          check, is what really limits what agents can do: make it read-only.
        '';
      };
      warehouse = mkOption {
        type = types.str;
        default = "";
        description = "Warehouse used when a query names none. Empty keeps the session's default.";
      };
      timeout = mkOption {
        type = types.ints.positive;
        default = 300;
        description = "Seconds /query waits before returning a still-running query's id to poll.";
      };
      maxRows = mkOption {
        type = types.ints.positive;
        default = 10000;
        description = "Most rows one response returns, whatever the request asks for.";
      };
    };

    config = {
      src = ./.;
      services.broker = {
        enable = true;
        pythonDeps = ps: [ ps.httpx ];
        env = {
          SNOWFLAKE_ACCOUNT_URL = config.account;
          SNOWFLAKE_TOKENS_DIR = "/var/run/scooter/snowflake";
          SNOWFLAKE_TOKENS_SECRET = config.tokensSecret;
          SNOWFLAKE_ROLE = config.role;
          SNOWFLAKE_WAREHOUSE = config.warehouse;
          SNOWFLAKE_TIMEOUT = toString config.timeout;
          SNOWFLAKE_MAX_ROWS = toString config.maxRows;
        };
      };
      skills."scooter-snowflake.md" = ./skills/scooter-snowflake.md;
      # Each statement is checked by its leading keyword. `read-only` allows reads, asks
      # for another role and denies the rest; `profile = [ "standard" ]` has a person approve writes.
      # The check guards against mistakes, not a hostile query: give `role` only read access.
      permissions = import ./permissions.nix { inherit lib; } // { profile = lib.mkDefault [ "read-only" ]; };
    };
  };
}
