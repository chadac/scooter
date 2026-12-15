# `scooter.roles`: named user groups, referred to as `role:<name>`.

{ config, lib, ... }:

let
  inherit (lib) mkOption types;
  cfg = config.scooter;

  nameRe = "[a-z][a-z0-9-]*";
  roleRef = m: lib.removePrefix "role:" m;
  isRoleRef = lib.hasPrefix "role:";
  isUserRef = lib.hasPrefix "user:";
  isEmail = m: !(isRoleRef m) && !(isUserRef m) && lib.hasInfix "@" m;

  checkMember = role: m:
    if isRoleRef m then
      (if cfg.roles ? ${roleRef m} then m
       else throw "scooter.roles.${role}.members: `${m}` names an undeclared role")
    else if isUserRef m then
      (if lib.removePrefix "user:" m != "" then m
       else throw "scooter.roles.${role}.members: `user:` needs an id")
    else if isEmail m then m
    else throw "scooter.roles.${role}.members: `${m}` is not an email, `user:<id>` or `role:<name>`";

  # Depth-first walk over role includes; throws on a cycle.
  walk = path: role:
    if builtins.elem role path then
      throw "scooter.roles: `${role}` includes itself (${lib.concatStringsSep " -> " (path ++ [ role ])})"
    else
      lib.concatMap (m: if isRoleRef m then walk (path ++ [ role ]) (roleRef m) else [ ])
        (cfg.roles.${role}.members or [ ]);

  # Whether `role` has a member, directly or via included roles.
  filled = path: role:
    !(builtins.elem role path)
    && lib.any (m: !(isRoleRef m) || filled (path ++ [ role ]) (roleRef m)) (cfg.roles.${role}.members or [ ]);

  checkedRoles = lib.mapAttrs (name: r:
    if builtins.match nameRe name == null then
      throw "scooter.roles: `${name}` must match ${nameRe}"
    else builtins.deepSeq (walk [ ] name) {
      inherit (r) description;
      members = map (checkMember name) r.members;
    }) cfg.roles;
in
{
  options.scooter = {
    roles = mkOption {
      default = { };
      example = lib.literalExpression ''
        {
          admin.members = [ "chad@example.com" ];
          slack-admins = {
            description = "May approve Slack posts under another name.";
            members = [ "alice@example.com" "user:6f1c0e" "role:admin" ];
          };
        }
      '';
      description = ''
        Named groups of users. Other options name one as `role:<name>`, such as an
        approver list. `admin` always exists: its members see the Users and Roles settings, and an
        empty `admin` means nobody is admin.

        These members are locked. Admins add more people to a declared role in the
        Roles settings tab, but they can't remove anyone listed here or create a role.
      '';
      type = types.attrsOf (types.submodule {
        options = {
          description = mkOption {
            type = types.str;
            default = "";
            description = "What the role is for, shown in the Roles settings tab.";
          };
          members = mkOption {
            type = types.listOf types.str;
            default = [ ];
            description = ''
              Each entry is an email, `user:<id>` (the Scooter user id), or `role:<name>`
              to include another role's members. List emails where you can: approver
              checks match the claim `contribs.aws.approverClaim` names, email by default.
            '';
          };
        };
      });
    };

    unfillableRoles = mkOption {
      type = types.listOf types.str;
      readOnly = true;
      internal = true;
      description = ''
        Roles nobody can ever be in: no member here, and no admin to add one in the
        Roles settings tab. An approver list of only these could never be answered.
      '';
    };

    rolesJson = mkOption {
      type = types.str;
      readOnly = true;
      internal = true;
      description = "The validated roles as JSON, for the SCOOTER_ROLES env of agent-host and the broker.";
    };
  };

  config.scooter = {
    roles.admin.description = lib.mkDefault "Deployment administrators: they see Users and Roles and manage role members.";
    rolesJson = builtins.toJSON checkedRoles;
    unfillableRoles = if filled [ ] "admin" then [ ] else builtins.filter (r: !(filled [ ] r)) (builtins.attrNames cfg.roles);
    broker.extraEnv = lib.mkIf cfg.broker.enable [
      { name = "SCOOTER_ROLES"; value = cfg.rolesJson; }
    ];
  };
}
