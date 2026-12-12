# `contribs.<name>.permissions`: a capability catalog plus allow/ask/deny rule layers,
# folded here into the JSON the broker enforces (scooter_broker_lib.permissions).
{ lib }:

let
  inherit (lib) mkOption types literalExpression;

  effect = types.enum [ "allow" "ask" "deny" ];
  strictness = { allow = 0; ask = 1; deny = 2; };
  seconds = { s = 1; m = 60; h = 3600; d = 86400; };
  vias = [ "forge-proxy" "http-proxy" "mcp" ];
  # Mirrors scooter_broker_lib.permissions.CONDITIONS.
  conditionNames = [ "private" "untainted" "sealed" ];
  conditions = types.listOf (types.enum conditionNames);

  rule = types.either effect (types.submodule {
    options = {
      effect = mkOption {
        type = types.nullOr effect;
        default = null;
        description = ''
          `allow`, `ask` (a person approves it in the conversation) or `deny`. A profile layer's
          rule needs one; a top-level rule without one keeps the profiles' effect.
        '';
      };
      priority = mkOption {
        type = types.nullOr types.int;
        default = null;
        example = 10;
        description = ''
          A request fully covered by a capability drops every capability it touches with a
          lower priority, whatever their effect. `null` is 0. Shipped `read-only` denies sit
          at 100, AWS's secret reads at 50 and its guards at 1000.
        '';
      };
      via = mkOption {
        type = types.nullOr (types.listOf (types.enum vias));
        default = null;
        example = [ "mcp" ];
        description = "The channels the effect holds on; on any other the capability is denied. `null` is all.";
      };
      ttl = mkOption {
        type = types.nullOr (types.strMatching "[0-9]+[smhd]");
        default = null;
        example = "8h";
        description = ''
          How long access lasts once approved, `null` being 1h. For `ask`; with `mode = "grant"`
          (AWS), also for `allow`. On `mode = "request"`, asking ahead and Extend give up to this.
        '';
      };
      approvers = mkOption {
        type = types.nullOr (types.listOf types.str);
        default = null;
        example = [ "role:security" "user:chadac" ];
        description = ''
          For `ask`: who may approve, any one of them: an email, `user:<id>` or `role:<name>`
          from `scooter.roles`. `null` falls back to the contrib's `approvers`, then
          `scooter.permissions.defaultApprovers`, then the conversation owner.
        '';
      };
      selfApprove = mkOption {
        type = types.nullOr types.bool;
        default = null;
        description = "For `ask`: whether the conversation owner may approve their own agent's request. `null` is yes.";
      };
      requires = mkOption {
        type = types.nullOr conditions;
        default = null;
        example = [ "untainted" ];
        description = ''
          What the asking conversation must be before the effect holds; otherwise the
          request is denied, telling the agent how to get there. `private`: only its owner
          can see it. `untainted`: private, and nobody but its owner wrote in it. `sealed`:
          untainted, and private for good, with its history never copied elsewhere; the
          owner seals it on a card the agent raises. `null` is the contrib's
          `defaultRequires`.
        '';
      };
    };
  });

  layerOptions = {
    rules = mkOption {
      type = types.attrsOf rule;
      default = { };
      example = { "read.*" = "deny"; "read.channels" = "allow"; };
      description = ''
        Effects keyed by capability id or glob (`*` any run, `?` one character). Within a
        layer the most specific key wins: an exact id, then the glob with more literal
        characters, then the stricter effect.
      '';
    };
    unclassified = mkOption {
      type = types.nullOr effect;
      default = null;
      description = ''
        The effect for a request that matches no capability; `null` keeps the earlier layers'.
        `ask` is only for `mode = "grant"` (AWS).
      '';
    };
    # Retired: AWS rule keys name the account instead.
    forAccounts = mkOption { type = types.unspecified; default = null; visible = false; internal = true; };
  };

  layer = types.submodule { options = layerOptions; };

  glob = types.nullOr types.str;
  match = types.submodule {
    options = {
      method = mkOption { type = glob; default = null; example = "GET|POST"; description = "Methods, `|`-separated; `*` or `null` is any."; };
      host = mkOption { type = glob; default = null; example = "*.example.com"; description = "Upstream host glob."; };
      path = mkOption {
        type = glob;
        default = null;
        example = "/api/chat.{postMessage,update}";
        description = "Decoded upstream path glob: `*` within a segment, `**` across, `{a,b}` alternation, `{key}` captures one segment as a scope key.";
      };
      exceptPath = mkOption {
        type = types.nullOr (types.either types.str (types.listOf types.str));
        default = null;
        example = "/api/v1/namespaces/*/secrets/sh.helm.*";
        description = "Path globs (a list is any of) that make a request NOT this shape.";
      };
      repoPath = mkOption {
        type = glob;
        default = null;
        example = "/pulls/**";
        description = "On forge contribs, a glob over the API path below the repo (`/repos/o/r` on GitHub, `/projects/<id>` on GitLab); `\"\"` is the repo itself.";
      };
      params = mkOption {
        type = types.attrsOf (types.either types.str (types.listOf types.str));
        default = { };
        example = { channel = [ "D*" "G*" ]; };
        description = "Query or body parameters that must be present, each matching a glob (a list is any of). A single glob may capture a `{key}`.";
      };
      exceptParams = mkOption {
        type = types.attrsOf (types.either types.str (types.listOf types.str));
        default = { };
        example = { dryRun = "All"; };
        description = "Parameters that make a request NOT this shape when set once to a matching value; an unknown or repeated value still matches.";
      };
      kind = mkOption { type = types.nullOr (types.enum [ "git" "api" "web" ]); default = null; description = "Forge request kind."; };
      repo = mkOption { type = glob; default = null; example = "acme/terraform-*"; description = "`owner/name` glob, on forge contribs."; };
      git = {
        service = mkOption { type = types.nullOr (types.enum [ "upload-pack" "receive-pack" ]); default = null; description = "Fetch or push."; };
        ref = mkOption { type = glob; default = null; example = "refs/heads/release/*"; description = "Glob over any ref a push updates."; };
      };
      graphql = {
        type = mkOption { type = glob; default = null; example = "mutation"; description = "`query`, `mutation` or both as `query|mutation`."; };
        field = mkOption { type = glob; default = null; example = "createPullRequest*"; description = "Top-level field glob."; };
      };
      iam = {
        account = mkOption {
          type = glob;
          default = null;
          example = "prod-*";
          description = "AWS: the account alias glob the request targets. `null` is any account.";
        };
        actions = mkOption {
          type = types.nullOr (types.listOf types.str);
          default = null;
          example = [ "s3:Put*" "*:Delete*" ];
          description = "AWS: IAM action globs, matched per service and verb, case-insensitively.";
        };
        resources = mkOption {
          type = types.nullOr (types.listOf types.str);
          default = null;
          example = [ "arn:aws:s3:::deploy-*" ];
          description = "AWS: IAM resource globs, with `actions`. `null` is any resource.";
        };
        managedPolicyArns = mkOption {
          type = types.nullOr (types.listOf types.str);
          default = null;
          example = [ "arn:aws:iam::aws:policy/ReadOnlyAccess" ];
          description = "AWS: managed-policy ARN globs, set instead of `actions`.";
        };
        resourceTags = mkOption {
          type = types.nullOr (types.attrsOf (types.either types.str (types.listOf types.str)));
          default = null;
          example = { team = "payments"; };
          description = ''
            AWS, with `actions`: resource tag globs. A statement requiring a matching
            `aws:ResourceTag/<key>` is covered; one not requiring it may still touch them.
          '';
        };
      };
    };
  };

  capability = types.submodule {
    options = {
      description = mkOption { type = types.str; default = ""; description = "What the capability lets the agent do."; };
      match = mkOption {
        type = types.listOf match;
        default = [ ];
        description = "Request shapes that exercise it; any one matching classifies the request. Globs and parameter names match case-insensitively.";
      };
      tools = mkOption {
        type = types.listOf types.str;
        default = [ ];
        example = [ "slack_respond" ];
        description = "MCP tools that exercise it: a denied tool is refused and unlisted, and the requests a tool makes count toward its capabilities.";
      };
      scope = mkOption {
        type = types.listOf types.str;
        default = [ ];
        example = [ "labels" ];
        description = ''
          Scope keys the contrib's ask hooks add, beyond the `{key}` captures in `match`.
          An approval may be narrowed by any of them; every matcher must capture the same keys.
        '';
      };
    };
  };

  isGlob = k: lib.hasInfix "*" k || lib.hasInfix "?" k;
  globRegex = k: builtins.replaceStrings [ "\\*" "\\?" ] [ ".*" "." ] (lib.escapeRegex k);
  literals = k: lib.stringLength (builtins.replaceStrings [ "*" "?" ] [ "" "" ] k);
  ruleFields = [ "effect" "via" "ttl" "approvers" "selfApprove" "priority" "requires" ];
  # A rule with every field, unset ones null.
  fieldsOf = r: if builtins.isString r then lib.genAttrs ruleFields (f: if f == "effect" then r else null)
    else lib.genAttrs ruleFields (f: r.${f});
  # The `{key}` scope keys a matcher captures.
  captures = m:
    let
      keysIn = s: if s == null then [ ] else map builtins.head (builtins.filter builtins.isList (builtins.split "\\{([A-Za-z_][A-Za-z0-9_]*)}" s));
      params = lib.concatLists (lib.mapAttrsToList (_: v: if builtins.isString v then keysIn v else [ ]) m.params);
    in
    lib.sort lib.lessThan (lib.concatMap keysIn [ m.path m.repoPath m.repo ] ++ params);

  # Drop nulls and empty sets, so the broker sees only the fields a matcher sets.
  prune = v:
    if builtins.isAttrs v then
      lib.filterAttrs (_: x: x != null && x != { }) (lib.mapAttrs (_: prune) v)
    else v;
in
rec {
  inherit conditionNames;

  options = {
    capabilities = mkOption {
      type = types.attrsOf capability;
      default = { };
      example = literalExpression ''
        { "invoices.write" = { description = "Create or change invoices";
            match = [ { method = "POST|PUT|PATCH|DELETE"; path = "/v1/invoices/**"; } ]; }; }
      '';
      description = ''
        The catalog: named capabilities and the requests that exercise them. A request
        matching several is checked against each, and the strictest effect wins, after
        one covering it drops those of lower `priority`.
      '';
    };
    profiles = mkOption {
      type = types.attrsOf layer;
      default = { };
      description = "Named rule layers, for `profile` to compose.";
    };
    profile = mkOption {
      type = types.coercedTo (types.either types.str layer) lib.toList (types.listOf (types.either types.str layer));
      default = [ ];
      example = literalExpression ''[ "standard" { rules."read.*" = "deny"; } ]'';
      description = ''
        The layers in force, folded left to right: a later layer's rule replaces an
        earlier one's per capability. Each is a name from `profiles` or an inline layer.
        Top-level `rules` then set single fields over the result.
      '';
    };
    approvers = mkOption {
      type = types.listOf types.str;
      default = [ ];
      description = "Who may approve this contrib's `ask` rules that name no approvers of their own.";
    };
    defaultRequires = mkOption {
      type = conditions;
      default = [ ];
      example = [ "untainted" ];
      description = "`requires` for this contrib's rules that leave it unset.";
    };
    mode = mkOption {
      type = types.enum [ "request" "grant" ];
      default = "request";
      internal = true;
      description = ''
        How the contrib enforces these, which shapes `ask`. `request`: the broker checks each
        request, and an approval may be scoped (`{key}`, `scope`), used once, asked ahead or
        extended. `grant` (AWS): the contrib enforces the grants it hands out, so matchers use
        `iam` and `allow` takes a `ttl` too.
      '';
    };
  } // layerOptions;

  # Whether `s` matches glob `g`, as rule keys do.
  globMatches = g: s: builtins.match (globRegex g) s != null;

  # The broker's JSON for contrib `name`, or null when unset.
  # `unfillable`: roles nobody can ever be in (scooter.unfillableRoles).
  renderWith = { defaultApprovers ? [ ], roles ? null, approvers ? [ ], unfillable ? [ ] }: name: cfg: extraLayers:
    let
      where = "contribs.${name}.permissions";
      grants = cfg.mode == "grant";
      ids = builtins.attrNames cfg.capabilities;
      named = l:
        if builtins.isString l then
          cfg.profiles.${l} or (throw "${where}.profile: no layer `${l}` in profiles (have: ${lib.concatStringsSep ", " (builtins.attrNames cfg.profiles)})")
        else l;
      hasTop = cfg.rules != { } || cfg.unclassified != null;
      # forAccounts fails, naming the rules that replace it.
      retired = l:
        let
          globs = l.forAccounts or null;
          keys = lib.concatMap (g: map (k: "rules.\"${g}.${k}\"") (if l.rules == { } then [ "<capability>" ] else builtins.attrNames l.rules)) globs;
        in
        if globs == null then l
        else throw "${where}: forAccounts is removed; capabilities are named per account, so write ${lib.concatStringsSep ", " keys} instead";
      layers = map retired (extraLayers ++ map named cfg.profile);

      keyIds = k:
        if !isGlob k then
          (if cfg.capabilities ? ${k} then [ k ] else throw "${where}: rule for unknown capability `${k}`")
        else
          let hits = builtins.filter (id: builtins.match (globRegex k) id != null) ids; in
          if hits != [ ] then hits else throw "${where}: rule glob `${k}` matches no capability";
      rank = k: r: { exact = !isGlob k; lit = literals k; strict = let e = (fieldsOf r).effect; in if e == null then -1 else strictness.${e}; };
      better = a: b:
        if a.rank.exact != b.rank.exact then a.rank.exact
        else if a.rank.lit != b.rank.lit then a.rank.lit > b.rank.lit
        else a.rank.strict >= b.rank.strict;
      # Keys expanded to the best-ranked rule per capability id.
      expand = rules:
        let
          hits = lib.concatLists (lib.mapAttrsToList
            (k: r: map (id: { inherit id r; rank = rank k r; }) (keyIds k)) rules);
          best = lib.foldl' (acc: h: if acc ? ${h.id} && better acc.${h.id} h then acc else acc // { ${h.id} = h; }) { } hits;
        in
        lib.mapAttrs (_: h: fieldsOf h.r) best;
      # A profile layer's rule replaces the whole earlier one.
      expandLayer = l:
        if l.rules == { } && l.unclassified == null then throw "${where}: a layer sets neither rules nor unclassified"
        else lib.mapAttrs (id: o: if o.effect == null then throw "${where}: a profile layer's rule for `${id}` sets no effect" else o)
          (expand l.rules);
      unclassifiedEffect = lib.foldl' (acc: u: if u != null then u else acc) "allow"
        (map (l: l.unclassified) layers ++ [ cfg.unclassified ]);

      ruleJson = id: r:
        let
          o = fieldsOf r;
          at = "${where}.rules.${id}";
          # A grant's `allow` lasts for a ttl too.
          lasts = grants && o.effect == "allow";
          askOnly = builtins.filter (f: o.${f} != null) ([ "approvers" "selfApprove" ] ++ lib.optional (!lasts) "ttl");
          resolved = lib.findFirst (l: l != [ ]) [ ] [ (if o.approvers != null then o.approvers else [ ]) approvers cfg.approvers defaultApprovers ];
          undeclared = builtins.filter (a: roles != null && lib.hasPrefix "role:" a && !(builtins.elem (lib.removePrefix "role:" a) roles)) resolved;
          # Named approvers exclude the owner; empty roles leave nobody.
          nobody = resolved != [ ] && lib.all (a: lib.hasPrefix "role:" a && builtins.elem (lib.removePrefix "role:" a) unfillable) resolved;
          selfApprove = o.selfApprove != false;
          ttl = if o.ttl == null then null else
            let m = builtins.match "([0-9]+)([smhd])" o.ttl; in lib.toInt (builtins.head m) * seconds.${builtins.elemAt m 1};
          priority = if o.priority == 0 then null else o.priority;
          requires = if o.requires == null then null else lib.unique (lib.sort lib.lessThan o.requires);
          plain = { inherit (o) effect via; inherit priority requires; ttl = if lasts then ttl else null; };
        in
        if o.effect == null then throw "${at}: sets no effect, and no profile layer gives it one"
        else if grants && o.via != null then throw "${at}: via is for mode = \"request\""
        else if grants && o.requires != null then throw "${at}: requires is for mode = \"request\""
        else if o.effect != "ask" then
          (if askOnly != [ ] then throw "${at}: ${lib.concatStringsSep ", " askOnly} are for ask, not ${o.effect}"
           else if lib.all (f: plain.${f} == null) [ "via" "priority" "ttl" "requires" ] then o.effect
           else lib.filterAttrs (_: v: v != null) plain)
        else if undeclared != [ ] then throw "${at}: approver `${builtins.head undeclared}` is not a role in scooter.roles"
        else if !selfApprove && resolved == [ ] then throw "${at}: selfApprove = false needs approvers, or nobody could approve it"
        else if nobody then throw "${at}: approvers ${lib.concatStringsSep ", " resolved} have no members in scooter.roles, and no admin could add any, so nobody could approve it"
        else lib.filterAttrs (_: v: v != null) {
          effect = "ask";
          inherit (o) via;
          inherit ttl priority requires;
          approvers = if resolved == [ ] then null else resolved;
          selfApprove = if selfApprove then null else false;
        };
      profiled = lib.foldl' (acc: l: acc // expandLayer l) { } layers;
      # Top-level rules set single fields over the profiles' rule.
      merge = base: t:
        let
          effect = if t.effect != null then t.effect else base.effect;
          # Profile fields the new effect has no use for.
          stale = f: effect != "ask" && (builtins.elem f [ "approvers" "selfApprove" ] || f == "ttl" && !(grants && effect == "allow"));
        in
        lib.genAttrs ruleFields (f: if t.${f} != null then t.${f} else if stale f then null else base.${f});
      merged = profiled // lib.mapAttrs (id: t: if profiled ? ${id} then merge profiled.${id} t else t) (expand cfg.rules);
      folded = lib.mapAttrs ruleJson merged;
      asks = id: builtins.isAttrs (folded.${id} or null) && folded.${id}.effect == "ask";

      # Only mode = "grant" matches IAM, and only IAM.
      checkMatch = id: m:
        let
          set = builtins.attrNames (prune m);
          iam = (prune m).iam or { };
        in
        if !grants then
          (if builtins.elem "iam" set then throw "${where}.capabilities.${id}: iam matchers are for mode = \"grant\" (AWS)" else prune m)
        else if set != [ "iam" ] then throw "${where}.capabilities.${id}: a grant matcher sets only `iam`"
        else if (iam ? actions) == (iam ? managedPolicyArns) then throw "${where}.capabilities.${id}: set exactly one of iam.actions and iam.managedPolicyArns"
        else if (iam ? resources || iam ? resourceTags) && !(iam ? actions) then throw "${where}.capabilities.${id}: iam.resources and iam.resourceTags need iam.actions"
        else prune m;
      checkCapability = id: c:
        let keys = lib.unique (map captures c.match); in
        if grants && (c.tools != [ ] || c.scope != [ ]) then throw "${where}.capabilities.${id}: tools and scope are for mode = \"request\""
        else if builtins.length keys > 1 then throw "${where}.capabilities.${id}: every matcher must capture the same {key}s, not ${builtins.toJSON keys}"
        else if grants && id == "unclassified" then throw "${where}.capabilities: `unclassified` is reserved"
        else { match = map (checkMatch id) c.match; }
          // lib.optionalAttrs (c.tools != [ ]) { inherit (c) tools; }
          // lib.optionalAttrs (c.scope != [ ]) { inherit (c) scope; }
          # The approval card says what is being asked for.
          // lib.optionalAttrs ((grants || asks id) && c.description != "") { inherit (c) description; };
    in
    # A catalog with no layer in force changes nothing, so the broker skips it.
    if layers == [ ] && !hasTop then null
    else if grants && cfg.defaultRequires != [ ] then throw "${where}: defaultRequires is for mode = \"request\""
    else if !grants && unclassifiedEffect == "ask" then throw "${where}: unclassified = \"ask\" is only for mode = \"grant\" (AWS)"
    else {
      capabilities = lib.mapAttrs checkCapability cfg.capabilities;
      rules = folded;
      unclassified = if grants && unclassifiedEffect == "ask" then ruleJson "unclassified" "ask" else unclassifiedEffect;
    } // lib.optionalAttrs (cfg.defaultRequires != [ ]) { defaultRequires = lib.unique (lib.sort lib.lessThan cfg.defaultRequires); };
  render = renderWith { };
}
