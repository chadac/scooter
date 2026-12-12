# contribs.aws.accounts as accounts.json, each with its permissions slice.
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
{ defaultApprovers ? [ ], roles ? null, unfillable ? [ ] }: ccfg:
let
  setRetired = builtins.filter (o: ccfg.${o} != null) [ "ruleSets" "defaultRuleSets" "dag" "defaultApprovers" ];
  maxTtl = ccfg.roleTtlHours * 3600;
  isUndeclared = e: roles != null && lib.hasPrefix "role:" e && !(builtins.elem (lib.removePrefix "role:" e) roles);
  # Checked even when every account names its own approvers.
  badDefault = builtins.filter isUndeclared ccfg.permissions.approvers;
  ttls = doc: lib.filter (t: t.ttl != null) (lib.mapAttrsToList (id: r: { inherit id; ttl = if builtins.isAttrs r then r.ttl or null else null; })
    (doc.rules // { unclassified = doc.unclassified; }));
  # The capabilities whose matchers can target `alias`, and their rules.
  slice = alias: doc:
    let
      targets = m: !(m.iam ? account) || perms.globMatches m.iam.account alias;
      caps = lib.filterAttrs (_: c: lib.any targets c.match) doc.capabilities;
    in
    doc // { capabilities = caps; rules = builtins.intersectAttrs caps doc.rules; };

  render = alias: a:
    let
      where = "contribs.aws.accounts.${alias}";
      stale = builtins.filter (k: a ? ${k}) retired;
      approvers = lib.findFirst (l: l != [ ]) [ ] [ a.approvers ccfg.permissions.approvers defaultApprovers ];
      undeclared = builtins.filter isUndeclared approvers;
      full = perms.renderWith { inherit defaultApprovers roles unfillable; inherit (a) approvers; } "aws" ccfg.permissions [ ];
      doc = slice alias full;
      long = builtins.filter (t: t.ttl > maxTtl) (ttls doc);
    in
    if lib.hasInfix "." alias then throw "${where}: an alias may not contain `.`, which separates it from the capability in rule names like \"${alias}.write\""
    else if a.profile != null then
      throw "${where}.profile is removed: write rules on its capabilities instead, e.g. contribs.aws.permissions.rules.\"${alias}.read\" = { effect = \"allow\"; ttl = \"8h\"; } or \"${alias}.write\" = \"deny\""
    else if stale != [ ] then throw "${where}: ${lib.concatStringsSep ", " stale} are gone; write contribs.aws.permissions rules on \"${alias}.<capability>\" instead"
    else if undeclared != [ ] then throw "${where}: approver `${builtins.head undeclared}` is not a role in scooter.roles"
    else if full == null then throw "${where}: no contribs.aws.permissions layer is in force, so nothing could be granted; keep \"guarded\" in profile"
    else if long != [ ] then throw "contribs.aws.permissions: `${(builtins.head long).id}` lasts longer than roleTtlHours (${toString ccfg.roleTtlHours}h)"
    else builtins.removeAttrs a [ "profile" ] // { inherit approvers; permissions = doc; };
in
if setRetired != [ ] then
  throw ''
    contribs.aws: ${lib.concatStringsSep ", " setRetired} are gone. AWS approvals are now
    contribs.aws.permissions: capabilities, profiles and allow/ask/deny rules, with each
    account's capabilities named "<alias>.<capability>"; defaultApprovers is permissions.approvers.''
else if badDefault != [ ] then throw "contribs.aws.permissions.approvers: `${builtins.head badDefault}` is not a role in scooter.roles"
else lib.mapAttrs render ccfg.accounts
