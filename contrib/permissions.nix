# `contribs.<name>.permissions`: a capability catalog plus allow/ask/deny rule layers,
# folded here into the JSON the broker enforces (scooter_broker_lib.permissions).
{ lib }:

let
  inherit (lib) mkOption types literalExpression;

  effect = types.enum [ "allow" "ask" "deny" ];
  strictness = { allow = 0; ask = 1; deny = 2; };
  seconds = { s = 1; m = 60; h = 3600; d = 86400; };
  vias = [ "forge-proxy" "http-proxy" "mcp" ];

  rule = types.either effect (types.submodule {
    options = {
      effect = mkOption { type = effect; description = "`allow`, `ask` (a person approves it in the conversation) or `deny`."; };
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
    forAccounts = mkOption {
      type = types.nullOr (types.listOf types.str);
      default = null;
      example = [ "prod-*" ];
      description = "AWS: the account alias globs this layer applies to. `null` is every account.";
    };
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
        description = "Request shapes that exercise it; any one matching classifies the request.";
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
  effectOf = r: if builtins.isString r then r else r.effect;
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
        matching several is checked against each, and the strictest effect wins.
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
        The layers in force, folded left to right: a later layer's effect replaces an
        earlier one's per capability. Each is a name from `profiles` or an inline layer.
      '';
    };
    approvers = mkOption {
      type = types.listOf types.str;
      default = [ ];
      description = "Who may approve this contrib's `ask` rules that name no approvers of their own.";
    };
    mode = mkOption {
      type = types.enum [ "request" "grant" ];
      default = "request";
      internal = true;
      description = ''
        How the contrib enforces these, which shapes `ask`. `request`: the broker checks each
        request, and an approval may be scoped (`{key}`, `scope`), used once, asked ahead or
        extended. `grant` (AWS): the contrib enforces the grants it hands out, so matchers use
        `iam`, layers may set `forAccounts`, and `allow` takes a `ttl` too.
      '';
    };
  } // layerOptions;

  # The broker's JSON for contrib `name`, or null when unset.
  renderWith = { defaultApprovers ? [ ], roles ? null, account ? null, approvers ? [ ] }: name: cfg: extraLayers:
    let
      where = "contribs.${name}.permissions";
      grants = cfg.mode == "grant";
      ids = builtins.attrNames cfg.capabilities;
      named = l:
        if builtins.isString l then
          cfg.profiles.${l} or (throw "${where}.profile: no layer `${l}` in profiles (have: ${lib.concatStringsSep ", " (builtins.attrNames cfg.profiles)})")
        else l;
      top = { inherit (cfg) rules unclassified; };
      applies = l:
        let globs = l.forAccounts or null; in
        if globs == null then true
        else if !grants then throw "${where}: forAccounts is only for mode = \"grant\" (AWS)"
        else account == null || lib.any (g: builtins.match (globRegex g) account != null) globs;
      layers = builtins.filter applies
        (extraLayers ++ map named cfg.profile ++ lib.optional (top.rules != { } || top.unclassified != null) top);

      keyIds = k:
        if !isGlob k then
          (if cfg.capabilities ? ${k} then [ k ] else throw "${where}: rule for unknown capability `${k}`")
        else
          let hits = builtins.filter (id: builtins.match (globRegex k) id != null) ids; in
          if hits != [ ] then hits else throw "${where}: rule glob `${k}` matches no capability";
      rank = k: r: { exact = !isGlob k; lit = literals k; strict = strictness.${effectOf r}; };
      better = a: b:
        if a.rank.exact != b.rank.exact then a.rank.exact
        else if a.rank.lit != b.rank.lit then a.rank.lit > b.rank.lit
        else a.rank.strict >= b.rank.strict;
      # One layer's keys, expanded to the best-ranked rule per capability id.
      expand = l:
        let
          hits = lib.concatLists (lib.mapAttrsToList
            (k: r: map (id: { inherit id r; rank = rank k r; }) (keyIds k)) l.rules);
          best = lib.foldl' (acc: h: if acc ? ${h.id} && better acc.${h.id} h then acc else acc // { ${h.id} = h; }) { } hits;
        in
        if l.rules == { } && l.unclassified == null then throw "${where}: a layer sets neither rules nor unclassified"
        else lib.mapAttrs (id: h: ruleJson id h.r) best;
      unclassifiedEffect = lib.foldl' (acc: l: if l.unclassified != null then l.unclassified else acc) "allow" layers;

      ruleJson = id: r:
        let
          o = if builtins.isString r then { effect = r; via = null; ttl = null; approvers = null; selfApprove = null; } else r;
          at = "${where}.rules.${id}";
          # A grant's `allow` lasts for a ttl too.
          lasts = grants && o.effect == "allow";
          askOnly = builtins.filter (f: o.${f} != null) ([ "approvers" "selfApprove" ] ++ lib.optional (!lasts) "ttl");
          resolved = lib.findFirst (l: l != [ ]) [ ] [ (if o.approvers != null then o.approvers else [ ]) approvers cfg.approvers defaultApprovers ];
          undeclared = builtins.filter (a: roles != null && lib.hasPrefix "role:" a && !(builtins.elem (lib.removePrefix "role:" a) roles)) resolved;
          selfApprove = o.selfApprove != false;
          ttl = if o.ttl == null then null else
            let m = builtins.match "([0-9]+)([smhd])" o.ttl; in lib.toInt (builtins.head m) * seconds.${builtins.elemAt m 1};
        in
        if grants && o.via != null then throw "${at}: via is for mode = \"request\""
        else if o.effect != "ask" then
          (if askOnly != [ ] then throw "${at}: ${lib.concatStringsSep ", " askOnly} are for ask, not ${o.effect}"
           else if lasts && ttl != null then { effect = "allow"; inherit ttl; }
           else if o.via == null then o.effect else { inherit (o) effect via; })
        else if undeclared != [ ] then throw "${at}: approver `${builtins.head undeclared}` is not a role in scooter.roles"
        else if !selfApprove && resolved == [ ] then throw "${at}: selfApprove = false needs approvers, or nobody could approve it"
        else lib.filterAttrs (_: v: v != null) {
          effect = "ask";
          inherit (o) via;
          inherit ttl;
          approvers = if resolved == [ ] then null else resolved;
          selfApprove = if selfApprove then null else false;
        };
      folded = lib.foldl' (acc: l: acc // expand l) { } layers;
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
    if layers == [ ] then null
    else if !grants && unclassifiedEffect == "ask" then throw "${where}: unclassified = \"ask\" is only for mode = \"grant\" (AWS)"
    else {
      capabilities = lib.mapAttrs checkCapability cfg.capabilities;
      rules = folded;
      unclassified = if grants && unclassifiedEffect == "ask" then ruleJson "unclassified" "ask" else unclassifiedEffect;
    };
  render = renderWith { };
}
