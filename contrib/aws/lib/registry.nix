# The account registry, `contribs.aws.accounts`; render.nix turns it into accounts.json.
{ lib, ... }:

let
  inherit (lib) mkOption types literalExpression;

  accountType = types.submodule {
    freeformType = types.attrsOf types.anything;
    options.profile = mkOption {
      type = types.nullOr (types.coercedTo types.str lib.toList (types.listOf types.str));
      default = null;
      example = [ "standard" ];
      description = ''
        The `permissions.profiles` in force on this account, in place of `permissions.profile`.
        `null` uses `permissions.profile`. Top-level `permissions.rules` still apply on top.
      '';
    };
    options.approvers = mkOption {
      type = types.listOf types.str;
      default = [ ];
      description = ''
        Who may approve this account's `ask` capabilities that name no approvers of their
        own: emails (per `approverClaim`), `user:<id>`, or `role:<name>` for everyone in a
        `scooter.roles` role. Empty falls back to `permissions.approvers`, then
        `scooter.permissions.defaultApprovers`, then the conversation owner.
      '';
    };
  };

  # Retired options; render.nix fails eval when one is set.
  retired = lib.genAttrs [ "ruleSets" "defaultRuleSets" "dag" "defaultApprovers" ] (_: mkOption {
    type = types.unspecified;
    default = null;
    visible = false;
    internal = true;
  });
in
{
  options = retired // {
    accounts = mkOption {
      type = types.attrsOf accountType;
      default = { };
      description = ''
        The account registry: alias -> { account_id, broker_role_arn, enabled,
        description?, allowed_policy?, allowed_managed_policies?, region?, approvers? },
        rendered into a ConfigMap mounted at /etc/agent-broker/accounts.json.

        `description` is a human-written summary of what the account is for. The agent
        reads it (via `scooter-aws accounts`) to pick the RIGHT account to request access
        to, so set it on every account.

        `allowed_policy` is the ceiling: a request outside it is rejected. Within it,
        `contribs.aws.permissions` decides what is granted at once, what a person
        approves, what is refused, and for how long.
      '';
      example = literalExpression ''
        {
          dev-api = {
            account_id = "123456789012";
            broker_role_arn = "arn:aws:iam::123456789012:role/agent-token-broker-base";
            enabled = true;
            description = "Dev account for the API service (S3, logs, ECS).";
          };
        }
      '';
    };
  };
}
