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
        description = "For `ask`: how long an approval lasts in the conversation. `null` is 1h.";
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
      type = types.nullOr (types.enum [ "allow" "deny" ]);
      default = null;
      description = "The effect for a request that matches no capability; `null` keeps the earlier layers'.";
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
        description = "Decoded upstream path glob: `*` within a segment, `**` across, `{a,b}` alternation.";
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
        description = "Query parameters that must be present, each matching a glob (a list is any of).";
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
    };
  };

  isGlob = k: lib.hasInfix "*" k || lib.hasInfix "?" k;
  globRegex = k: builtins.replaceStrings [ "\\*" "\\?" ] [ ".*" "." ] (lib.escapeRegex k);
  literals = k: lib.stringLength (builtins.replaceStrings [ "*" "?" ] [ "" "" ] k);
  effectOf = r: if builtins.isString r then r else r.effect;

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
  } // layerOptions;

  # The broker's JSON for contrib `name`: layers folded left to right, or null when unset.
  # `roles`, when given, are the declared role names an approver may name.
  renderWith = { defaultApprovers ? [ ], roles ? null }: name: cfg: extraLayers:
    let
      where = "contribs.${name}.permissions";
      ids = builtins.attrNames cfg.capabilities;
      named = l:
        if builtins.isString l then
          cfg.profiles.${l} or (throw "${where}.profile: no layer `${l}` in profiles (have: ${lib.concatStringsSep ", " (builtins.attrNames cfg.profiles)})")
        else l;
      top = { inherit (cfg) rules unclassified; };
      layers = extraLayers ++ map named cfg.profile ++ lib.optional (top.rules != { } || top.unclassified != null) top;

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
      unclassified = lib.foldl' (acc: l: if l.unclassified != null then l.unclassified else acc) "allow" layers;

      ruleJson = id: r:
        let
          o = if builtins.isString r then { effect = r; via = null; ttl = null; approvers = null; selfApprove = null; } else r;
          at = "${where}.rules.${id}";
          askOnly = builtins.filter (f: o.${f} != null) [ "ttl" "approvers" "selfApprove" ];
          approvers = if o.approvers != null then o.approvers else if cfg.approvers != [ ] then cfg.approvers else defaultApprovers;
          undeclared = builtins.filter (a: roles != null && lib.hasPrefix "role:" a && !(builtins.elem (lib.removePrefix "role:" a) roles)) approvers;
          selfApprove = o.selfApprove != false;
          ttl = let m = builtins.match "([0-9]+)([smhd])" o.ttl; in lib.toInt (builtins.head m) * seconds.${builtins.elemAt m 1};
        in
        if o.effect != "ask" then
          (if askOnly != [ ] then throw "${at}: ${lib.concatStringsSep ", " askOnly} are for ask, not ${o.effect}"
           else if o.via == null then o.effect else { inherit (o) effect via; })
        else if undeclared != [ ] then throw "${at}: approver `${builtins.head undeclared}` is not a role in scooter.roles"
        else if !selfApprove && approvers == [ ] then throw "${at}: selfApprove = false needs approvers, or nobody could approve it"
        else lib.filterAttrs (_: v: v != null) {
          effect = "ask";
          inherit (o) via;
          ttl = if o.ttl == null then null else ttl;
          approvers = if approvers == [ ] then null else approvers;
          selfApprove = if selfApprove then null else false;
        };
      folded = lib.foldl' (acc: l: acc // expand l) { } layers;
      asks = id: builtins.isAttrs (folded.${id} or null) && folded.${id}.effect == "ask";
    in
    # A catalog with no layer in force changes nothing, so the broker skips it.
    if layers == [ ] then null
    else {
      capabilities = lib.mapAttrs (id: c: { match = map prune c.match; }
        // lib.optionalAttrs (c.tools != [ ]) { inherit (c) tools; }
        # The approval card says what is being asked for.
        // lib.optionalAttrs (asks id && c.description != "") { inherit (c) description; }) cfg.capabilities;
      rules = folded;
      inherit unclassified;
    };
  render = renderWith { };
}
