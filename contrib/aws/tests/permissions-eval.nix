# Eval tests for contribs.aws.permissions as accounts.json renders it.
{ pkgs, lib }:

let
  evalWith = { defaultApprovers ? [ ], roles ? [ "admin" "security" "platform" ] }: cfg:
    let c = (lib.evalModules {
      specialArgs = { inherit lib; };
      modules = [ ../../spec.nix ../contrib.nix { contribs.aws = cfg; } ];
    }).config.contribs.aws;
    in import ../lib/render.nix { inherit lib; } { inherit defaultApprovers roles; } c;
  eval = evalWith { };
  fails = cfg: !(builtins.tryEval (builtins.deepSeq (eval cfg) true)).success;
  acct = { account_id = "1"; broker_role_arn = "arn:aws:iam::1:role/b"; enabled = true; };

  r = evalWith { defaultApprovers = [ "admin@x" ]; } {
    accounts = {
      dev-api = acct;
      prod-api = acct // { approvers = [ "oncall@x" ]; };
    };
    permissions.profile = [
      "standard"
      { forAccounts = [ "prod-*" ]; rules."*" = { effect = "ask"; ttl = "1h"; }; }
      { forAccounts = [ "dev-*" ]; rules."secrets.read" = { effect = "ask"; ttl = "15m"; approvers = [ "role:security" ]; selfApprove = false; }; }
    ];
  };
  p = a: r.${a}.permissions;
  rule = a: id: (p a).rules.${id};

  shipped = eval { accounts.a = acct; };

  cases = {
    "the default profile asks for everything and denies the guards" =
      (shipped.a.permissions.rules.read).effect == "ask"
      && shipped.a.permissions.rules."guard.iam-escalation" == { effect = "deny"; priority = 1000; }
      && (shipped.a.permissions.unclassified).effect == "ask";
    "secrets get a shorter ttl" = (shipped.a.permissions.rules."secrets.read").ttl == 900;
    "standard grants reads for 8h" = rule "dev-api" "read" == { effect = "allow"; ttl = 28800; };
    "a forAccounts layer applies only where it matches" =
      (rule "prod-api" "read").effect == "ask" && (rule "dev-api" "read").effect == "allow";
    "rule approvers win, then the account's, then the deployment's" =
      (rule "dev-api" "secrets.read").approvers == [ "role:security" ]
      && (rule "prod-api" "write").approvers == [ "oncall@x" ]
      && (rule "dev-api" "write").approvers == [ "admin@x" ];
    "selfApprove = false is kept" = (rule "dev-api" "secrets.read").selfApprove == false;
    "account approvers resolve for the account object" =
      r.prod-api.approvers == [ "oncall@x" ] && r.dev-api.approvers == [ "admin@x" ];
    "matchers render as iam only" =
      (p "dev-api").capabilities."kms.decrypt".match == [ { iam.actions = [ "kms:Decrypt" ]; } ];
    "every capability carries its description" =
      lib.all (c: c ? description) (builtins.attrValues (p "dev-api").capabilities);
    "the unclassified ask gets approvers like a rule" = (p "prod-api").unclassified.approvers == [ "oncall@x" ];

    "an account's profile replaces the default" =
      let o = eval { accounts = { a = acct; b = acct // { profile = [ "standard" ]; }; c = acct // { profile = "standard"; }; }; }; in
      o.a.permissions.rules.read.effect == "ask" && o.b.permissions.rules.read.effect == "allow"
      && o.c.permissions.rules.read.effect == "allow" && !(o.b ? profile);
    "top-level rules apply over an account's profile" =
      (eval { accounts.a = acct // { profile = [ "standard" ]; }; permissions.rules.read = "deny"; }).a.permissions.rules.read == "deny";
    "forAccounts layers in an account's profile still filter" =
      let o = eval {
        accounts = { prod-x = acct // { profile = [ "guarded" "devread" ]; }; dev-x = acct // { profile = [ "guarded" "devread" ]; }; };
        permissions.profiles.devread = { forAccounts = [ "dev-*" ]; rules.read = "allow"; };
      }; in o.dev-x.permissions.rules.read == "allow" && o.prod-x.permissions.rules.read.effect == "ask";
    "resource tags render with their matcher" =
      (eval { accounts.a = acct; permissions.capabilities.pay.match = [ { iam = { actions = [ "*:Put*" ]; resourceTags.team = "payments"; }; } ]; })
        .a.permissions.capabilities.pay.match == [ { iam = { actions = [ "*:Put*" ]; resourceTags.team = "payments"; }; } ];
    "resource tags without actions fail" =
      fails { accounts.a = acct; permissions.capabilities.pay.match = [ { iam = { managedPolicyArns = [ "arn:x" ]; resourceTags.team = "p"; }; } ]; };
    "an account profile naming an unknown profile fails" = fails { accounts.a = acct // { profile = [ "nope" ]; }; };
    "a retired account key fails" = fails { accounts.a = acct // { ruleSets = [ "read-only" ]; }; };
    "auto_approve_read_only fails" = fails { accounts.a = acct // { auto_approve_read_only = true; }; };
    "defaultApprovers fails, pointing at permissions.approvers" = fails { defaultApprovers = [ "z@x" ]; accounts.a = acct; };
    "the ruleSets option fails" = fails { ruleSets.x.y = { effect = "allow"; actions = [ "a:b" ]; }; accounts.a = acct; };
    "an undeclared approver role fails" = fails { accounts.a = acct // { approvers = [ "role:nobody" ]; }; };
    "an undeclared default approver role fails, though unused" = fails { accounts.a = acct // { approvers = [ "x@y" ]; }; permissions.approvers = [ "role:nobody" ]; };
    "an empty profile fails" = fails { accounts.a = acct; permissions.profile = lib.mkForce [ ]; };
    "scope, a mode = \"request\" field, fails" = fails { accounts.a = acct; permissions.capabilities.pay = { match = [ { iam.actions = [ "s3:Put*" ]; } ]; scope = [ "bucket" ]; }; };
    "a ttl longer than roleTtlHours fails" = fails { accounts.a = acct; permissions.rules.read = { effect = "allow"; ttl = "13h"; }; };
    "approvers on allow fail" = fails { accounts.a = acct; permissions.rules.read = { effect = "allow"; approvers = [ "x" ]; }; };
    "a non-iam matcher fails" = fails { accounts.a = acct; permissions.capabilities.x.match = [ { path = "/x"; } ]; };
    "actions and managedPolicyArns together fail" =
      fails { accounts.a = acct; permissions.capabilities.x.match = [ { iam = { actions = [ "a:b" ]; managedPolicyArns = [ "arn:x" ]; }; } ]; };
    "read-only pins its denies at 100" =
      (eval { accounts.a = acct // { profile = [ "standard" "read-only" ]; }; }).a.permissions.rules.write == { effect = "deny"; priority = 100; };
    "a top-level rule sets one field over the profile's" =
      (eval { accounts.a = acct // { profile = [ "standard" ]; }; permissions.rules.write.priority = -1; }).a.permissions.rules.write
        == { effect = "ask"; ttl = 3600; priority = -1; };
    "a top-level effect drops the profile's fields it has no use for" =
      (eval { accounts.a = acct; permissions.rules."secrets.read" = "deny"; }).a.permissions.rules."secrets.read" == "deny";
    "a top-level rule with no effect and no profile rule fails" =
      fails { accounts.a = acct // { profile = [ "standard" ]; }; permissions.capabilities.x.match = [ { iam.actions = [ "a:b" ]; } ]; permissions.rules.x.priority = 10; };
    "a profile rule without an effect fails" =
      fails { accounts.a = acct; permissions.profile = [ "standard" { rules.write.priority = 10; } ]; };
    "two different top-level priorities fail" =
      fails { accounts.a = acct; permissions.rules.write = lib.mkMerge [ { priority = 1; } { priority = 2; } ]; };
    "mkForce settles two top-level priorities" =
      (eval { accounts.a = acct; permissions.rules.write = lib.mkMerge [ { priority = 1; } { priority = lib.mkForce 2; } ]; })
        .a.permissions.rules.write.priority == 2;
    "a capability named unclassified fails" =
      fails { accounts.a = acct; permissions.capabilities.unclassified.match = [ { iam.actions = [ "a:b" ]; } ]; };
  };

  failed = lib.attrNames (lib.filterAttrs (_: ok: !ok) cases);
in
if failed != [ ] then throw "contrib/aws permissions-eval failed: ${lib.concatStringsSep "; " failed}"
else pkgs.writeText "contrib-aws-permissions-eval" ""
