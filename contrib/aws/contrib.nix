# What aws is; its deployment half is ./deployment.nix and its workspace half ./workspace.nix.
{ lib, ... }:

let
  inherit (lib) mkOption types;
in
{
  contribs.aws = { config, ... }: {
    imports = [ ./lib/registry.nix ];

    options = {
      region = mkOption { type = types.str; default = "us-east-1"; description = "AWS region."; };
      permissions = mkOption {
        type = types.submodule {
          options.catalog = mkOption {
            type = types.attrsOf (types.submodule {
              options = {
                description = mkOption { type = types.str; example = "Upload reports"; description = "What it lets the agent do; \" in <alias>.\" is appended."; };
                actions = mkOption { type = types.listOf types.str; example = [ "s3:PutObject" ]; description = "IAM action globs."; };
                resources = mkOption {
                  type = types.nullOr (types.listOf types.str);
                  default = null;
                  example = [ "arn:aws:s3:::acme-reports/*" ];
                  description = "Resource ARN globs; `null` is any.";
                };
                accounts = mkOption {
                  type = types.listOf types.str;
                  default = [ "*" ];
                  example = [ "prod-*" ];
                  description = "The account alias globs that get it.";
                };
              };
            });
            example = lib.literalExpression ''
              { "reports.upload" = { description = "Upload reports"; actions = [ "s3:PutObject" ];
                  resources = [ "arn:aws:s3:::acme-reports/*" ]; accounts = [ "prod-*" ]; };
                read.actions = [ "acme:Peek*" ]; }
            '';
            description = ''
              The capabilities each account gets, named `<alias>.<name>`, so rules can target
              them. Entries add to the shipped `read`, `write`, `secrets.read`, `kms.decrypt`
              and `guard.*`, and lists merge into theirs.
            '';
          };
        };
      };
      externalId = mkOption {
        type = types.str;
        default = "agent-permissions-broker";
        description = "STS ExternalId used when the broker assumes each account's base role.";
      };
      brokerPrincipalArn = mkOption {
        type = types.str;
        default = "";
        description = "The broker's IRSA role ARN — the principal the dynamic roles trust.";
      };
      serviceAccountRoleArn = mkOption {
        type = types.str;
        default = "";
        description = "IRSA role ARN annotated on the broker SA (eks.amazonaws.com/role-arn). Usually == brokerPrincipalArn.";
      };
      roleTtlHours = mkOption {
        type = types.int;
        default = 12;
        description = "The longest a grant lasts: no permissions `ttl` may exceed it, and it caps the Approvals tab's Extend.";
      };
      approverClaim = mkOption {
        type = types.enum [ "email" "id" "name" ];
        default = "email";
        description = ''
          Which identity claim authorizes an approver — must match how the FGA
          `approver` tuples are seeded (accounts.<a>.approvers, conventionally
          emails). The agent-host sends the answering user's {id, email, name}; the
          broker checks THIS claim. "email" (default) suits ALB-OIDC (where the id
          is an opaque sub); use "id" for header-auth that already carries emails.
        '';
      };
    };

    config = {
      src = ./.;

      # One capability set per account; lib/render.nix slices it per account.
      permissions = import ./permissions.nix { inherit lib; inherit (config) accounts; inherit (config.permissions) catalog; };

      # A role approver is its members' userset.
      fga.types.aws_account.approver = [ "user" "role#member" ];

      # Its own database (contrib_aws), so its Atlas history in ./sql is its own.
      # copyFrom moves the rows out of `broker` once. A deployment with
      # scooter.dbMigrate.retireCopiedTables then drops the broker table; copyFrom
      # goes once every deployment has.
      db = {
        enable = true;
        tables.permission_requests.copyFrom = "broker";
        tables.aws_request_approvals = { };
      };

      # The broker service half.
      services.broker = {
        enable = true;
        # boto3 for the IAM/STS calls.
        pythonDeps = ps: [ ps.boto3 ];
      };

      workspace.module = ./workspace.nix;
      skills."scooter-aws.md" = ./skills/scooter-aws.md;

      # A grant needs a human to say yes; only the UI half is here, with the defaults
      # being what aws wants, and the broker verbs are deployment config under
      # scooter.approvals in ./deployment.nix.
      approvals.grants = true;
      # Draws the grant's full policy instead of the plain Approve/Deny card.
      ui.interruptRenderers."aws.permissions".entry = "ui/PermissionsCard.tsx";
    };
  };
}
