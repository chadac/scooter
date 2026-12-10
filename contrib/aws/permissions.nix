# AWS's shipped catalog, its capabilities per account, and its profiles.
{ lib, accounts, catalog }:

let
  clib = import ../lib.nix { inherit lib; };
  perms = import ../permissions.nix { inherit lib; };
  layer = clib.permissionLayer;
  verbs = vs: map (v: "*:${v}*") vs;

  shipped = {
    "read" = {
      description = "Describe, list and read resources";
      actions = verbs [
        "Get" "List" "Describe" "Head" "BatchGet" "Lookup" "Search" "Query" "Scan" "Select"
        "Check" "Detect" "Discover" "Fetch" "Preview" "Read" "Test" "Validate" "Verify"
      ];
    };
    "secrets.read" = {
      description = "Read secret values and parameters";
      actions = [
        "secretsmanager:GetSecretValue" "secretsmanager:BatchGetSecretValue"
        "ssm:GetParameter" "ssm:GetParameters" "ssm:GetParametersByPath"
      ];
    };
    "kms.decrypt" = {
      description = "Decrypt with KMS keys";
      actions = [ "kms:Decrypt" ];
    };
    "write" = {
      description = "Create, change, start, stop or delete resources";
      actions = verbs [
        "Create" "Put" "Update" "Delete" "Modify" "Start" "Stop" "Terminate" "Run" "Reboot"
        "Attach" "Detach" "Associate" "Disassociate" "Tag" "Untag" "Enable" "Disable" "Restore"
        "Send" "Publish" "Invoke" "Upload" "Copy" "Import" "Export" "Register" "Deregister"
        "Set" "Add" "Remove" "Replace" "Reset" "Execute" "Cancel" "Authorize" "Revoke"
      ];
    };
    "guard.iam-escalation" = {
      description = "Create identities or change what a role may do";
      actions = [
        "iam:CreateUser" "iam:CreateRole" "iam:AttachRolePolicy" "iam:DetachRolePolicy"
        "iam:PutRolePolicy" "iam:DeleteRolePolicy" "iam:CreateAccessKey"
        "iam:UpdateAssumeRolePolicy" "iam:PutRolePermissionsBoundary"
        "iam:DeleteRolePermissionsBoundary" "iam:PassRole"
      ];
    };
    "guard.audit-tampering" = {
      description = "Stop or delete audit logging and threat detection";
      actions = [
        "cloudtrail:DeleteTrail" "cloudtrail:StopLogging" "cloudtrail:UpdateTrail"
        "guardduty:Delete*" "guardduty:Disable*" "guardduty:DisassociateFromMasterAccount"
        "securityhub:Delete*" "securityhub:Disable*" "config:Delete*" "config:Stop*"
      ];
    };
    "guard.organization" = {
      description = "Leave the organization or close the account";
      actions = [ "organizations:LeaveOrganization" "account:CloseAccount" ];
    };
    "guard.key-destruction" = {
      description = "Disable or schedule the deletion of KMS keys";
      actions = [ "kms:ScheduleKeyDeletion" "kms:DisableKey" "kms:Delete*" ];
    };
  };

  forAccount = a: lib.mapAttrs' (cap: c: lib.nameValuePair "${a}.${cap}" {
    description = "${c.description} in ${a}.";
    match = [ { iam = { account = a; inherit (c) actions resources; }; } ];
  }) (lib.filterAttrs (_: c: lib.any (g: perms.globMatches g a) c.accounts) catalog);

  # Denies above any carve-out, by convention.
  guards = clib.pinned 1000 { "*.guard.*" = "deny"; };
  # Above a read carve-out, which covers secret reads too.
  secrets = {
    "*.secrets.read" = { effect = "ask"; ttl = "15m"; priority = 50; };
    "*.kms.decrypt" = { effect = "ask"; ttl = "15m"; priority = 50; };
  };
  # With no accounts, glob rules match nothing and fail the render.
  any = accounts != { };
in
{
  mode = "grant";

  catalog = shipped;

  capabilities = lib.concatMapAttrs (a: _: forAccount a) accounts;

  profiles = lib.optionalAttrs any {
    # Every grant needs a person; the default.
    guarded = layer {
      rules = guards // {
        "*" = { effect = "ask"; ttl = "1h"; };
      } // secrets;
      unclassified = "ask";
    };
    # Reads at once; writes and secrets need a person.
    standard = layer {
      rules = guards // {
        "*.read" = { effect = "allow"; ttl = "8h"; };
        "*.write" = { effect = "ask"; ttl = "1h"; };
      } // secrets;
      unclassified = "ask";
    };
    # A mixin: nothing but reads.
    read-only = layer {
      rules = clib.pinned 100 { "*.write" = "deny"; "*.secrets.read" = "deny"; "*.kms.decrypt" = "deny"; };
      unclassified = "deny";
    };
  };

  profile = lib.mkDefault (lib.optional any "guarded");
}
