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
    permissions.profile = [ "standard" ];
    permissions.rules = {
      "prod-*.read" = { effect = "ask"; ttl = "1h"; };
      "dev-*.secrets.read" = { effect = "ask"; ttl = "15m"; approvers = [ "role:security" ]; selfApprove = false; };
    };
  };
  p = a: r.${a}.permissions;
  rule = a: id: (p a).rules.${id};

  shipped = eval { accounts.a = acct; };

  cases = {
    "the default profile asks for everything and denies the guards" =
      (shipped.a.permissions.rules."a.read").effect == "ask"
      && shipped.a.permissions.rules."a.guard.iam-escalation" == { effect = "deny"; priority = 1000; }
      && (shipped.a.permissions.unclassified).effect == "ask";
    "secrets get a shorter ttl" = (shipped.a.permissions.rules."a.secrets.read").ttl == 900;
    "standard grants reads for 8h" = rule "dev-api" "dev-api.read" == { effect = "allow"; ttl = 28800; };
    "a rule on one account's capability leaves the others alone" =
      (rule "prod-api" "prod-api.read").effect == "ask" && (rule "dev-api" "dev-api.read").effect == "allow";
    "each account holds only its own capabilities" =
      builtins.all (id: lib.hasPrefix "dev-api." id) (builtins.attrNames (p "dev-api").capabilities)
      && builtins.all (id: lib.hasPrefix "dev-api." id) (builtins.attrNames (p "dev-api").rules)
      && builtins.length (builtins.attrNames (p "dev-api").capabilities) == 8;
    "the guards hold on every account" =
      builtins.all (a: (rule a "${a}.guard.organization").effect == "deny") [ "dev-api" "prod-api" ];
    "rule approvers win, then the account's, then the deployment's" =
      (rule "dev-api" "dev-api.secrets.read").approvers == [ "role:security" ]
      && (rule "prod-api" "prod-api.write").approvers == [ "oncall@x" ]
      && (rule "dev-api" "dev-api.write").approvers == [ "admin@x" ];
    "selfApprove = false is kept" = (rule "dev-api" "dev-api.secrets.read").selfApprove == false;
    "account approvers resolve for the account object" =
      r.prod-api.approvers == [ "oncall@x" ] && r.dev-api.approvers == [ "admin@x" ];
    "matchers render as iam, restricted to their account" =
      (p "dev-api").capabilities."dev-api.kms.decrypt".match == [ { iam = { account = "dev-api"; actions = [ "kms:Decrypt" ]; }; } ];
    "every capability carries its description" =
      lib.all (c: c ? description) (builtins.attrValues (p "dev-api").capabilities);
    "the unclassified ask gets approvers like a rule" = (p "prod-api").unclassified.approvers == [ "oncall@x" ];
    "a capability with no account goes to every account" =
      let o = eval { accounts = { a = acct; b = acct; }; permissions.capabilities.pay.match = [ { iam.actions = [ "s3:Put*" ]; } ]; permissions.rules.pay = "deny"; }; in
      o.a.permissions.rules.pay == "deny" && o.b.permissions.rules.pay == "deny";
    "a capability's account glob picks its accounts" =
      let o = eval { accounts = { prod-a = acct; dev-a = acct; }; permissions.capabilities.pay.match = [ { iam = { account = "prod-*"; actions = [ "s3:Put*" ]; }; } ]; permissions.rules.pay = "deny"; }; in
      o.prod-a.permissions.rules ? pay && !(o.dev-a.permissions.capabilities ? pay);
    "no accounts renders nothing" = eval { } == { };
    "resource tags render with their matcher" =
      (eval { accounts.a = acct; permissions.capabilities.pay.match = [ { iam = { actions = [ "*:Put*" ]; resourceTags.team = "payments"; }; } ]; })
        .a.permissions.capabilities.pay.match == [ { iam = { actions = [ "*:Put*" ]; resourceTags.team = "payments"; }; } ];
    "resource tags without actions fail" =
      fails { accounts.a = acct; permissions.capabilities.pay.match = [ { iam = { managedPolicyArns = [ "arn:x" ]; resourceTags.team = "p"; }; } ]; };
    "an account's profile fails" = fails { accounts.a = acct // { profile = [ "standard" ]; }; };
    "a forAccounts layer fails" =
      fails { accounts.prod-a = acct; permissions.profile = [ "guarded" { forAccounts = [ "prod-*" ]; rules."*" = "ask"; } ]; };
    "an alias with a dot fails" = fails { accounts."a.b" = acct; };
    "a rule naming an unknown account fails" = fails { accounts.a = acct; permissions.rules."b.write" = "deny"; };
    "a retired account key fails" = fails { accounts.a = acct // { ruleSets = [ "read-only" ]; }; };
    "auto_approve_read_only fails" = fails { accounts.a = acct // { auto_approve_read_only = true; }; };
    "defaultApprovers fails, pointing at permissions.approvers" = fails { defaultApprovers = [ "z@x" ]; accounts.a = acct; };
    "the ruleSets option fails" = fails { ruleSets.x.y = { effect = "allow"; actions = [ "a:b" ]; }; accounts.a = acct; };
    "an undeclared approver role fails" = fails { accounts.a = acct // { approvers = [ "role:nobody" ]; }; };
    "an undeclared default approver role fails, though unused" = fails { accounts.a = acct // { approvers = [ "x@y" ]; }; permissions.approvers = [ "role:nobody" ]; };
    "an empty profile fails" = fails { accounts.a = acct; permissions.profile = lib.mkForce [ ]; };
    "scope, a mode = \"request\" field, fails" = fails { accounts.a = acct; permissions.capabilities.pay = { match = [ { iam.actions = [ "s3:Put*" ]; } ]; scope = [ "bucket" ]; }; };
    "a ttl longer than roleTtlHours fails" = fails { accounts.a = acct; permissions.rules."a.read" = { effect = "allow"; ttl = "13h"; }; };
    "approvers on allow fail" = fails { accounts.a = acct; permissions.rules."a.read" = { effect = "allow"; approvers = [ "x" ]; }; };
    "a non-iam matcher fails" = fails { accounts.a = acct; permissions.capabilities.x.match = [ { path = "/x"; } ]; };
    "actions and managedPolicyArns together fail" =
      fails { accounts.a = acct; permissions.capabilities.x.match = [ { iam = { actions = [ "a:b" ]; managedPolicyArns = [ "arn:x" ]; }; } ]; };
    "read-only pins its denies at 100" =
      (eval { accounts.a = acct; permissions.profile = [ "standard" "read-only" ]; }).a.permissions.rules."a.write" == { effect = "deny"; priority = 100; };
    "a top-level rule sets one field over the profile's" =
      (eval { accounts.a = acct; permissions.profile = [ "standard" ]; permissions.rules."a.write".priority = -1; }).a.permissions.rules."a.write"
        == { effect = "ask"; ttl = 3600; priority = -1; };
    "a top-level effect drops the profile's fields it has no use for" =
      (eval { accounts.a = acct; permissions.rules."a.secrets.read" = "deny"; }).a.permissions.rules."a.secrets.read" == { effect = "deny"; priority = 50; };
    "a top-level rule with no effect and no profile rule fails" =
      fails { accounts.a = acct; permissions.profile = [ "standard" ]; permissions.capabilities.x.match = [ { iam.actions = [ "a:b" ]; } ]; permissions.rules.x.priority = 10; };
    "a profile rule without an effect fails" =
      fails { accounts.a = acct; permissions.profile = [ "standard" { rules."a.write".priority = 10; } ]; };
    "two different top-level priorities fail" =
      fails { accounts.a = acct; permissions.rules."a.write" = lib.mkMerge [ { priority = 1; } { priority = 2; } ]; };
    "mkForce settles two top-level priorities" =
      (eval { accounts.a = acct; permissions.rules."a.write" = lib.mkMerge [ { priority = 1; } { priority = lib.mkForce 2; } ]; })
        .a.permissions.rules."a.write".priority == 2;
    "a capability named unclassified fails" =
      fails { accounts.a = acct; permissions.capabilities.unclassified.match = [ { iam.actions = [ "a:b" ]; } ]; };
    "secret reads rank above a read carve-out" =
      (shipped.a.permissions.rules."a.secrets.read").priority == 50
      && (shipped.a.permissions.rules."a.kms.decrypt").priority == 50;
    "a catalog entry is named for the accounts it lists" =
      let c = eval {
        accounts = { dev = acct; prod = acct; };
        permissions.catalog."reports.upload" = {
          description = "Upload reports"; actions = [ "s3:PutObject" ];
          resources = [ "arn:aws:s3:::r/*" ]; accounts = [ "prod" ];
        };
        permissions.rules."prod.reports.upload" = { effect = "allow"; ttl = "1h"; priority = 10; };
      }; in
      c.prod.permissions.capabilities."prod.reports.upload".match == [
        { iam = { account = "prod"; actions = [ "s3:PutObject" ]; resources = [ "arn:aws:s3:::r/*" ]; }; }
      ]
      && !(c.dev.permissions.capabilities ? "dev.reports.upload");
    "catalog actions add to a shipped entry" =
      builtins.elem "acme:Peek*"
        (builtins.head (eval { accounts.a = acct; permissions.catalog.read.actions = [ "acme:Peek*" ]; })
          .a.permissions.capabilities."a.read".match).iam.actions;
  };

  failed = lib.attrNames (lib.filterAttrs (_: ok: !ok) cases);
in
if failed != [ ] then throw "contrib/aws permissions-eval failed: ${lib.concatStringsSep "; " failed}"
else pkgs.writeText "contrib-aws-permissions-eval" ""
