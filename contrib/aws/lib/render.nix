# contribs.aws.accounts as accounts.json, permissions folded per account.
{ lib }:

let
  perms = import ../../permissions.nix { inherit lib; };
  # Keys the approval rules used; their replacement is contribs.aws.permissions.
  retired = [
    "ruleSets" "skipDefaultRuleSets" "rules" "approval_rules"
    "auto_approve_read_only" "auto_allowed_policy" "auto_allowed_managed_policies"
  ];
in
# `roles`: names an approver may use; null skips the check.
{ defaultApprovers ? [ ], roles ? null }: ccfg:
let
  setRetired = builtins.filter (o: ccfg.${o} != null) [ "ruleSets" "defaultRuleSets" "dag" "defaultApprovers" ];
  maxTtl = ccfg.roleTtlHours * 3600;
  isUndeclared = e: roles != null && lib.hasPrefix "role:" e && !(builtins.elem (lib.removePrefix "role:" e) roles);
  # Checked even when every account names its own approvers.
  badDefault = builtins.filter isUndeclared ccfg.permissions.approvers;
  ttls = doc: lib.filter (t: t.ttl != null) (lib.mapAttrsToList (id: r: { inherit id; ttl = if builtins.isAttrs r then r.ttl or null else null; })
    (doc.rules // { unclassified = doc.unclassified; }));

  render = alias: a:
    let
      where = "contribs.aws.accounts.${alias}";
      stale = builtins.filter (k: a ? ${k}) retired;
      approvers = lib.findFirst (l: l != [ ]) [ ] [ a.approvers ccfg.permissions.approvers defaultApprovers ];
      undeclared = builtins.filter isUndeclared approvers;
      own = if a.profile == null then ccfg.permissions else ccfg.permissions // { inherit (a) profile; };
      doc = perms.renderWith { inherit defaultApprovers roles; account = alias; inherit (a) approvers; } "aws" own [ ];
      long = builtins.filter (t: t.ttl > maxTtl) (ttls doc);
    in
    if stale != [ ] then throw "${where}: ${lib.concatStringsSep ", " stale} are gone; write contribs.aws.permissions rules instead (a forAccounts layer for this account's own)"
    else if undeclared != [ ] then throw "${where}: approver `${builtins.head undeclared}` is not a role in scooter.roles"
    else if doc == null then throw "${where}: no contribs.aws.permissions layer applies to it, so nothing could be granted"
    else if long != [ ] then throw "contribs.aws.permissions: `${(builtins.head long).id}` on ${alias} lasts longer than roleTtlHours (${toString ccfg.roleTtlHours}h)"
    else builtins.removeAttrs a [ "profile" ] // { inherit approvers; permissions = doc; };
in
if setRetired != [ ] then
  throw ''
    contribs.aws: ${lib.concatStringsSep ", " setRetired} are gone. AWS approvals are now
    contribs.aws.permissions: capabilities, profiles and allow/ask/deny rules, with forAccounts
    layers for per-account rules; defaultApprovers is permissions.approvers.''
else if badDefault != [ ] then throw "contribs.aws.permissions.approvers: `${builtins.head badDefault}` is not a role in scooter.roles"
else lib.mapAttrs render ccfg.accounts
