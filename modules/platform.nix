# Platform manifests: the long-lived deployment of the agent-host, its RBAC, the
# UI, the ingress, and the services the other modules contribute. The
# agent-sandbox controller and CRDs are installed separately, and per-conversation
# Sandboxes are created at runtime by the agent-host (see modules/conversation.nix).

{ kubenix, config, options, lib, buildPkgs, ... }:

let
  cfg = config.scooter;
  gitIdentityGuard = import ./git-identity-env-guard.nix { inherit lib; };

  # A cpu or memory quantity as a number in its smallest unit (millicores, bytes), or
  # null when it is not a form the agent-host accepts.
  quantity = kind: q:
    let
      cpu = builtins.match "([0-9]+)(m?)" q;
      mem = builtins.match "([0-9]+)(Ki|Mi|Gi|Ti|Pi|Ei|K|M|G|T|P|E)?" q;
      scale = {
        "" = 1; K = 1000; M = 1000000; G = 1000000000; T = 1000000000000;
        P = 1000000000000000; E = 1000000000000000000;
        Ki = 1024; Mi = 1048576; Gi = 1073741824; Ti = 1099511627776;
        Pi = 1125899906842624; Ei = 1152921504606846976;
      };
    in
    if kind == "cpu" then
      (if cpu == null then null else lib.toInt (lib.elemAt cpu 0) * (if lib.elemAt cpu 1 == "m" then 1 else 1000))
    else if mem == null then null
    else lib.toInt (lib.elemAt mem 0) * scale.${if lib.elemAt mem 1 == null then "" else lib.elemAt mem 1};

  # A preset's explicit requests, each checked against its limit. A `throw` rather than
  # an assertion, because kubenix's module system has no `assertions` option.
  presetRequests = name: preset:
    lib.mapAttrs (kind: req:
      let r = quantity kind req; l = quantity kind preset.${kind};
      in if r == null || l == null then
        throw "scooter.workspace.sizes.${name}: ${kind} \"${preset.${kind}}\" and requests.${kind} \"${req}\" must be valid ${kind} quantities."
      else if r > l then
        throw "scooter.workspace.sizes.${name}: requests.${kind} \"${req}\" is above ${kind} \"${preset.${kind}}\"; k8s rejects a request above its limit."
      else req)
    (lib.filterAttrs (_: v: v != null) preset.requests);

  # A preset as a k8s resources block: cpu and memory are the limits, and each request
  # defaults to its limit. A GPU renders under its extended-resource name on both
  # sides, since k8s rejects a GPU request that differs from its limit.
  presetResources = name: preset:
    let
      gpu = lib.optionalAttrs (preset.gpu != null) { ${cfg.workspace.gpuResource} = toString preset.gpu; };
      limits = { inherit (preset) cpu memory; } // gpu;
    in { inherit limits; requests = limits // presetRequests name preset; };

  # Every contrib's declaration and deployment half, imported whether or not it is
  # enabled, since `enable` only gates what ships.
  contribDecls = lib.filter (p: lib.hasSuffix "/contrib.nix" (toString p))
    (import ../contrib/all-modules.nix).imports;
  contribModules = [ ../contrib/all-modules.nix ]
    ++ lib.filter builtins.pathExists
      (map (p: builtins.dirOf p + "/deployment.nix") contribDecls);

  # Configuring an unshipped contrib fails the render, where a deployer-set field is
  # one outside the shared spec that differs from a registry-only eval (spec fields
  # such as src, ui and skills are not caught).
  specFields = lib.attrNames (lib.evalModules {
    specialArgs = { inherit lib; name = "schema"; };
    modules = [ ../contrib/submodule.nix ];
  }).options;
  # Baseline: the registry with no deployment config.
  bare = lib.evalModules {
    specialArgs = { inherit lib; };
    modules = [ ../contrib/all-modules.nix ];
  };
  bareContribs = bare.config.contribs;
  # Read-only options aren't deployer-set; functions never compare equal.
  readOnlyFields = n: lib.attrNames (lib.filterAttrs (_: o: o.readOnly or false)
    bare.options.contribs.valueMeta.attrs.${n}.configuration.options);
  # tryEval both sides: a defaultless option throws when read.
  fieldVal = tree: n: f:
    let r = builtins.tryEval (builtins.deepSeq (tree.${n}.${f} or null) (tree.${n}.${f} or null));
    in if r.success then { ok = r.value; } else null;
  # name -> the deployment options a deployer actually set on it. Only the registry's own
  # fields: one a preset adds to every contrib (scooter-local's `local`) has no baseline.
  deployerSet = n: lib.filter (f: fieldVal config.contribs n f != fieldVal bareContribs n f)
    (lib.subtractLists (specFields ++ readOnlyFields n)
      (lib.intersectLists (lib.attrNames (bareContribs.${n} or { })) (lib.attrNames config.contribs.${n})));
  # Only in-tree contribs have a baseline; one a deployment imports itself is skipped.
  unshippedConfigured = lib.filter (n: bareContribs ? ${n} && deployerSet n != [ ])
    (lib.attrNames (lib.filterAttrs (_: c: !c.enable) config.contribs));
  # A `throw` forced from the same leaf as `legacyRoot`, for the same reasons.
  shipGate = v:
    if unshippedConfigured == [ ] then v
    else throw ''
      This config sets options for contribs this build does not ship:

      ${lib.concatMapStringsSep "\n      " (n:
        "${n}: ${lib.concatMapStringsSep ", " (f: "contribs.${n}.${f}") (deployerSet n)}")
        unshippedConfigured}

      Each has `contribs.<name>.enable = false`, so no image contains it and the
      options above would render into a deployment that cannot serve them.

      Either drop the config, or ship the contrib by layering a module that enables it
      (`contribs.<name>.enable = lib.mkForce true`) onto the same eval — the shape
      `contrib/default.nix`'s `withModules` and the workspace checks already use.
    '';

  # Prints renamed-option warnings (mkRenamedOptionModule) from the same leaf.
  showWarnings = v: lib.foldr (w: lib.warn w) v config.warnings;

  # Guard for the removed `agentSandbox.*` root, forced from the namespace name
  # every render produces (a `throw`, since kubenix has no `assertions` option).
  legacyRoot = v:
    if !options.agentSandbox.isDefined then v
    else throw ''
      This config defines `agentSandbox.*` (in ${lib.concatStringsSep ", " options.agentSandbox.files}),
      which no longer exists: the platform's option root is now `scooter.*` (#710).

      It is a prefix swap and nothing else moved — `agentSandbox.broker.enable`
      is `scooter.broker.enable`, `agentSandbox.sandboxPod.extraEnv` is
      `scooter.workspace.pod.extraEnv`. The old name read as if the platform were a
      property of the agent's workspace, when the workspace pod is one child among
      the services.
    '';
  # Workspace SYS_ADMIN must be user-namespaced unless explicitly waived.
  sandboxConfinement = v:
    if !cfg.workspace.userNamespace && !cfg.workspace.allowUnconfined then throw ''
      scooter.workspace.userNamespace is off, so every workspace pod would hold CAP_SYS_ADMIN
      in the HOST user namespace: effectively root on the node.

      Turn it back on (Kubernetes >= 1.33, a user-namespace-capable runtime, and
      scooter.workspace.runtimeClass, e.g. "crun"). On a single-user machine that cannot,
      set scooter.workspace.allowUnconfined = true to accept the risk.
    ''
    else if cfg.workspace.userNamespace && cfg.workspace.runtimeClass == null then throw ''
      scooter.workspace.userNamespace needs scooter.workspace.runtimeClass: under plain runc a
      user-namespaced workspace's systemd gets no writable cgroup and never boots.

      Set it to a cgroup-delegating runtime on the cluster (e.g. "crun"; see
      `kubectl get runtimeclass`). On a single-user machine without one, set
      scooter.workspace.userNamespace = false and scooter.workspace.allowUnconfined = true.
    ''
    else v;
  # The ingress targets the UI when it is deployed (it proxies the API on the same
  # origin), else the agent-host directly.
  ingressBackend = if cfg.ui.enable then "ui" else "agent-host";

  # A workspace holding this audience could pass as agent-host's caller.
  callerTokenAudience =
    if builtins.elem "scooter-agent-host-caller" cfg.deployTools.tokenAudiences then
      throw "scooter.deployTools.tokenAudiences must not contain scooter-agent-host-caller: every workspace would get a token for agent-host's caller check."
    else "scooter-agent-host-caller";

  # The /agui request body limit scooter.uploads implies ("144m" for the defaults).
  uploadMaxBody = import ./upload-max-body.nix { inherit (cfg.uploads) maxFileBytes maxFilesPerMessage; };

  # The enabled contribs' workspace-pod parts as a manifest overlay spliced into the
  # Sandbox CR the agent-host creates; empty when nothing contributes.
  contribPodOverlay = lib.optionalAttrs
    (cfg.workspace.pod.extraEnv != [ ] || cfg.workspace.pod.extraVolumes != [ ] || cfg.workspace.pod.extraVolumeMounts != [ ])
    {
      spec.podTemplate.spec = {
        # `sandbox` is the container the overlay's strategic merge keys on.
        containers = [{
          name = "sandbox";
          env = cfg.workspace.pod.extraEnv;
          volumeMounts = cfg.workspace.pod.extraVolumeMounts;
        }];
        volumes = cfg.workspace.pod.extraVolumes;
      };
    };
  # One ConfigMap carries both halves, so it renders when either is non-empty.
  overlayCmNeeded = cfg.deployTools.workspaceManifestOverlay != { } || contribPodOverlay != { };

  # --- Model catalog: fold availableModels (provider -> model id -> opts) into the list
  # the agent-host reads as AGENT_MODELS_JSON, where a model offered by two providers is
  # listed under both.
  providerNames = lib.attrNames cfg.agent.availableModels;
  # id -> the providers offering it.
  providersOf = id: lib.filter (p: cfg.agent.availableModels.${p} ? ${id}) providerNames;
  maxOf = xs: lib.foldl' lib.max (lib.head xs) xs;
  # provider -> its highest-priority model ids; the agent-host samples among ties.
  providerTop = p:
    let group = cfg.agent.availableModels.${p};
        best = if group == { } then 0 else maxOf (lib.mapAttrsToList (_: m: m.priority) group);
    in lib.attrNames (lib.filterAttrs (_: m: m.priority == best) group);
  # provider -> one representative default, for provider-less contexts.
  providerDefaults = lib.mapAttrs (_: lib.head)
    (lib.filterAttrs (_: v: v != [ ]) (lib.genAttrs providerNames providerTop));
  # A model's rank under each provider offering it.
  prioritiesOf = id: lib.genAttrs (providersOf id) (p: cfg.agent.availableModels.${p}.${id}.priority);
  providerModelIds = lib.unique
    (lib.concatMap (p: lib.attrNames cfg.agent.availableModels.${p}) providerNames);
  # The global default for provider-less contexts: the goose group's top model, else the
  # deprecated agent.model, else the highest-priority model anywhere.
  defaultModelId =
    if providerDefaults ? goose then providerDefaults.goose
    else if cfg.agent.model != null then cfg.agent.model
    else if providerModelIds != [ ] then
      let rank = id: maxOf (lib.attrValues (prioritiesOf id));
      in lib.head (lib.sort (a: b: rank a > rank b) providerModelIds)
    else null;
  modelIds = lib.unique (
    providerModelIds
    ++ lib.optional (cfg.agent.model != null && !(lib.elem cfg.agent.model providerModelIds)) cfg.agent.model
  );
  # The catalog's `fast` model (at most one), else the default: what system tasks run on.
  fastModelId =
    let flagged = lib.unique (lib.concatMap
      (p: lib.attrNames (lib.filterAttrs (_: m: m.fast) cfg.agent.availableModels.${p})) providerNames);
    in if flagged == [ ] then defaultModelId
    else if lib.length flagged == 1 then lib.head flagged
    else throw "scooter.agent.availableModels flags ${lib.concatStringsSep ", " flagged} as `fast`; flag at most one.";
  # A model's hint: the first provider group defining one.
  hintOf = id:
    let hints = lib.filter (h: h != "")
      (map (p: cfg.agent.availableModels.${p}.${id}.hint or "") (providersOf id));
    in if hints != [ ] then lib.head hints else "";
  # A model's context window: the first provider group declaring one.
  contextLimitOf = id:
    let limits = lib.filter (l: l != null)
      (map (p: cfg.agent.availableModels.${p}.${id}.contextLimit or null) (providersOf id));
    in if limits != [ ] then lib.head limits else null;
  modelsJson = builtins.toJSON (map (id: {
    inherit id;
    hint = hintOf id;
    default = id == defaultModelId;
    # A model from the deprecated flat `agent.model` is offered by every provider.
    providers = providersOf id;
    # The providers ranking this model highest (tied models share a provider).
    defaultFor = lib.filter (p: lib.elem id (providerTop p)) (providersOf id);
    # The rank on providers that list none; the global default leads.
    priority = lib.foldl' lib.max (if id == defaultModelId then 100 else 0) (lib.attrValues (prioritiesOf id));
    priorities = prioritiesOf id;
  } // lib.optionalAttrs (contextLimitOf id != null) { contextLimit = contextLimitOf id; }) modelIds);
  hasModels = modelIds != [ ];

  # The same list agent-host reserves (BUILTIN_THEME_IDS).
  uiBuiltinThemes = lib.importJSON ../services/agent-host/src/theme/builtin-themes.json;
  uiDefaultTheme = let id = cfg.ui.defaultTheme; in
    if builtins.elem id uiBuiltinThemes || cfg.ui.themes ? ${id} then id
    else throw "scooter.ui.defaultTheme is \"${id}\", which is neither a built-in (${lib.concatStringsSep ", " uiBuiltinThemes}) nor a key of scooter.ui.themes (${lib.concatStringsSep ", " (lib.attrNames cfg.ui.themes)}).";

  # scooter.agent.acpAgents as ACP_AGENTS_JSON, Secret files under acpSecretDir.
  acpSecretDir = name: "/var/run/secrets/acp-agents/${name}";
  acpFileKey = role: rel: "${role}-${lib.replaceStrings [ "/" ] [ "__" ] rel}";
  acpFileJson = name: role: rel: f:
    if (f.text == null) == (f.secret == null) then
      throw "scooter.agent.acpAgents.${name}.home.${role}.\"${rel}\" must set exactly one of `text` and `secret`."
    else if f.text != null then { content = f.text; }
    else { path = "${acpSecretDir name}/${acpFileKey role rel}"; };
  acpAgentJson = name: a: {
    inherit (a) command args env;
    modelTag = name;
  } // lib.optionalAttrs (a.home != null) {
    home = {
      inherit (a.home) env userFiles;
      files = lib.mapAttrs (acpFileJson name "files") a.home.files;
      sharedFiles = lib.mapAttrs (acpFileJson name "sharedFiles") a.home.sharedFiles;
    } // lib.filterAttrs (_: v: v != null) { inherit (a.home) entryDelimiter promptFile skillsDir; };
  } // lib.optionalAttrs (a.preflight != null) { preflight = { inherit (a.preflight) command args; }; };
  acpAgentsJson = builtins.toJSON (lib.mapAttrs (name: a:
    lib.warnIf (!(cfg.agent.availableModels ? ${name}))
      "scooter.agent.acpAgents.${name} has no models under scooter.agent.availableModels.${name}, so no conversation can run on it."
      (acpAgentJson name a)) cfg.agent.acpAgents);
  # One projected volume per agent for its Secret files.
  acpSecretSources = name: a:
    lib.optionals (a.home != null) (lib.concatLists (lib.mapAttrsToList (role: files:
      lib.mapAttrsToList (rel: f: { secret = { name = f.secret.secret; items = [{ inherit (f.secret) key; path = acpFileKey role rel; }]; }; })
        (lib.filterAttrs (_: f: f.secret != null) files))
      { inherit (a.home) files sharedFiles; }));
  acpSecretVolumes = lib.filterAttrs (_: s: s != [ ]) (lib.mapAttrs acpSecretSources cfg.agent.acpAgents);

  # agent.env is set on the agent-host and, with agent.envPassthrough, forwarded to goose;
  # a name the platform already sets would be silently shadowed by k8s, so it throws.
  agentEnvNames = lib.attrNames cfg.agent.env ++ lib.attrNames cfg.agent.secretEnv;
  agentPassthrough = lib.unique (cfg.agent.envPassthrough ++ agentEnvNames);
  withAgentEnv = base:
    let
      clashes = lib.filter (n: builtins.any (e: e.name == n) base) agentEnvNames;
      both = lib.attrNames (builtins.intersectAttrs cfg.agent.env cfg.agent.secretEnv);
    in
    if clashes != [ ] then
      throw "scooter.agent.env sets ${lib.concatStringsSep ", " clashes}, which the platform already sets on the agent-host; use the dedicated option instead."
    else if both != [ ] then
      throw "scooter.agent.env and scooter.agent.secretEnv both set ${lib.concatStringsSep ", " both}; a name takes one source."
    else
      base
      ++ lib.mapAttrsToList (name: value: { inherit name value; }) cfg.agent.env
      ++ lib.mapAttrsToList (name: ref: {
        inherit name;
        valueFrom.secretKeyRef = { name = ref.secret; inherit (ref) key; };
      }) cfg.agent.secretEnv
      ++ lib.optional (agentPassthrough != [ ])
        { name = "AGENT_ENV_PASSTHROUGH"; value = lib.concatStringsSep "," agentPassthrough; };

  # Execs the custom agent, dropping the goose args agent-host appends.
  agentCommand = let c = cfg.agent.command; in
    buildPkgs.writeShellScriptBin "scooter-agent-command" ''
      exec ${lib.escapeShellArg (if lib.isDerivation c.program then lib.getExe c.program else c.program)} ${lib.escapeShellArgs c.args}
    '';

  # Contrib skills read off `config.contribs` and gated on each contrib's `enable`, so
  # an unshipped contrib's skill never documents a route no image serves; deployment
  # `skills` win on a filename collision.
  contribSkills = lib.mapAttrs (_: c: c.skills)
    (lib.filterAttrs (_: c: c.enable && c.skills != { }) config.contribs);

  # The contribs that raise human approvals and how the agent-host reaches their verbs.
  approvalContribsJson =
    if cfg.approvals == { } then null else builtins.toJSON cfg.approvals;

  # The agent tools enabled contribs make wait on the user (tool -> request kind),
  # read by the Claude provider's PreToolUse hook.
  blockingTools = import ../contrib/blocking-tools.nix { inherit lib; }
    (lib.filterAttrs (_: c: c.enable) config.contribs);

  # Tools whose disclosing results history keeps only a reference of.
  sensitiveTools = lib.sort lib.lessThan (lib.unique (lib.concatMap (c: c.agent.sensitiveTools)
    (lib.attrValues (lib.filterAttrs (_: c: c.enable) config.contribs))));

  # Kinds only the broker may raise: it checks `requires`.
  gatedCardKinds = builtins.attrNames (import ../contrib/card-requires.nix { inherit lib; } config.contribs);
  # The notification topics enabled contribs publish, for TOPICS_JSON.
  contribTopics = import ../contrib/topics.nix { inherit lib; }
    (lib.filterAttrs (_: c: c.enable) config.contribs);

  # Deployment hooks plus enabled contribs' (`<contrib>.<id>`), for AGENT_HOOKS_JSON.
  agentHooks =
    let
      row = id: h: {
        inherit id;
        inherit (h) event matcher command failClosed userCanDisable description;
        timeoutSec = h.timeout;
      } // lib.optionalAttrs (h.when != null) { inherit (h) when; };
      enabledRows = prefix: hooks:
        lib.mapAttrsToList (id: row "${prefix}${id}") (lib.filterAttrs (_: h: h.enable) hooks);
    in
    enabledRows "" cfg.agent.hooks
    ++ lib.concatLists (lib.mapAttrsToList (name: c: enabledRows "${name}." c.agent.hooks)
      (lib.filterAttrs (_: c: c.enable) config.contribs));

  # Deployment skill providers plus enabled contribs', for SKILL_PROVIDERS_JSON.
  skillProviders =
    let
      row = id: p:
        if p.command == null && p.broker == null then
          throw "skill provider ${id}: set `command` or `broker`"
        else {
          inherit id;
          inherit (p) description;
          timeoutSec = p.timeout;
          waitSec = if p.wait == null then p.timeout else p.wait;
        }
        // lib.optionalAttrs (p.command != null) { inherit (p) command; }
        // lib.optionalAttrs (p.broker != null) { brokerPath = p.broker; };
      enabledRows = prefix: ps:
        lib.mapAttrsToList (id: row "${prefix}${id}") (lib.filterAttrs (_: p: p.enable) ps);
    in
    enabledRows "" cfg.agent.skillProviders
    ++ lib.concatLists (lib.mapAttrsToList (name: c: enabledRows "${name}." c.agent.skillProviders)
      (lib.filterAttrs (_: c: c.enable) config.contribs));

  # Each enabled contrib's resourceType spellings -> the stored one.
  linkTypeAliases = lib.mapAttrs (_: c: c.links.typeAliases)
    (lib.filterAttrs (_: c: c.enable && c.links.typeAliases != { }) config.contribs);

  # The UI's contrib manifest from THIS deployment's enabled contribs, mounted over
  # the image's built-in one (services/ui/image/nginx.nix). The image is built with its
  # repo's contrib list, so without this a contrib the deployment left off would still
  # show its settings tab, tool cards and source rows, and its tab would 404.
  uiContribData = import ../contrib/ui-manifest-data.nix { inherit lib; }
    (lib.filterAttrs (_: c: c.enable) config.contribs);
  uiContribManifest = builtins.toJSON uiContribData;

  # Without the UI's nginx to proxy them, contribs' public paths route at the Ingress.
  ingressBrokerPaths = lib.optionals (!cfg.ui.enable && cfg.broker.enable)
    (map (path: {
      inherit path;
      pathType = "Prefix";
      backend.service = { name = "agent-broker"; port.number = 8080; };
    }) uiContribData.brokerPublicPaths);

  # The contribs whose settings tab, panel or view opened the /contrib-api relay (`api = true`),
  # and where the agent-host reaches their broker routes. Read off the declarations, so a
  # disabled contrib contributes no row and its relay answers 404.
  contribUserApi = lib.mapAttrs (name: _: { brokerPrefix = "/${name}"; })
    (lib.filterAttrs (_: c: c.enable && c.ui.enable
      && (lib.any (t: t.api) c.ui.settingsTabs || (c.ui.panel != null && c.ui.panel.api) || (c.ui.sidebar != null && c.ui.sidebar.api)
        || (c.ui.threadHeader != null && c.ui.threadHeader.api)
        || lib.any (v: v.api) (lib.attrValues c.ui.views))) config.contribs);
  # The contribs whose broker half hears when a conversation waits on the user, and
  # the route the agent-host posts each pending interrupt to.
  awaitingInputNotify = lib.mapAttrs (name: _: { path = "/${name}/awaiting-input"; })
    (lib.filterAttrs (_: c: c.enable && c.services.broker.enable
      && c.services.broker.notifyAwaitingInput) config.contribs);
  # Skill DIRECTORIES ship SKILL.md to the agent as `<name>.md`, with a note naming
  # the workspace copy (modules/skills/workspace.nix) after the frontmatter,
  # since a skill resolves its scripts/ against "the directory it was loaded from"
  # and the agent-host's copy is not the one the agent's shell can run.
  withSandboxNote = name: text:
    let
      lines = lib.splitString "\n" text;
      note = "> In Scooter this skill's directory is `/etc/scooter/skills/${name}`, in your workspace. "
        + "Resolve its `scripts/` and `reference/` paths against that directory and run them with your shell.";
      # The index of the frontmatter's closing `---`, or null when there is none.
      close = if lines != [ ] && lib.head lines == "---"
        then lib.findFirst (i: lib.elemAt lines i == "---") null (lib.range 1 (lib.length lines - 1))
        else null;
    in
    if close == null then note + "\n\n" + text
    else lib.concatStringsSep "\n"
      (lib.take (close + 1) lines ++ [ "" note ] ++ lib.drop (close + 1) lines);
  dirSkills = lib.mapAttrs'
    (name: src: lib.nameValuePair "${name}.md" (withSandboxNote name (builtins.readFile "${src}/SKILL.md")))
    config.resolvedSkillDirs;
  # The directories an enabled contrib added are its own skills, gated like its files;
  # the ones the deployment declared always ship.
  contribDirNames = map (n: "${n}.md") (lib.concatMap (c: lib.attrNames c.skillDirs)
    (lib.attrValues (lib.filterAttrs (_: c: c.enable) config.contribs)));
  deploymentDirSkills = removeAttrs dirSkills contribDirNames;

  fileSkills = lib.mapAttrs (_: file: builtins.readFile file)
    (lib.concatMapAttrs (_: skills: skills) contribSkills);
  builtins' =
    let clash = lib.intersectLists (lib.attrNames fileSkills) (lib.attrNames dirSkills); in
    if clash != [ ] then throw "skills: ${lib.concatStringsSep ", " clash} is both a contrib skill file and a skill directory."
    else lib.optionalAttrs cfg.agent.builtinSkills (fileSkills // dirSkills) // deploymentDirSkills;
  allSkills = builtins' // cfg.agent.skills;

  # Spec-derived grants: readers get SELECT, writers read-write.
  tablesWhere = consumer: field: db: lib.attrNames (lib.filterAttrs
    (_t: rule: builtins.elem consumer rule.${field})
    (cfg.db.${db}.tables or { }));
  grantFor = consumer: db: {
    inherit db;
    tables = tablesWhere consumer "readers" db;
    writeTables = tablesWhere consumer "writers" db;
  };
in
{
  # ./testing.nix is absent on purpose (test-only overrides are opted into by a test
  # manifest), and the contribs arrive via `contribModules`, each declaring its own
  # `contribs.<name>` options and manifests with contrib/spec.nix as their schema.
  imports = [ kubenix.modules.k8s ./images.nix ./availability.nix ./scooter-packages.nix ./db-spec.nix ./postgres.nix ./db-migrate.nix ./schema-gate.nix ./contrib-db.nix ./contrib-env.nix ./contrib-tokenproxy.nix ./contrib-permissions.nix ./contrib-approvals.nix ./roles.nix ./broker.nix ./workspace-pod.nix ./workspace-volumes.nix ./workspace-renames.nix ./webhooks.nix ./byoc.nix ./scheduler.nix ./conversation-controller.nix ./warm-store-controller.nix ./network-policy.nix ./legacy-state-migration.nix ./event-backfill.nix ./skills ]
    ++ contribModules;

  # Declared only so a definition on the old root reaches `legacyRoot`'s message; no
  # `default`, because a default is injected as a definition and would make
  # `isDefined` true for every render.
  # Collects mkRenamedOptionModule deprecations; `showWarnings` prints them.
  options.warnings = lib.mkOption {
    type = lib.types.listOf lib.types.str;
    default = [ ];
    internal = true;
  };

  options.agentSandbox = lib.mkOption {
    type = lib.types.raw;
    internal = true;
    visible = false;
    description = "Removed — the platform's option root is `scooter.*` (#710).";
  };

  options.scooter = with lib; {
    namespace = mkOption {
      type = types.str;
      default = "scooter";
      description = "Namespace for the platform + workspaces.";
    };

    convTokenSecret = mkOption {
      type = types.str;
      default = "agent-conv-token-secret";
      description = ''
        Name of the Secret holding the HS256 signing key (key `secret`) for CONVERSATION
        TOKENS — the credential that says which conversation an MCP caller is acting for.
        The agent-host signs them and verifies them on its own endpoint; the broker
        verifies them on `/mcp`. ONE key shared by both services, so it is declared here
        rather than under either one.

        Create out-of-band, like `agent.remoteAgent.joinSecret`:
        kubectl create secret generic <name> --from-literal=secret=$(openssl rand -hex 32).

        WIRED UNCONDITIONALLY, and that is deliberate. The reference is a plain
        secretKeyRef with no `optional`, so a missing Secret fails container creation and
        the pod never starts. The alternative — treating an absent key as "no
        authentication" — is a configuration where any in-cluster caller can name any
        conversation and reach its workspace exec, and whose only symptom is that
        everything works. A pod that refuses to start is the better failure. Why: #700.
      '';
    };

    approvals = mkOption {
      default = { };
      example = literalExpression ''{ aws = { brokerPrefix = "/aws/aws"; pendingPath = "/aws/aws/pending"; }; }'';
      description = ''
        Contribs that raise human approvals -> where their verbs live on the broker.
        Rendered into APPROVAL_CONTRIBS_JSON for the agent-host, which relays a user's
        Approve/Deny there.

        Every enabled contrib with `approvals` set gets a row pointing at
        `/<name>/approvals`, where `scooter_broker_lib.approvals` mounts its routes.
        A contrib whose routes live elsewhere sets its own row from its DEPLOYMENT
        module, inside that module's `mkIf`, and it wins. Relaying an answer to a
        broker that never mounted the route would turn a security decision into a
        404 nobody sees.

        A verb's JSON answer may carry `agent_message`, contrib-rendered prose the
        agent-host prompts the agent with, since nothing else tells it the card was
        answered.

        The platform learns only how to REACH the contrib — never what is being
        approved. The prose a human reads is rendered by the contrib and arrives
        already-formed; the UI's half of the declaration (which option to grey) is
        build-time metadata and travels in the contrib manifest instead.
      '';
      type = types.attrsOf (types.submodule {
        options = {
          brokerPrefix = mkOption {
            type = types.str;
            example = "/aws/aws";
            description = ''
              Prefix the approval verbs hang off. The agent-host appends
              `/{requestId}/{optionId}` and `/{requestId}/can-approve`.

              Usually doubled (`/aws/aws`): the core mounts every provider under
              `/{provider.name}`, and a transport's own routes carry their own prefix.
              Spelled out rather than derived, because that second segment is the
              transport's choice, not a platform convention.
            '';
          };
          pendingPath = mkOption {
            type = types.nullOr types.str;
            default = null;
            example = "/aws/aws/pending";
            description = ''
              Where to list still-pending requests for a conversation
              (`?conversation_id=<shortId>`). The agent-host calls it after a revive to
              re-raise approvals a pod rollout dropped — the in-memory answer routing
              dies with the old pod, but the request is still pending in the broker,
              which is the source of truth.

              `null` means no re-raise: a user who had an Approve window open loses it
              silently on a rollout. Set it unless the requests are truly ephemeral.
            '';
          };
          inboxPath = mkOption {
            type = types.nullOr types.str;
            default = null;
            example = "/permissions/approvals/inbox";
            description = ''
              Where to list every pending request one person owns or may decide, across
              conversations (POST `{approver}`). The agent-host merges each contrib's list
              into the Needs attention page, so a named approver can answer a request in a
              private conversation they cannot open.

              `null` leaves the contrib's requests off that page; they still show in
              their conversation.
            '';
          };
          grantsPrefix = mkOption {
            type = types.nullOr types.str;
            default = null;
            example = "/aws/grants";
            description = ''
              Where this contrib's standing grants live (`scooter_broker_lib.grants`):
              the agent-host lists them at `<grantsPrefix>/list` for the Approvals tab
              and relays extend, pin, revive and revoke to `<grantsPrefix>/{id}/{verb}`.
              Deleting a conversation calls `<grantsPrefix>/revoke-conversation`.

              `null` means the contrib's approvals leave no grant behind.
            '';
          };
        };
      });
    };
    registryPrefix = mkOption {
      type = types.str;
      default = "ghcr.io/chadac-me/scooter/";
      example = "123456789012.dkr.ecr.us-east-1.amazonaws.com/myorg/";
      description = ''
        Registry/repository prefix prepended to the default image names
        (agent-host, agent-broker, agent-webhooks, agent-workspace-os). Defaults to
        the published ghcr images (the publish-images workflow pushes them there).
        Set to "" for bare local names (`agent-host:latest`) when images are
        side-loaded (kind/k3s e2e), or to an ECR/registry prefix (WITH trailing
        slash) for another cluster. Per-image options below override this entirely.

        For a REPRODUCIBLE pin, override the per-image options with the content tags
        from `nix build .#ghcr-image-refs` instead of the floating :latest below.
      '';
    };
    pullPolicy = mkOption {
      type = types.enum [ "Always" "IfNotPresent" "Never" ];
      default = "IfNotPresent";
      description = ''
        imagePullPolicy for the platform Deployments. IfNotPresent suits
        side-loaded kind/k3s images; Always suits a registry-backed cluster.
      '';
    };
    agentHostImage = mkOption {
      type = types.str;
      default = cfg.images.agent-host.ref.fullUrl;
      defaultText = literalExpression "config.scooter.images.agent-host.ref.fullUrl";
      description = "OCI ref of the agent-host image.";
    };
    workspace.image = mkOption {
      type = types.str;
      default = cfg.images.agent-workspace-os.ref.fullUrl;
      defaultText = literalExpression "config.scooter.images.agent-workspace-os.ref.fullUrl";
      description = "OCI ref of the generic Nix workspace image.";
    };
    workspace.runtimeClass = mkOption {
      type = types.nullOr types.str;
      default = null;
      example = "crun";
      description = ''
        RuntimeClass for the per-conversation workspace pod (the systemd-PID-1 image).
        A cgroup-delegating runtime (e.g. crun) gives the workspace's systemd a writable
        cgroup subtree in its OWN private cgroup namespace, so the workspace runs
        NON-privileged. Required by `workspace.userNamespace`, so evaluation fails when it
        is null unless `workspace.allowUnconfined` is set; an unconfined workspace under the
        cluster default runtime is privileged-equivalent, forces the HOST cgroup
        namespace and lets a booting workspace churn the host /kubepods.slice tree (node
        instability; on a workstation node, a host-session logout). Set to a runtime
        present on the cluster (`kubectl get runtimeclass`).
      '';
    };
    workspace.userNamespace = mkOption {
      type = types.bool;
      default = true;
      description = ''
        Run each workspace pod, and the warm-store seed Job, in its own Kubernetes user
        namespace (`hostUsers: false`) with an unmasked /proc (`procMount: Unmasked`).
        The workspace's root and its CAP_SYS_ADMIN then map to an unprivileged host uid,
        so systemd in the pod cannot act on the host, and the image turns on Nix's
        build sandbox (see `devEnvNix.autoBuildSandbox`). Needs Kubernetes >= 1.33,
        a runtime with user-namespace support (containerd >= 2.0 or CRI-O, with
        runc >= 1.2 or crun >= 1.9), and volumes on a filesystem that supports
        idmapped mounts (ext4, xfs, btrfs, tmpfs, overlayfs). It also needs
        `workspace.runtimeClass`, since plain runc gives a user-namespaced systemd no
        writable cgroup; evaluation fails without one. The agent-host refuses to start
        on a cluster older than 1.33. Turning this off needs `workspace.allowUnconfined`.
      '';
    };
    workspace.allowUnconfined = mkOption {
      type = types.bool;
      default = false;
      description = ''
        DANGEROUS. Allow workspace pods without a user namespace
        (`workspace.userNamespace = false`). The workspace's systemd needs CAP_SYS_ADMIN,
        which then applies to the HOST user namespace: any code in any conversation
        effectively has root on the node. Evaluation and agent-host startup both
        fail on an unconfined workspace unless this is set. Only for a single-user
        machine whose cluster cannot run user namespaces, such as k3d on a Docker
        that itself runs in a user namespace.
      '';
    };
    workspace.gpuResource = mkOption {
      type = types.str;
      default = "nvidia.com/gpu";
      example = "nvidia.com/gpu-all";
      description = ''
        Extended-resource name a preset's `gpu` count is requested under. The NVIDIA
        device plugin advertises `nvidia.com/gpu`; CDI-based plugins (e.g.
        generic-cdi-plugin on NixOS) advertise other names such as `nvidia.com/gpu-all`.
      '';
    };
    workspace.sizes = mkOption {
      type = types.attrsOf (types.submodule {
        options = {
          cpu = mkOption { type = types.str; description = "CPU limit, and the request unless `requests.cpu` is set, e.g. \"2\" or \"500m\"."; };
          memory = mkOption { type = types.str; description = "Memory limit, and the request unless `requests.memory` is set, e.g. \"4Gi\" or \"512Mi\"."; };
          requests = {
            cpu = mkOption {
              type = types.nullOr types.str;
              default = null;
              example = "500m";
              description = "CPU request at or below `cpu`; null = the same as `cpu`.";
            };
            memory = mkOption {
              type = types.nullOr types.str;
              default = null;
              example = "2Gi";
              description = ''
                Memory request at or below `memory`; null = the same as `memory`. A node
                short on memory evicts or OOM-kills pods using more than they requested,
                so lowering this risks the workspace more than lowering `requests.cpu`.
              '';
            };
          };
          gpu = mkOption {
            type = types.nullOr types.ints.unsigned;
            default = null;
            # k8s requires gpu request == limit, so one count renders on both sides.
            description = "Whole GPUs (requested as `workspace.gpuResource`) for this preset; null = none.";
          };
          hint = mkOption {
            type = types.str;
            default = "";
            example = "Parallel builds, large test runs.";
            description = ''
              Deployment guidance for when to pick this size, shown to the AGENT by
              show_workspace_resources and to the USER under the Sandbox tab's size
              picker (not inside the option labels — an <option> can't wrap, so a
              hint there truncates the cpu/memory numbers). Mirrors
              agent.availableModels.<id>.hint — both pick by workload rather than
              guessing at numbers. Empty = no hint.
            '';
          };
          default = mkOption {
            type = types.bool;
            default = false;
            description = ''
              Mark this preset as the size a new workspace comes up with. EXACTLY ONE
              preset must set it (see scooter.workspace.defaultSizeName), so the
              default lives beside the numbers it selects rather than in a separate
              option naming a key that has to be kept in sync.
            '';
          };
        };
      });
      # Only two presets ship, because every additional one is a claim about what the
      # cluster's nodes can schedule.
      default = {
        tiny = { cpu = "250m"; memory = "512Mi"; hint = "Chat and light edits."; };
        medium = { cpu = "2"; memory = "4Gi"; hint = "Builds and test suites."; default = true; };
      };
      example = {
        tiny = { cpu = "250m"; memory = "256Mi"; };
        small = { cpu = "1"; memory = "2Gi"; default = true; };
        medium = { cpu = "2"; memory = "4Gi"; };
        large = { cpu = "4"; memory = "16Gi"; };
        xlarge = { cpu = "8"; memory = "32Gi"; };
        gpu-small = { cpu = "4"; memory = "16Gi"; gpu = 1; };
        # Reserves one core, bursts to eight.
        burst = { cpu = "8"; memory = "16Gi"; requests.cpu = "1"; };
      };
      description = ''
        Named workspace size presets — a map of preset-name → {cpu, memory}. By
        default each preset sets BOTH requests and limits to the same value
        (Guaranteed QoS), so a workspace at that size is hard-capped and cannot burst
        into its neighbours' resources. The agent can request a preset by name (via
        set_workspace_resources), and the UI shows a dropdown.

        To overcommit, give a preset `requests.cpu` (or `requests.memory`) below its
        limit: an idle workspace then reserves only the request on its node, and a
        busy one bursts up to the limit when the node has room (Burstable QoS). A GPU
        always renders requests == limits, as k8s requires.

        The built-in table ships only `tiny` and `medium`, because every preset is a
        promise that the cluster can schedule that shape — which the platform can't
        make on a deployment's behalf. Bigger sizes and GPU sizes are opt-in: override
        the map to retune, add or remove presets (examples/kubenix-config.nix shows a
        fuller menu). NOTE that with the built-in table there is no size ABOVE the
        default, so a deployment whose agents do heavy builds should add one.

        Exactly one preset sets `default = true` — the size a new workspace comes up
        with. Set the map to { } to offer no presets at all (the UI then hides the
        picker and the platform default applies).
      '';
    };
    workspace.defaultSizeName = mkOption {
      type = types.nullOr types.str;
      internal = true;
      readOnly = true;
      # Derived from the preset marked `default`, so no second option can drift from the map.
      default =
        let
          flagged = lib.attrNames (lib.filterAttrs (_: p: p.default) cfg.workspace.sizes);
          names = lib.concatStringsSep ", " (lib.attrNames cfg.workspace.sizes);
        in
        # A `throw` rather than an assertion, because kubenix's module system has no
        # `assertions` option.
        if cfg.workspace.sizes == { } then null
        else if lib.length flagged == 1 then lib.head flagged
        else if flagged == [ ] then
          throw ''
            No preset in scooter.workspace.sizes sets `default = true`, so a new
            workspace has no size to come up with. Mark exactly one (have: ${names}).
          ''
        else
          throw ''
            ${toString (lib.length flagged)} presets in scooter.workspace.sizes set
            `default = true` (${lib.concatStringsSep ", " flagged}); exactly one may.
          '';
      description = ''
        The preset marked `default = true`, resolved from workspace.sizes; null when a
        deployment offers no presets. Read by the agent-host (WORKSPACE_DEFAULT_SIZE_NAME + WORKSPACE_RESOURCES)
        and by conversation.nix. Not settable —
        declare the default on the preset.
      '';
    };
    workspace.defaultPresetResources = mkOption {
      type = types.nullOr (types.attrsOf (types.attrsOf types.str));
      internal = true;
      readOnly = true;
      default =
        if cfg.workspace.defaultSizeName == null then null
        else presetResources cfg.workspace.defaultSizeName cfg.workspace.sizes.${cfg.workspace.defaultSizeName};
      description = ''
        The default preset as a k8s resources block, read by the agent-host
        (WORKSPACE_RESOURCES) and conversation.nix so both render it the same way.
      '';
    };
    # Generic deployment-parameterized tool injection: a deployment fills these with
    # its own .scooter tools and the token audiences and env they need.
    deployTools = {
      scooterConfigMap = mkOption {
        type = types.nullOr types.str;
        default = null;
        description = "A deployment's .scooter ConfigMap to mount at /etc/scooter/deployment.";
      };
      tokenAudiences = mkOption {
        type = types.listOf types.str;
        default = [ ];
        description = "Extra projected SA token audiences a deployment's tools need (mounted at /var/run/secrets/<aud>/token).";
      };
      env = mkOption {
        type = types.attrsOf types.str;
        default = { };
        example = {
          EXAMPLE_TOOL_URL = "http://example-tool.ns.svc:8080";
          # Multi-line values are fine (carried as JSON).
          NIX_CONFIG = "extra-substituters = http://cache/itops\nflake-registry = /etc/nix/registry.json";
        };
        description = ''
          Extra env vars a deployment's tools need, set on each workspace. Values may
          contain newlines, `;`, and `=` — they're carried to the pod as JSON
          (SCOOTER_ENV), so a multi-line NIX_CONFIG survives intact.
        '';
      };
      configFiles = mkOption {
        type = types.attrsOf types.lines;
        default = { };
        example = {
          "nix.conf" = ''
            extra-substituters = http://atticd.nix-cache.svc:8080/itops
            extra-trusted-public-keys = itops:AAAA…=
          '';
          "registry.json" = ''{"flakes":[],"version":2}'';
        };
        description = ''
          Config FILES to mount into every workspace, as a flat directory at
          `/etc/scooter/config/`. Keys are plain filenames (no slashes),
          values are file contents; files sit side-by-side so one can reference
          another by relative name (e.g. `import ./module.nix`).

          Use this — not `env` — for multi-line config a tool reads as a file (e.g.
          a nix.conf). ConfigMap data is mounted byte-for-byte by the kubelet, so it
          sidesteps the sandbox CRD controller's env-var newline corruption (a
          multi-line value passed via `env` arrives with literal `\n`). Mounted
          read-only.
        '';
      };
      workspaceManifestOverlay = mkOption {
        type = types.attrsOf types.anything;
        default = { };
        example = {
          spec.podTemplate.spec = {
            nodeSelector."scooter.io/pool" = "sandbox";
            tolerations = [{ key = "sandbox"; operator = "Exists"; effect = "NoSchedule"; }];
            containers = [{
              name = "sandbox"; # strategic-merge by name onto Scooter's container
              env = [{ name = "MY_TOOL_URL"; value = "http://tool.ns.svc:8080"; }];
            }];
          };
        };
        description = ''
          A recursive PATCH deep-merged on top of the generated per-conversation
          Sandbox manifest — so a deployment can change the pod manifest (nodeSelector,
          tolerations, extra env/volumes, annotations, resources, …) WITHOUT patching
          Scooter's code. Rendered to the ConfigMap `sandbox-manifest-overlay` (one key
          `overlay.yaml`) and read by the agent-host at conversation-create time.

          Merge semantics (see services/agent-host/src/session/workspaceOverlay.ts): dicts merge
          deep; scalars replace; LISTS strategic-merge by `name` (an env/volume/mount
          with a matching `name` is patched, others appended) — so you patch one
          container's env by restating just `{ name = "sandbox"; env = [ … ]; }`.

          The overlay may touch ANY path, but Scooter RE-ASSERTS a protected set after
          merge (serviceAccountName, the broker-token volume/mount, volumeClaimTemplates,
          and the CONVERSATION_ID / BROKER_* identity env), so a bad overlay can't detach
          a conversation from its identity, auth, or storage.

          GIT_AUTHOR_* / GIT_COMMITTER_* in a container's env are rejected: they
          would override the commit identity the workspace reads from the broker.
        '';
        apply = overlay:
          let containers = overlay.spec.podTemplate.spec.containers or [ ];
          in builtins.deepSeq
            (map (c: gitIdentityGuard "scooter.deployTools.workspaceManifestOverlay" (c.env or [ ])) containers)
            overlay;
      };
    };
    uiImage = mkOption {
      type = types.str;
      default = cfg.images.agent-ui.ref.fullUrl;
      defaultText = literalExpression "config.scooter.images.agent-ui.ref.fullUrl";
      description = "OCI ref of the UI image (nginx + static build + API proxy).";
    };
    ui.enable = mkOption {
      type = types.bool;
      default = true;
      description = ''
        Deploy the conversation UI (nginx serving the assistant-ui build and
        proxying /agui + /sessions + the management API to the agent-host).
        When enabled, the ingress targets the UI (which proxies the API);
        when disabled, the ingress targets the agent-host directly.
      '';
    };
    ui.themes = mkOption {
      type = types.attrsOf (types.either types.path types.attrs);
      default = { };
      example = literalExpression ''
        {
          nord = ./themes/nord.json;
          high-contrast = {
            name = "High contrast";
            variants = [{ appearance = "dark"; tokens = { background = "#000000"; foreground = "#ffffff"; brand = "#ffd700"; }; }];
          };
        }
      '';
      description = ''
        UI color themes offered in Settings → Appearance next to the built-in `scooter`
        and `warm-paper-dark` themes, keyed by id (a lowercase slug). Each is a JSON file (a path, read at eval
        time) or an attrset of the same shape: `name`, and `variants`, one per appearance
        (one for a single theme, or one `light` and one `dark`), each with `appearance`
        and `tokens`, a map from CSS token names without the `--` (`background`,
        `foreground`, `brand`, `muted-foreground`, `chart-1`, `sidebar`, …) to CSS colors.
        Tokens a theme leaves out come from the built-in theme.

        Rendered to the `agent-ui-themes` ConfigMap, which agent-host re-reads on each
        request, so editing it changes the themes on the next page load without a restart.
        An invalid theme is skipped with a warning in agent-host's log.
      '';
    };
    ui.defaultTheme = mkOption {
      type = types.str;
      default = "scooter";
      example = "acme";
      description = ''
        The theme users see until they pick one in Settings → Appearance: a built-in
        (`scooter`, or `warm-paper-dark`, a dark-only Warm Paper) or a key of `ui.themes`,
        for branding. Users who haven't picked follow
        it when it changes; a user who picks a theme, this one included, keeps it.

        Rendered into the `agent-ui-themes` ConfigMap, so changing it applies on the next
        page load without a restart. If the theme it names fails validation, users get
        the built-in.
      '';
    };
    replicas = mkOption {
      type = types.int;
      default = 1;
      description = "agent-host replicas (one host pod runs many goose sessions).";
    };
    statelessReplicas = mkOption {
      type = types.int;
      default = 2;
      description = ''
        Replica count for the STATELESS platform services — the broker, scheduler,
        webhooks, and UI. Defaults to 2 so a node drain / consolidation can't take a
        whole service down (one replica stays up while the other reschedules). These
        are safe to scale: state lives in the shared Postgres; the scheduler claims due
        tasks atomically (FOR UPDATE SKIP LOCKED, no double-fire); the broker's only
        in-memory state is a short-lived STS-credential cache that re-vends on a miss.
        NOT applied to agent-host (per-conversation, single-replica via `replicas` + a
        RWO state PVC) or openfga (its own store).
      '';
    };
    # Internal: set by modules/testing.nix, never by a deploy config.
    workspace.resources = mkOption {
      type = types.nullOr types.attrs;
      default = null;
      description = ''
        Resource requests/limits for each conversation's workspace pod, as
        {requests = {cpu, memory}; limits = {cpu, memory};}. null = the agent-host
        default (Guaranteed QoS, 2 cpu / 4Gi — reserves the full amount per workspace).
        Set smaller values on constrained clusters (CI runners) where reserving
        2 whole CPUs per workspace makes a second concurrent workspace unschedulable.
      '';
    };

    fakeAgent = mkOption {
      type = types.bool;
      default = false;
      description = "Run the dummy ACP agent (GOOSE_BIN=fake) — for cluster e2e.";
    };

    serviceAccountRoleArn = mkOption {
      type = types.nullOr types.str;
      default = null;
      example = "arn:aws:iam::123456789012:role/agent-host";
      description = ''
        IRSA role ARN annotated onto the agent-host ServiceAccount
        (eks.amazonaws.com/role-arn). The role's trust policy must allow
        system:serviceaccount:<namespace>:agent-host. Used for Bedrock auth.
      '';
    };

    agent = {
      hooks = mkOption {
        type = types.attrsOf (types.submodule (import ../contrib/hook-module.nix { inherit lib; }));
        default = { };
        example = literalExpression ''
          {
            no-force-push = {
              event = "PreToolUse";
              matcher = "Bash|Shell";
              command = '''
                jq -e '.tool_input.command | test("push.*--force")' >/dev/null || exit 0
                echo "Force-pushing is not allowed here." >&2; exit 2
              ''';
            };
          }
        '';
        description = ''
          Conversation hooks, keyed by id: bash scripts run in each conversation's workspace
          at fixed points in a turn, speaking Claude Code's hook protocol. A contrib adds its
          own under `contribs.<name>.agent.hooks` (ids `<name>.<id>`).
        '';
      };

      skillProviders = mkOption {
        type = types.attrsOf (types.submodule (import ../contrib/skill-provider-module.nix { inherit lib; }));
        default = { };
        example = literalExpression ''
          { team-skills.command = "cat /etc/team-skills.json"; }
        '';
        description = ''
          Skill providers, keyed by id: bash scripts run in each conversation's workspace
          before every agent run, each printing skills to offer next to the deployment's
          and the user's own. A contrib adds its own under
          `contribs.<name>.agent.skillProviders` (ids `<name>.<id>`).
        '';
      };

      maxStopBlocks = mkOption {
        type = types.ints.positive;
        default = 3;
        description = ''
          How many times Stop hooks may send the agent back to work in one turn before it
          is allowed to stop anyway, so a hook and an agent that disagree cannot loop.
        '';
      };

      provider = mkOption {
        type = types.str;
        default = "aws_bedrock";
        description = ''
          GOOSE_PROVIDER for the real agent (e.g. aws_bedrock, anthropic, ollama,
          github_copilot), or `claude-code` for the in-cluster Claude Agent SDK. A goose
          provider's credential goes in `secretEnv` (e.g. ANTHROPIC_API_KEY, or
          GITHUB_COPILOT_TOKEN for github_copilot); its models are listed under the
          `goose` group of `availableModels`, except github_copilot's under `copilot`.
        '';
      };
      model = mkOption {
        type = types.nullOr types.str;
        default = null;
        description = ''
          DEPRECATED — use `availableModels.<provider>.<id>.priority` instead. When set,
          it's added to the offered set (back-compat for existing deploys) and, unless
          the `goose` provider marks its own default, becomes the global default —
          taking precedence over any OTHER provider's `default` marking. For Bedrock,
          the cross-region inference-profile id.
        '';
      };

      availableModels = mkOption {
        type = types.attrsOf (types.attrsOf (types.submodule ({ config, ... }: {
          options = {
            default = mkOption {
              type = types.bool;
              default = false;
              description = "Shorthand for `priority = 100`.";
            };
            priority = mkOption {
              type = types.int;
              default = if config.default then 100 else 0;
              defaultText = literalExpression "if default then 100 else 0";
              description = ''
                Rank among this provider's models for a conversation that has not picked
                one: the highest-priority model the serving provider offers is used, and
                tied models are sampled per conversation.
              '';
            };
            fast = mkOption {
              type = types.bool;
              default = false;
              description = ''
                The model background work runs on: a system task's conversations use it
                unless the task sets `model`. At most one across the catalog; with none
                flagged they use the default model.
              '';
            };
            hint = mkOption {
              type = types.str;
              default = "";
              example = "Fast + cheap — simple edits, config/CI fixes.";
              description = ''
                Deployment guidance shown to the agent by the `list_models` MCP
                tool, steering when to pick this model (e.g. fast/cheap vs
                slow/powerful). Empty = no hint.
              '';
            };
            contextLimit = mkOption {
              type = types.nullOr types.ints.positive;
              default = null;
              example = 1000000;
              description = ''
                The model's context window in tokens, passed to goose as
                GOOSE_CONTEXT_LIMIT for conversations on this model. Set it when
                goose's built-in model table does not know the id (it then assumes
                128000, which compacts early and makes the agent think it is out of
                context). null = goose's own table. A global GOOSE_CONTEXT_LIMIT in
                `agent.env` takes precedence over this.
              '';
            };
          };
        })));
        default = { };
        example = literalExpression ''
          {
            goose = {
              "us.anthropic.claude-sonnet-4-6" = { default = true; hint = "Fast + cheap."; };
              "us.anthropic.claude-opus-4-8" = { hint = "Slow + powerful."; };
            };
            byoc."claude-sonnet-4-5" = { default = true; hint = "The user's own subscription."; };
            claude-code."claude-sonnet-4-5" = { default = true; };
          }
        '';
        description = ''
          The model catalog, PROVIDER-FIRST: provider -> model id -> options.
          Model ids are provider-specific namespaces — "goose" runs Bedrock ids
          (us.anthropic.…) while "claude-code" (the in-cluster subscription SDK)
          and "byoc" (the user's own container) run API ids (claude-sonnet-4-5),
          and "copilot" (goose's github_copilot provider) runs Copilot's dotted
          ids (claude-sonnet-4.6, gpt-5.4) — so the provider is the outer key: a
          model two providers offer is simply
          listed under both, and each provider group ranks its own models by
          `priority`. A run only ever receives a model its provider serves — the
          conversation's choice when that provider offers it, else that provider's
          highest-priority model, sampled per conversation among ties. The
          global default (provider-less contexts, e.g. the deprecated GOOSE_MODEL)
          comes from the "goose" group, falling back to the deprecated
          `agent.model`. The agent switches its own model via switch_model; the
          UI/management API can also override per-conversation. Rendered to the
          agent-host as AGENT_MODELS_JSON.
        '';
      };
      resolvedModels = mkOption {
        internal = true;
        readOnly = true;
        default = { default = defaultModelId; fast = fastModelId; ids = modelIds; };
        description = "The catalog folded to its default, fast and offered ids, for modules that pick a model (modules/scheduler.nix).";
      };
      region = mkOption {
        type = types.str;
        default = "us-east-1";
        description = "AWS_REGION for the agent process (Bedrock region).";
      };
      env = mkOption {
        type = types.attrsOf types.str;
        default = { };
        example = { GOOSE_AUTO_COMPACT_THRESHOLD = "0.7"; GOOSE_MAX_TURNS = "200"; };
        description = ''
          Extra environment for the goose agent process: set on the agent-host
          container and forwarded to goose. goose only receives an allowlist of the
          agent-host's env (provider, model, AWS credentials, GOOSE_CONTEXT_LIMIT,
          …); every name here is added to it. A name the platform already sets on
          the agent-host is an error.
        '';
      };
      secretEnv = mkOption {
        type = types.attrsOf (types.submodule {
          options = {
            secret = mkOption {
              type = types.str;
              description = "Name of the Secret, in the platform namespace.";
            };
            key = mkOption {
              type = types.str;
              description = "The key in that Secret holding the value.";
            };
          };
        });
        default = { };
        example = literalExpression ''
          { ANTHROPIC_API_KEY = { secret = "agent-anthropic-key"; key = "api-key"; }; }
        '';
        description = ''
          As `env`, with each value read from a Secret (a `secretKeyRef` on the
          agent-host container): the API key of a goose provider such as
          `anthropic` or `openai`. Every name is forwarded to goose like `env`'s.
          Create the Secret out-of-band; it is referenced without `optional`, so a
          missing Secret or key fails container creation instead of starting the
          agent without its credential.
        '';
      };

      acpAgents = mkOption {
        type = types.attrsOf (types.submodule {
          options = {
            command = mkOption {
              type = types.str;
              example = "hermes";
              description = "The agent's binary, on the agent-host image's PATH (see `scooter.images.agent-host.extraPackages`).";
            };
            args = mkOption {
              type = types.listOf types.str;
              default = [ ];
              example = [ "acp" ];
              description = "Arguments that start its ACP server on stdio.";
            };
            env = mkOption {
              type = types.attrsOf types.str;
              default = { };
              description = "Extra environment for the agent process only.";
            };
            home = mkOption {
              default = null;
              description = ''
                The agent's state directory, made fresh for each conversation under agent-host's
                scratch space. null runs the agent without one.
              '';
              type = types.nullOr (types.submodule {
                options = let
                  fileType = types.submodule {
                    options = {
                      text = mkOption { type = types.nullOr types.str; default = null; description = "The file's content."; };
                      secret = mkOption {
                        type = types.nullOr (types.submodule {
                          options = {
                            secret = mkOption { type = types.str; description = "Name of the Secret, in the platform namespace."; };
                            key = mkOption { type = types.str; description = "The key holding the file."; };
                          };
                        });
                        default = null;
                        description = "A Secret key whose value is the file, for credentials.";
                      };
                    };
                  };
                in {
                  env = mkOption {
                    type = types.str;
                    example = "HERMES_HOME";
                    description = "The variable pointing the agent at its home.";
                  };
                  files = mkOption {
                    type = types.attrsOf fileType;
                    default = { };
                    description = "Files written into the home before each start, by home-relative path. Each sets exactly one of `text` and `secret`.";
                  };
                  sharedFiles = mkOption {
                    type = types.attrsOf fileType;
                    default = { };
                    description = ''
                      Overrides of `files` for conversations that are not the owner's private ones
                      (shared and Slack conversations), e.g. a config with the agent's memory tool off.
                    '';
                  };
                  userFiles = mkOption {
                    type = types.listOf types.str;
                    default = [ ];
                    example = [ "memories/MEMORY.md" ];
                    description = ''
                      Home-relative files kept per conversation owner in the database: loaded before
                      the agent starts and saved after each turn of the owner's private conversations.
                    '';
                  };
                  entryDelimiter = mkOption {
                    type = types.nullOr types.str;
                    default = null;
                    description = "Separates a user file's entries, so two conversations' edits merge instead of the later one winning.";
                  };
                  promptFile = mkOption {
                    type = types.nullOr types.str;
                    default = null;
                    description = "Home-relative file Scooter's system prompt is written to (the agent's identity file).";
                  };
                  skillsDir = mkOption {
                    type = types.nullOr types.str;
                    default = null;
                    description = "Home-relative directory the conversation's skills are written into as `<name>/SKILL.md`.";
                  };
                };
              });
            };
            preflight = mkOption {
              default = null;
              description = ''
                A check run with the agent's environment before each start; a non-zero exit refuses
                the session. Use it to prove the agent's own shell and file tools are off.
              '';
              type = types.nullOr (types.submodule {
                options = {
                  command = mkOption { type = types.str; description = "The check's binary."; };
                  args = mkOption { type = types.listOf types.str; default = [ ]; description = "Its arguments."; };
                };
              });
            };
          };
        });
        default = { };
        description = ''
          Extra ACP agents, keyed by name: any CLI that serves ACP on stdio, run in agent-host next
          to the default agent. A conversation runs on one when its model (picked, or the catalog
          default) is listed under `availableModels.<name>`, so making such a model the default
          makes the agent the deployment's default. The agent's own shell, file and code tools
          would run in agent-host, so they must be off: it gets the workspace's tools over MCP.
        '';
      };
      command = mkOption {
        type = types.nullOr (types.submodule {
          options = {
            program = mkOption {
              type = types.either types.package types.str;
              example = literalExpression ''"''${pkgs.nodejs}/bin/node"'';
              description = ''
                The agent's executable: a package (its `meta.mainProgram` runs) or a
                path, typically a store path string such as `"''${pkg}/bin/agent"`.
              '';
            };
            args = mkOption {
              type = types.listOf types.str;
              default = [ ];
              example = [ "--stdio" ];
              description = "Arguments the agent is started with.";
            };
          };
        });
        default = null;
        example = literalExpression ''
          { program = "''${pkgs.nodejs}/bin/node"; args = [ "''${./replay-agent}/agent.mjs" ]; }
        '';
        description = ''
          A custom ACP agent to run in place of goose: any program that speaks ACP
          over stdio, such as a scripted replay agent. agent-host runs it through a
          wrapper script, baked into the agent-host image along with the program's
          closure, and GOOSE_BIN points at the wrapper. The wrapper runs only
          `program` and `args`, dropping goose's `acp` argument.
          Give the agent its environment through `agent.env`, which agent-host
          forwards to it. Build the agent-host image and the manifests from the same
          evaluation, since both carry the wrapper's store path. Cannot be combined
          with `fakeAgent`; null runs goose.
        '';
      };
      envPassthrough = mkOption {
        type = types.listOf types.str;
        default = [ ];
        example = [ "GOOSE_TOOLSHIM" ];
        description = ''
          Names of agent-host env vars to forward to goose in addition to the
          built-in allowlist, for vars set on the agent-host some other way (e.g. a
          secretKeyRef patched onto the Deployment). Names in `agent.env` are
          forwarded automatically. Rendered as AGENT_ENV_PASSTHROUGH.
        '';
      };
      claudeCode = {
        tokenSecret = mkOption {
          type = types.str;
          default = "agent-claude-code-token";
          description = ''
            When `agent.provider = "claude-code"`, the name of the Secret holding the
            long-lived subscription OAuth token (`claude setup-token`) under key `token`.
            Wired to CLAUDE_CODE_OAUTH_TOKEN on the agent-host. Requires the claude CLI in
            the image (build .#agent-host-image-claude). Create the Secret out-of-band
            from the token `claude setup-token` prints (it is interactive; `$(...)`
            captures its screen, not the token):
            kubectl create secret generic <name> --from-literal=token=sk-ant-oat01-...
          '';
        };
        nativeWebSearch = mkOption {
          type = types.bool;
          default = true;
          description = ''
            Let the agent use Claude's built-in WebSearch tool. Anthropic runs the
            search server-side under the subscription token, so no request leaves
            the agent-host. The search contribs (brave, kagi, duckduckgo) stay
            available alongside it. Off, WebSearch is refused and the agent is
            pointed at a `*_web_search` tool instead. Rendered as
            SCOOTER_NATIVE_WEB_SEARCH.
          '';
        };
      };
      # Bring-your-own-Claude: users run a container with their own Claude subscription
      # that dials in over a WebSocket, and scooter routes their conversations to it.
      remoteAgent = {
        enable = mkOption {
          type = types.bool;
          default = cfg.byoc.enable;
          defaultText = literalExpression "config.scooter.byoc.enable";
          description = ''
            Bring-your-own-Claude remote agents (the Settings UI + agent-host mint/status routes).
            Defaults to `byoc.enable`: the controller and the host-side routes are two halves of
            ONE feature — enabling the controller without these leaves a Settings page that 404s,
            and enabling these without the controller leaves a one-liner that dials nothing. One
            knob (`scooter.byoc.enable = true`) turns on a working whole.
          '';
        };
        joinSecret = mkOption {
          type = types.str;
          default = "agent-remote-join-secret";
          description = ''
            Name of the Secret holding the HS256 signing key (key `secret`) the agent-host uses to
            sign + verify owner-bound join tokens. ONE server-side key (not per-user). Wired to
            REMOTE_AGENT_JOIN_SECRET when remoteAgent.enable = true. Create out-of-band:
            kubectl create secret generic <name> --from-literal=secret=$(openssl rand -hex 32).
          '';
        };
        image = mkOption {
          type = types.str;
          # Published as "remote-agent" (not the n2c name scooter-remote-agent).
          default = cfg.images.remote-agent.ref.fullUrl;
          defaultText = literalExpression "config.scooter.images.remote-agent.ref.fullUrl";
          description = "The ghcr container image the Settings one-liner tells users to `docker run` (REMOTE_AGENT_IMAGE).";
        };
        bridgeUrl = mkOption {
          type = types.str;
          default =
            let bi = cfg.byoc.ingress; in
            if cfg.byoc.enable && bi.enable && bi.host != ""
            then "${if bi.tls then "https" else "http"}://${bi.host}"
            else "";
          defaultText = literalExpression ''"https://''${byoc.ingress.host}" when the BYOC ingress is enabled'';
          example = "https://byoc.example.com";
          description = ''
            PUBLIC base URL of the BYOC controller's ingress — what the user's container dials
            (`/byoc/ws/<session-id>` is appended per owner). DERIVED from
            `byoc.ingress.{host,tls}` by default — the module already knows this URL, so asking
            deployers to restate it was a copy-paste invariant waiting to drift. Override only
            when the public URL is not the ingress host (an external LB/CDN in front). Empty ⇒
            the Settings one-liner shows a placeholder host.
          '';
        };
      };
      name = mkOption {
        type = types.str;
        default = "Scooter";
        description = "Display name the agent goes by (AGENT_NAME) — its identity in the UI + prompt.";
      };
      # Skills the platform ships, each gated on the capability it documents, so the
      # agent never reads instructions for a route that 404s.
      builtinSkills = mkOption {
        type = types.bool;
        default = true;
        description = ''
          Ship the contribs' own skills, each only when the capability it documents
          is built (e.g. scooter-grafana only with contribs.grafana.enable). Set false
          to supply every skill yourself via `skills`. The platform's ungated skills
          are NOT affected — a deployment threads those in through `skills` (the flake
          exposes them as `lib.scooterSkills`).
        '';
      };
      skills = mkOption {
        type = types.attrsOf types.str;
        default = { };
        example = literalExpression ''
          {
            "project-repo.md" = '''
              ---
              name: project-repo
              ---
              The main repo is github.com/example-org/example-app. Clone it with
              `git clone https://github.com/example-org/example-app` to get started.
            ''';
          }
        '';
        description = ''
          Markdown skills injected into the agent as .goosehints (filename ->
          content). Rendered to a ConfigMap mounted at SKILLS_DIR on the
          agent-host and read per conversation — edit the ConfigMap to add/change
          a skill with no image rebuild. Filenames should end in .md.
        '';
      };
    };

    idleSuspendMs = mkOption {
      type = types.int;
      default = 30 * 60 * 1000;
      description = ''
        Idle window before the agent-host auto-suspends a conversation (drops
        the workspace pod, keeps the PVCs). The agent-host owns the activity
        signal, so it self-manages lifecycle; activity metadata is still
        exposed via the management API for an external controller. 0 disables.
      '';
    };

    keepAwake = {
      choices = mkOption {
        type = types.listOf types.ints.positive;
        default = [ 6 12 24 48 ];
        description = ''
          Hours offered by the Session tab's "Keep awake" buttons to users
          who have not picked their own in Settings → Keep Awake. A hold
          spares the workspace from idle suspend and retention until it ends.
          Entries above `maxHours` are dropped.
        '';
      };
      maxHours = mkOption {
        type = types.ints.unsigned;
        default = 48;
        description = ''
          Longest keep-awake hold, in hours. A held workspace keeps its full
          CPU and memory reserved, so this bounds what a forgotten hold
          costs. 0 turns holds off and hides the control.
        '';
      };
    };

    workspace.updatePolicy = mkOption {
      type = types.enum [ "deferred" "immediate" ];
      default = "deferred";
      description = ''
        When a running workspace adopts a changed pod template (a new workspace
        image, env or platform fields). "deferred" updates the Sandbox but
        keeps the running pod until it next stops: idle suspend,
        restart_workspace, the UI's Restart button or pod loss. The UI shows
        "Update available" meanwhile. "immediate" replaces the pod on the
        conversation's next resume, ending its running processes.
      '';
    };

    retentionMaxAgeMs = mkOption {
      type = types.int;
      default = 0;
      description = ''
        Retention reap: DESTROY (end — pod + PVCs + record) an UNSTARRED
        conversation that has been inactive (no prompt/event) longer than this.
        Age is measured from last activity, so a recently-used conversation is
        never reaped however old it is. STARRED conversations are exempt. 0
        keeps them (the default — opt in for a real deployment, e.g. 30 days =
        2592000000). A folder's conversation lifetime, set by its owner or a folder
        service, replaces this for the conversations filed in
        it, even at 0. Runs on a slow cadence (retentionSweepIntervalMs, default 6h).
      '';
    };

    # File attachments (non-image) in the chat UI. Every layer is derived from these
    # two numbers: the agent-host's checks, the caps the UI reads from /whoami, the ui
    # nginx body limit on /agui and, for ingress-nginx, the Ingress's proxy-body-size.
    uploads = {
      maxFileBytes = mkOption {
        type = types.ints.positive;
        default = 25 * 1024 * 1024;
        defaultText = literalExpression "25 * 1024 * 1024";
        example = literalExpression "100 * 1024 * 1024";
        description = ''
          Largest file a user can attach, in bytes. Each file in a message may be
          this large.

          The request body limit is sized for `maxFilesPerMessage` files at this
          cap, base64-encoded, plus headroom (`144m` for the defaults). The ui
          nginx gets it automatically, and so does the Ingress when
          `ingress.className` is `"nginx"`. Any other controller in front of the
          UI must allow a body at least that large, or uploads get a 413 there:
          for example Traefik's buffering middleware `maxRequestBodyBytes`, or a
          cloud load balancer's request size limit. With an empty `className`
          (the cluster's default IngressClass) the platform can't tell which
          controller that is, so it adds nothing.
        '';
      };
      maxFilesPerMessage = mkOption {
        type = types.ints.positive;
        default = 4;
        description = ''
          Most file attachments a single message may carry. The UI refuses
          another file past this count, and the agent-host rejects a message
          with more. Raising it raises the request body limit proportionally
          (see `maxFileBytes`).
        '';
      };
    };

    auth = {
      # The agent-host does no login itself: it trusts an identity header the ingress
      # sets (a missing header means the `anonymous` user), so the ingress must strip
      # any client-supplied copy or identity is spoofable.
      mode = mkOption {
        type = types.enum [ "header" "alb-oidc" ];
        default = "header";
        description = "Identity source: `header` (default; a proxy sets userHeader/emailHeader) or `alb-oidc` (AWS ALB OIDC).";
      };
      # Optional alb-oidc hardening: verify the x-amzn-oidc-data JWT signature before
      # trusting its claims (on failure the id is kept and the claims dropped).
      albVerify = mkOption {
        type = types.bool;
        default = false;
        description = "alb-oidc: verify the x-amzn-oidc-data JWT signature (fetch ALB's public key) before trusting its claims.";
      };
      albRegion = mkOption {
        type = types.nullOr types.str;
        default = null;
        description = "Region for the ALB public-key endpoint. REQUIRED when albVerify = true (no silent default — the public-key host is region-specific).";
      };
      userHeader = mkOption {
        type = types.str;
        default = "x-auth-user";
        example = "x-forwarded-user";
        description = "header mode: request header carrying the authenticated user id (set by the ingress).";
      };
      emailHeader = mkOption {
        type = types.str;
        default = "x-auth-email";
        example = "x-forwarded-email";
        description = "header mode: request header carrying the user's email (optional; set by the ingress).";
      };
      sessionCookies = mkOption {
        type = types.listOf types.str;
        default = [ "_oauth2_proxy" "AWSELBAuthSessionCookie" ];
        example = [ "_my_proxy_session" ];
        description = ''
          Name prefixes of the ingress's session cookies (oauth2-proxy's
          `cookie_name`, the ALB's auth cookie). The web-service proxy strips them
          from requests forwarded into a workspace, and from `Set-Cookie` on the
          responses coming out of one: a pod that receives the user's session
          cookie can replay it as that user. Set this to your ingress's cookie name
          if you changed it.
        '';
      };
      sessionCheckUrl = mkOption {
        type = types.nullOr types.str;
        default = null;
        example = "http://oauth2-proxy.scooter.svc.cluster.local/oauth2/auth";
        description = ''
          header mode: the auth proxy's forwardAuth endpoint (oauth2-proxy's
          `/oauth2/auth`, which Authelia and Pomerium also provide). The router
          sends it each browser request's session cookies to confirm who is signed
          in, rather than trusting `userHeader`. The proxy must return the user in
          `X-Auth-Request-User` (oauth2-proxy: `set_xauthrequest = true`). Unless
          `enforce` is on, a mismatch or rejection is only logged ("auth would reject").
        '';
      };
      callerAuth = mkOption {
        type = types.enum [ "off" "log" "enforce" ];
        default = "enforce";
        description = ''
          How agent-host checks that a request came from the conversation router or
          conversation-controller, which present a projected ServiceAccount token
          (audience `scooter-agent-host-caller`), before it trusts the request's
          identity headers. Without it, anything that reaches an agent-host pod past
          the NetworkPolicy can claim to be any user. `enforce` refuses
          unauthenticated requests with 401 (503 while TokenReview is down for a
          token it has not seen). `log` counts them in
          `scooter_agent_host_caller_auth_total` and warns, but serves them; use it
          to find a caller that sends no token before enforcing. Callers admitted through
          `networkPolicy.agentHostExtraIngress` must be in `callerServiceAccounts`.
        '';
      };
      callerServiceAccounts = mkOption {
        type = types.listOf types.str;
        default = [ "conversation-router" "conversation-controller" ];
        description = ''
          ServiceAccounts in the platform namespace that may call agent-host
          directly, checked under `callerAuth`.
        '';
      };
      enforce = mkOption {
        type = types.bool;
        default = true;
        description = ''
          The router refuses every request it cannot attribute to a signed-in
          browser session or an allowed service token (401, or 403 for a token
          from a service not on the allowlist), and replaces `userHeader` and
          `emailHeader` with the proven caller's before forwarding. Agent-host then
          stops treating a caller with no identity as the single user, so it cannot
          change another user's conversation. Requires
          `sessionCheckUrl` in header mode, or `albRegion` in alb-oidc mode; the
          render fails without one. In alb-oidc mode, set `workspaceSessionCheckUrl`
          too when workspace hosts sit behind an auth proxy rather than the ALB.
          Setting it to `false` trusts the identity header as sent, so any client
          that reaches the router can claim to be any user; the router then only
          logs what it would refuse ("auth would reject", "auth identity mismatch").
        '';
      };
      workspaceSessionCheckUrl = mkOption {
        type = types.nullOr types.str;
        default = null;
        description = ''
          As `sessionCheckUrl`, for requests to `ingress.workspaceDomain` hosts;
          defaults to `sessionCheckUrl` in header mode. It applies in alb-oidc mode
          too, for workspace hosts behind an auth proxy rather than the ALB: the
          router then proves their sessions with it, and the proxy's
          `X-Auth-Request-User` must be the same id the ALB puts in
          `x-amzn-oidc-identity`, or one person becomes two users.
        '';
      };
      userAssertionSecret = mkOption {
        type = types.nullOr types.str;
        default = null;
        example = "agent-user-assertion-secret";
        description = ''
          Name of the Secret holding the HS256 key (key `secret`) for user assertions.
          The router signs a short-lived assertion for each user it proves (a browser
          session, or a user named by the webhooks service), the agent-host relays it
          with an approval answer, and the broker refuses any relayed `approver` the
          assertion does not name. Required with `enforce` (the render fails without
          it), and only allowed with it, since only the enforcing router mints. With
          `enforce = false` the broker trusts the approver the agent-host sends.

          kubectl create secret generic <name> --from-literal=secret=$(openssl rand -hex 32)
        '';
      };
      # ALB OIDC only puts the `sub` in a header, so this static sub -> email map
      # seeds the learned identity store.
      subEmailMap = mkOption {
        type = types.attrsOf types.str;
        default = { };
        example = { "cognito-sub-abc" = "alice@example.com"; };
        description = "Optional static map of user id (OIDC sub) -> email, seeding the learned identity store.";
      };
    };

    observability = {
      # Browser telemetry (RUM), separate from `otel` below: the UI pushes OTLP
      # same-origin, because the client-side failures that matter most never reach a
      # pod log.
      browserTelemetry = {
        enable = mkOption {
          type = types.bool;
          default = false;
          description = ''
            Let the UI send OTLP traces to a collector, proxied same-origin
            through the UI's nginx at /telemetry/. OFF by default.

            Same-origin on purpose: the browser holds no telemetry credential and
            the traffic stays behind the ingress auth, so changing vendor
            (Grafana Cloud, Datadog, ...) is a collectorUrl change rather than a
            UI rebuild. Requires collectorUrl to be set.
          '';
        };
        collectorUrl = mkOption {
          type = types.nullOr types.str;
          default = null;
          example = "http://alloy-singleton.monitoring.svc.cluster.local:4318";
          description = ''
            OTLP/HTTP base URL of the collector that receives browser telemetry.
            HTTP, not gRPC — browsers cannot speak OTLP/gRPC.

            NO DEFAULT, deliberately. A plausible-looking default would point
            telemetry at an address that probably does not exist in THIS cluster,
            and the failure would be silent: spans collected, posted, discarded.
            Enabling browserTelemetry without setting this is an eval error (see
            the assertion below), not a running system that quietly drops data.

            With the Grafana k8s-monitoring chart this is the alloy-singleton
            Service on port 4318, once
            `applicationObservability.receivers.otlp.http` is enabled — verified
            against the chart's rendered output, not guessed.
          '';
        };
        sampleRatio = mkOption {
          type = types.float;
          default = 1.0;
          description = ''
            Fraction of browser traces to record (0.0-1.0). 1.0 while debugging;
            lower it if the UI's live event stream produces more spans than the
            collector should carry.
          '';
        };
      };

      otel = {
        enable = mkOption {
          type = types.bool;
          default = false;
          description = ''
            Emit OpenTelemetry metrics (run count/latency, tokens, derived cost,
            workspace population) over OTLP. OFF by default. The OTLP endpoint +
            headers come from the standard OTEL_EXPORTER_OTLP_* env (set via
            `otel.env` below) — vendor-neutral (Datadog/Grafana/Honeycomb/...).
          '';
        };
        env = mkOption {
          type = types.attrsOf types.str;
          default = { };
          example = {
            OTEL_EXPORTER_OTLP_ENDPOINT = "http://otel-collector.observability:4318";
            OTEL_EXPORTER_OTLP_PROTOCOL = "http/protobuf";
          };
          description = ''
            Standard OTEL_EXPORTER_OTLP_* env vars passed through to the
            agent-host (the OTel SDK reads them directly). Point these at your
            collector / vendor endpoint. Only applied when otel.enable = true.
          '';
        };
        environment = mkOption {
          type = types.nullOr types.str;
          default = null;
          example = "dev";
          description = "deployment.environment resource attribute on every metric.";
        };
        pricing = mkOption {
          type = types.attrsOf (types.submodule {
            options = {
              inputPerMillion = mkOption { type = types.either types.int types.float; };
              outputPerMillion = mkOption { type = types.either types.int types.float; };
              cachedReadPerMillion = mkOption { type = types.nullOr (types.either types.int types.float); default = null; };
              cachedWritePerMillion = mkOption { type = types.nullOr (types.either types.int types.float); default = null; };
            };
          });
          default = { };
          example = literalExpression ''
            {
              "us.anthropic.claude-opus-4-7" = { inputPerMillion = 15.0; outputPerMillion = 75.0; cachedReadPerMillion = 1.5; };
              "us.anthropic.claude-sonnet-4-6" = { inputPerMillion = 3.0; outputPerMillion = 15.0; };
            }
          '';
          description = ''
            Per-model price table, USD per 1,000,000 tokens, for cost derivation.
            Rendered to a ConfigMap mounted into the agent-host and read at start.
            A model absent here has its tokens counted but no cost emitted (so $0
            is never reported misleadingly). Edit the ConfigMap to reprice with no
            image rebuild.
          '';
        };
      };
    };

    # A generic networking.k8s.io/v1 Ingress; controller-specific config (auth, the
    # identity header, certs) is passed through `annotations`.
    ingress = {
      enable = mkOption {
        type = types.bool;
        default = true;
        description = ''
          Expose the agent-host (AG-UI/API + UI) via a standard Ingress. On by
          default so a deploy is reachable by hostname out of the box.

          SECURITY: the module auth-gates NOTHING itself — the agent-host trusts an
          identity header the ingress sets (see `annotations`). A default-on ingress
          with no auth annotations is fine for a trusted/local network but is an
          UNAUTHENTICATED, identity-spoofable UI if reachable by untrusted clients.
          Put your auth (and the header-setting) config in `annotations`, or set
          `ingress.enable = false` where you don't want it exposed.
        '';
      };
      host = mkOption {
        type = types.str;
        default = "";
        example = "chat.example.com";
        description = "Public hostname for the chat UI / API.";
      };
      className = mkOption {
        type = types.str;
        default = "";
        example = "alb";
        description = ''
          spec.ingressClassName (the controller). Empty = the cluster's default
          IngressClass. e.g. "alb", "nginx", "traefik".
        '';
      };
      annotations = mkOption {
        type = types.attrsOf types.str;
        default = { };
        example = literalExpression ''
          {
            "alb.ingress.kubernetes.io/scheme" = "internet-facing";
            "alb.ingress.kubernetes.io/certificate-arn" = "arn:aws:acm:...";
          }
        '';
        description = ''
          Annotations on the chat Ingress — controller-specific config (cert,
          scheme, AUTH, the trusted identity header, external-dns hostname, …).
          With `className = "nginx"` the platform adds
          `nginx.ingress.kubernetes.io/proxy-body-size`, sized from
          `scooter.uploads`; setting it here overrides that. Other controllers
          need their own body limit raised to match (see
          `scooter.uploads.maxFileBytes`).
          SECURITY: the agent-host trusts an identity header set by the ingress;
          put your auth + header-setting annotations here so unauthenticated
          requests can't spoof a user. Nothing is auth-gated by the module itself.
        '';
      };
      tls = mkOption {
        type = types.bool;
        default = true;
        description = ''
          Add a spec.tls entry for `host`. Needed for cert-manager (the tls block
          triggers issuance) and for controllers that read spec.tls. Deployers
          that terminate TLS at the LB via annotations (e.g. ALB cert-arn) can set
          this false and rely on annotations alone.
        '';
      };
      tlsSecretName = mkOption {
        type = types.str;
        default = "";
        example = "chat-tls";
        description = ''
          The TLS Secret holding the cert for `host` (populated by cert-manager,
          your CD, etc.). Empty + tls=true emits a spec.tls entry WITHOUT a
          secretName (some controllers, e.g. cert-manager with an annotation,
          accept that).
        '';
      };
      workspaceDomain = mkOption {
        type = types.str;
        default = "";
        example = "scooter.example.com";
        description = ''
          Parent domain of the per-conversation service origins. When set, each
          conversation's web services (marimo, files, the terminal, VS Code, ...) are
          served from their own origin, `https://<label>.<workspaceDomain>/<service>/`,
          where `<label>` is the first 8 characters of the conversation id, and no
          longer under `/c/<id>/<service>/` on `host`. A page a workspace serves then
          can't script the Scooter UI or another conversation's services.

          Needs a wildcard DNS record and certificate for `*.<workspaceDomain>`, and
          renders a second Ingress for that wildcard host (`workspaceAnnotations`,
          `workspaceTlsSecretName`) straight to the conversation-router. Every label
          under it belongs to workspaces, so don't put other hosts there. Empty keeps
          services on `host`.

          The ingress must authenticate the wildcard host the same way as `host`
          (e.g. the same ForwardAuth middleware, whose cookie must be valid on the
          workspace domain too).
        '';
      };
      workspaceAnnotations = mkOption {
        type = types.attrsOf types.str;
        default = cfg.ingress.annotations;
        defaultText = literalExpression "config.scooter.ingress.annotations";
        description = "Annotations for the sandbox-services Ingress (`*.<workspaceDomain>`); defaults to the main Ingress's.";
      };
      workspaceTlsSecretName = mkOption {
        type = types.str;
        default = "";
        example = "scooter-sandbox-wildcard-tls";
        description = ''
          The TLS Secret holding the wildcard cert for `*.<workspaceDomain>`. Empty +
          tls=true emits a spec.tls entry without a secretName (e.g. ACM on an ALB).
        '';
      };
      # The webhooks receiver has its own ingress options under
      # `scooter.webhooks.ingress` (see webhooks.nix).
    };
  };

  config = {
    # Asks an agent ending a turn in an unnamed conversation to name it.
    scooter.agent.hooks.name-conversation = {
      event = lib.mkDefault "Stop";
      when = lib.mkDefault "untitled";
      userCanDisable = lib.mkDefault true;
      description = lib.mkDefault "Ask the agent to title a conversation it left unnamed.";
      # Once per turn, so it cannot loop with an agent that ignores it.
      command = lib.mkDefault ''
        grep -q '"stop_hook_active":true' && exit 0
        echo "This conversation has no title yet. Call set_conversation_title with a concise 3-6 word title for the task, then end your turn. Do not mention this to the user." >&2
        exit 2
      '';
    };

    # No package: the unfree claude CLI would force allowUnfree.
    scooter.images.remote-agent = { };

    scooter.images.agent-host.extraPackages = lib.optional (cfg.agent.command != null) agentCommand;

    # The agent_host database, which the provisioning Job creates with an owning
    # `agent_host` role whose password lands in `agent-pg-agent-host`.
    scooter.postgres.consumers.agent-host = { db = "agent_host"; user = "agent_host"; };

    # The tables the `agent_host` database holds; owners.toml, the migrator's database
    # list and the grants below are generated from this.
    scooter.db.agent_host = {
      owner = "agent-host";
      tables = {
        conversation_jobs = {
          writers = [ "agent-host" ];
          note = "The background-job registry. Was jobs.json on the emptyDir that every rollout wipes.";
        };
        event_queue = {
          writers = [ "agent-host" "webhooks" ];
          note = "Events every producer appends; agent-host matches them against subscriptions.";
        };
        conversation_subscriptions = {
          writers = [ "agent-host" ];
          readers = [ "conversation-router" ];
          note = "What each conversation listens for on the event queue.";
        };
        conversation_notifications = {
          writers = [ "agent-host" ];
          readers = [ "conversation-router" ];
          note = "Matched events per conversation: the agent's inbox and delivery state.";
        };
        conversations = {
          writers = [ "agent-host" "conversation-router" "conversation-controller" ];
          note = ''
            Conversation metadata: the sidebar list + rehydration fields. THREE writers, one table:
            agent-host owns the row; conversation-router INSERTs it at create time, writes
            title/starred for IDLE conversations, claims host_pod on first route, and SELECTs
            the table for GET /conversations; conversation-controller writes `phase` and
            (re)assigns host_pod. A writer implies read, so none are also readers.
            The broker reads it to resolve the conversations its users filed.'';
          readers = [ "broker" ];
        };
        conversation_folders = {
          writers = [ "conversation-router" ];
          note = ''
            Per-user sidebar folders, including each user's built-in Starred and locked folders.
            The router serves the CRUD; agent-host, the database owner, reads folder lifetimes
            for its retention reap.'';
        };
        user_conversation_metadata = {
          writers = [ "conversation-router" ];
          readers = [ "broker" ];
          note = "Per-user conversation metadata; for now, the folder each user filed it in. The broker reads where its users filed conversations.";
        };
        conversation_events = {
          writers = [ "agent-host" ];
          note = ''
            The conversation event log. Replaces events.jsonl + the NFS mirror. Deliberately NO readers:
            these are full transcripts; the router's grant is table-scoped to `conversations` so it can't
            read them.'';
        };
        conversation_assets = {
          writers = [ "agent-host" ];
          note = "Asset metadata (bytes on dedicated PVC). Replaces in-memory blob URLs.";
        };
        agent_memory_files = {
          writers = [ "agent-host" ];
          note = ''
            What an extra ACP agent (`scooter.agent.acpAgents`, e.g. Hermes) remembers about a
            conversation owner, one row per file in its home. agent-host loads it before the agent
            starts and saves it after each turn; nothing else reads it.'';
        };
        user_skills = {
          writers = [ "agent-host" ];
          note = ''
            Per-user skills authored in the settings page, injected into that user's conversations
            next to the deployment-wide `agent-skills` ConfigMap. agent-host both serves the CRUD
            and reads them at conversation start, so it is the only writer and there are no
            readers: a skill body is user prose about their own repos, not shared config.'';
        };
        user_hook_settings = {
          writers = [ "agent-host" ];
          note = ''
            Per-user opt-outs from deployment hooks marked `userCanDisable`, set in the settings
            page and read when a conversation's bridge is built.'';
        };
        user_hooks = {
          writers = [ "agent-host" ];
          note = "Users' own hooks, run after the deployment's in their conversations.";
        };
        user_ui_settings = {
          writers = [ "agent-host" ];
          note = ''
            Each user's UI theme and light/dark/system mode, set from the settings page or the
            header toggle and read back by the UI on load.'';
        };
        identities = {
          writers = [ "agent-host" ];
          note = ''
            One account in one system (scooter, github, gitlab, slack, jira), keyed by the
            system's stable id. Every inbound message's sender is one of these.'';
        };
        conversation_authors = {
          writers = [ "agent-host" ];
          note = ''
            Who wrote the text in each conversation. GET /conversations/{id} serves it to the
            broker, which vends personal credentials only while every author is the owner.'';
        };
        conversation_author_clears = {
          writers = [ "agent-host" ];
          note = ''
            Authors a conversation's owner vouched for, which no longer taint it. A history
            of every clear: who cleared which author, when, and from the UI or the agent.'';
        };
        role_members = {
          writers = [ "agent-host" ];
          readers = [ "broker" ];
          note = ''
            People an admin added to a role declared in `scooter.roles`, on top of its
            locked Nix members. The broker reads them to resolve roles and seed OpenFGA.'';
        };
      };
    };

    # Router and controller roles, granted from the spec.
    scooter.postgres.readers = {
      conversation-router = {
        user = "conversation_router";
        grants = [ (grantFor "conversation-router" "agent_host") ]
          ++ lib.optional cfg.webhooks.enable (grantFor "conversation-router" "webhooks");
      };
      # The controller mirrors conversation phase onto the row, so it gets agent_host only.
      conversation-controller = {
        user = "conversation_controller";
        grants = [ (grantFor "conversation-controller" "agent_host") ];
      };
    };

    # The broker reads its users' conversation placements.
    scooter.postgres.grants.broker = [ (grantFor "broker" "agent_host") ];
    # The webhooks service appends machine events to the event queue.
    scooter.postgres.grants.webhooks = [ (grantFor "webhooks" "agent_host") ];

    # mkMerge, not //: the optional UI and ingress blocks also define `deployments` /
    # `services`, and a shallow update would drop agent-host.
    kubernetes.resources = lib.mkMerge [
    {
      # Both guards are forced from the namespace name because every render produces
      # it, and both return it unchanged unless the mistake is present.
      namespaces.${shipGate (legacyRoot (sandboxConfinement (showWarnings cfg.namespace)))} = {
        metadata.name = cfg.namespace;
      };

      serviceAccounts.agent-host = {
        metadata = {
          name = "agent-host";
          namespace = cfg.namespace;
        } // lib.optionalAttrs (cfg.serviceAccountRoleArn != null) {
          annotations."eks.amazonaws.com/role-arn" = cfg.serviceAccountRoleArn;
        };
      };

      # The agent-host provisions per-conversation Sandboxes/SAs/PVCs and execs into
      # workspace pods, so it alone gets this namespaced RBAC.
      roles.agent-host = {
        metadata = { name = "agent-host"; namespace = cfg.namespace; };
        rules =
          [
            {
              # The WebSocket exec stream opens with an HTTP GET upgrade, which RBAC
              # checks as `get pods/exec`, so `create` alone is not enough.
              apiGroups = [ "" ];
              resources = [ "pods/exec" ];
              verbs = [ "get" "create" ];
            }
            {
              apiGroups = [ "agents.x-k8s.io" ];
              resources = [ "sandboxes" ];
              verbs = [ "get" "list" "watch" "create" "update" "patch" "delete" ];
            }
            {
              apiGroups = [ "" ];
              # configmaps: destroy() reaps the legacy per-conversation module ConfigMap
              # older clusters still carry.
              resources = [ "serviceaccounts" "persistentvolumeclaims" "pods" "configmaps" ];
              verbs = [ "get" "list" "watch" "create" "update" "patch" "delete" ];
            }
            {
              # A pod stuck before Ready is explained by its events.
              apiGroups = [ "" ];
              resources = [ "events" ];
              verbs = [ "list" ];
            }
          ];
      };

      # TokenReview is cluster-scoped, so a ClusterRole; the agent-host verifies the
      # webhooks SA token on /agui to honor a conversation `owner`.
      clusterRoles.agent-host-tokenreview = {
        metadata.name = "agent-host-tokenreview";
        rules = [{
          apiGroups = [ "authentication.k8s.io" ];
          resources = [ "tokenreviews" ];
          verbs = [ "create" ];
        }];
      };

      clusterRoleBindings.agent-host-tokenreview = {
        metadata.name = "agent-host-tokenreview";
        roleRef = {
          apiGroup = "rbac.authorization.k8s.io";
          kind = "ClusterRole";
          name = "agent-host-tokenreview";
        };
        subjects = [{
          kind = "ServiceAccount";
          name = "agent-host";
          namespace = cfg.namespace;
        }];
      };

      roleBindings.agent-host = {
        metadata = { name = "agent-host"; namespace = cfg.namespace; };
        roleRef = { apiGroup = "rbac.authorization.k8s.io"; kind = "Role"; name = "agent-host"; };
        subjects = [{ kind = "ServiceAccount"; name = "agent-host"; namespace = cfg.namespace; }];
      };

      # A Deployment with maxSurge=1/maxUnavailable=0, so a new pod is Ready before any
      # old pod drains; routing is by the owner pod's IP, and the per-pod `state`
      # volume is an emptyDir hot cache of the durable history mirror.
      deployments.agent-host = {
        metadata = { name = "agent-host"; namespace = cfg.namespace; };
        # When the controller autoscales it is the single writer of spec.replicas, so the
        # manifest omits it (lib.optionalAttrs rather than mkIf, since this is a resource
        # attrset, not a module option).
        spec = (lib.optionalAttrs (!cfg.conversationController.autoscale) {
          replicas = cfg.conversationController.agentHostReplicas;
        }) // {
          strategy = {
            type = "RollingUpdate";
            rollingUpdate = { maxSurge = 1; maxUnavailable = 0; };
          };
          selector.matchLabels.app = "agent-host";
          template = {
            metadata.labels.app = "agent-host";
            spec = {
              serviceAccountName = "agent-host";
              # Starts only once agent-db-migrate has applied this release.
              initContainers = cfg.schemaGate.initContainers.agent-host or [ ];
              # fsGroup 0 so the root agent-host process can write its scratch/state dirs.
              securityContext = {
                fsGroup = 0;
                fsGroupChangePolicy = "OnRootMismatch";
              };
              containers.agent-host = {
                name = "agent-host";
                image = cfg.agentHostImage;
                imagePullPolicy = cfg.pullPolicy;
                # Memory-limited to protect the node with no cpu limit; memory scales with
                # active conversations (each holds a hydrated event log and an agent CLI
                # heap), so the limit covers the handful a replica hosts.
                resources = lib.mkDefault {
                  requests = { cpu = "100m"; memory = "1Gi"; };
                  limits = { memory = "2Gi"; };
                };
                ports = [{ containerPort = 8080; name = "agui"; }];
                env = withAgentEnv ([
                  { name = "PORT"; value = "8080"; }
                  { name = "NAMESPACE"; value = cfg.namespace; }
                  # This pod's own name (downward API): its identity for the Conversation
                  # CRD hostPod and generation fencing.
                  { name = "POD_NAME"; valueFrom.fieldRef.fieldPath = "metadata.name"; }
                  { name = "WORKSPACE_IMAGE"; value = cfg.workspace.image; }
                  # imagePullPolicy for the workspace pods mirrors the platform pullPolicy,
                  # since the provisioner's default of Always fails on a local cluster
                  # without a registry.
                  { name = "WORKSPACE_PULL_POLICY"; value = cfg.pullPolicy; }
                  # Comma-separated SAs allowed to set a conversation `owner` on /agui
                  # (verified via TokenReview): webhooks always, the scheduler when enabled.
                  { name = "WEBHOOKS_SERVICE_ACCOUNT";
                    value = lib.concatStringsSep "," (
                      [ "system:serviceaccount:${cfg.namespace}:agent-webhooks" ]
                      ++ lib.optional cfg.scheduler.enable "system:serviceaccount:${cfg.namespace}:agent-scheduler"
                    ); }
                  # Their tokens' audiences, while callers move to scooter-router.
                  { name = "WEBHOOKS_TOKEN_AUDIENCE"; value = "agent-host,scooter-router"; }
                  # SAs that may reach any conversation, private ones included.
                  { name = "CONVERSATION_SERVICE_ACCOUNTS";
                    value = lib.concatStringsSep "," (
                      [ "system:serviceaccount:${cfg.namespace}:agent-webhooks" ]
                      ++ lib.optional cfg.scheduler.enable "system:serviceaccount:${cfg.namespace}:agent-scheduler"
                      # The broker reads a conversation's owner to pick credentials.
                      ++ lib.optional cfg.broker.enable "system:serviceaccount:${cfg.namespace}:agent-broker"
                    ); }
                  # The only SA that may link forge accounts to users.
                  { name = "BROKER_SERVICE_ACCOUNT";
                    value = lib.optionalString cfg.broker.enable "system:serviceaccount:${cfg.namespace}:agent-broker"; }
                  # Subagent creation goes through the router.
                  { name = "CONVERSATION_ROUTER_URL"; value = "http://agent-host.${cfg.namespace}.svc.cluster.local:8080"; }
                  { name = "CONVERSATION_ROUTER_TOKEN_PATH"; value = "/var/run/secrets/conversation-router/token"; }
                  # Only these callers' identity headers are trusted; see scooter.auth.callerAuth.
                  { name = "CALLER_AUTH_MODE"; value = cfg.auth.callerAuth; }
                  { name = "CALLER_TOKEN_AUDIENCE"; value = callerTokenAudience; }
                  { name = "CALLER_SERVICE_ACCOUNTS";
                    value = lib.concatMapStringsSep "," (sa: "system:serviceaccount:${cfg.namespace}:${sa}") cfg.auth.callerServiceAccounts; }
                  # emptyDir hot cache of the AG-UI event log; the durable record is the
                  # history mirror.
                  { name = "LOCAL_STATE_PATH"; value = "/var/lib/agent-host/conversations"; }
                  # Ephemeral scratch (emptyDir) for goose's per-conversation cwd and
                  # $HOME; the agent's real work execs into the workspace.
                  { name = "SCRATCH_PATH"; value = "/var/lib/agent-scratch"; }
                  { name = "HOME"; value = "/var/lib/agent-scratch/home"; }
                  { name = "IDLE_SUSPEND_MS"; value = toString cfg.idleSuspendMs; }
                  { name = "WORKSPACE_UPDATE_POLICY"; value = cfg.workspace.updatePolicy; }
                  { name = "KEEP_AWAKE_CHOICES"; value = lib.concatMapStringsSep "," toString cfg.keepAwake.choices; }
                  { name = "KEEP_AWAKE_MAX_HOURS"; value = toString cfg.keepAwake.maxHours; }
                ]
                ++ lib.optional cfg.conversationController.assets.enable
                  { name = "ASSETS_PATH"; value = "/var/lib/agent-assets"; }
                ++ lib.optional cfg.byoc.traceTunnel
                  # Per-frame tracing of the BYOC MCP tunnel, off by default because it
                  # would drown a normal log.
                  { name = "TUNNEL_TRACE"; value = "1"; }
                ++ [
                ]
                ++ lib.optional (cfg.workspace.runtimeClass != null)
                  # A cgroup-delegating RuntimeClass (e.g. crun) lets the workspace's systemd
                  # run non-privileged in a private cgroup namespace; unset means the
                  # cluster default.
                  { name = "WORKSPACE_RUNTIME_CLASS"; value = cfg.workspace.runtimeClass; }
                ++ [
                  # The workspace PVCs, built from scooter.workspace.volumes.
                  { name = "WORKSPACE_VOLUME_CLAIMS"; value = builtins.toJSON cfg.workspace.renderedVolumeClaims; }
                ]
                ++ (let wsv = cfg.workspace.volumes.workspace; in
                  # expand_workspace's limits; unset leaves the tool off.
                  lib.optionals (wsv.maxStorage != null) (
                    [ { name = "WORKSPACE_VOLUME_MAX_STORAGE"; value = wsv.maxStorage; } ]
                    ++ lib.optional (wsv.autoMaxStorage != null)
                      { name = "WORKSPACE_VOLUME_AUTO_MAX_STORAGE"; value = wsv.autoMaxStorage; }))
                ++ lib.optional cfg.workspace.userNamespace
                  { name = "WORKSPACE_USER_NAMESPACE"; value = "1"; }
                ++ lib.optional cfg.workspace.allowUnconfined
                  # Without it the agent-host refuses to start an unconfined workspace.
                  { name = "WORKSPACE_ALLOW_UNCONFINED"; value = "1"; }
                ++ lib.optional (cfg.retentionMaxAgeMs > 0)
                  # Auto-delete unstarred conversations inactive past the window (absent
                  # unless a deployment opts in).
                  { name = "RETENTION_MAX_AGE_MS"; value = toString cfg.retentionMaxAgeMs; }
                ++ [
                  # scooter.uploads: the agent-host enforces both and serves them to the
                  # UI in /whoami's `limits`.
                  { name = "FILE_MAX_BYTES"; value = toString cfg.uploads.maxFileBytes; }
                  { name = "FILE_MAX_PER_MESSAGE"; value = toString cfg.uploads.maxFilesPerMessage; }
                  # Agent identity and skills, written into the per-conversation
                  # .goosehints; SKILLS_DIR is the ConfigMap mount.
                  { name = "AGENT_NAME"; value = cfg.agent.name; }
                  { name = "SKILLS_DIR"; value = "/etc/scooter/skills"; }
                ] ++ lib.optional (cfg.ingress.host != "")
                  # Public chat UI base URL, so each workspace gets a CONVERSATION_URL; keyed
                  # on the host rather than ingress.enable because the host is public
                  # even when an external proxy fronts it.
                  { name = "PUBLIC_URL"; value = "https://${cfg.ingress.host}"; }
                ++ lib.optional (cfg.ingress.workspaceDomain != "")
                  # Per-conversation service origins: the provisioner hands each workspace its
                  # origin and the proxy serves services only there.
                  { name = "WORKSPACE_DOMAIN"; value = cfg.ingress.workspaceDomain; }
                ++ lib.optional cfg.auth.enforce
                  { name = "AUTH_ENFORCE"; value = "true"; }
                ++ lib.optional (cfg.auth.mode != "header")
                  # Identity provider: header (default) or alb-oidc.
                  { name = "AUTH_MODE"; value = cfg.auth.mode; }
                ++ lib.optional cfg.auth.albVerify
                  # Verifying the ALB JWT needs a region (the public-key host is
                  # region-specific), so assert rather than guess.
                  (assert lib.assertMsg (cfg.auth.albRegion != null)
                    "scooter.auth.albVerify = true requires scooter.auth.albRegion to be set (the ALB public-key endpoint is region-specific).";
                    { name = "AUTH_ALB_VERIFY"; value = "1"; })
                ++ lib.optional cfg.auth.albVerify
                  { name = "AUTH_ALB_REGION"; value = cfg.auth.albRegion; }
                ++ lib.optional (cfg.auth.userHeader != "x-auth-user")
                  # Identity header the ingress injects (default x-auth-user).
                  { name = "AUTH_USER_HEADER"; value = cfg.auth.userHeader; }
                ++ lib.optional (cfg.auth.emailHeader != "x-auth-email")
                  { name = "AUTH_EMAIL_HEADER"; value = cfg.auth.emailHeader; }
                ++ lib.optional (cfg.auth.sessionCookies != [ "_oauth2_proxy" "AWSELBAuthSessionCookie" ])
                  # Session-cookie prefixes the web-service proxy keeps out of workspaces.
                  { name = "AUTH_SESSION_COOKIES"; value = lib.concatStringsSep "," cfg.auth.sessionCookies; }
                ++ lib.optional (cfg.auth.subEmailMap != { })
                  # Static sub->email seed for the learned identity store ("k=v,k=v").
                  { name = "AUTH_SUB_EMAIL_MAP";
                    value = lib.concatStringsSep "," (lib.mapAttrsToList (k: v: "${k}=${v}") cfg.auth.subEmailMap); }
                ++ lib.optionals cfg.scheduler.enable ([
                  # Scheduled-task MCP tools, proxied to the scheduler service and scoped
                  # to the conversation owner.
                  { name = "SCHEDULER_URL"; value = "http://agent-scheduler.${cfg.namespace}.svc.cluster.local:8080"; }
                  { name = "SCHEDULER_TOKEN_PATH"; value = "/var/run/secrets/scheduler/token"; }
                ] ++ lib.optional (cfg.scheduler.relayKey != "")
                    { name = "SCHEDULER_RELAY_KEY"; value = cfg.scheduler.relayKey; })
                ++ lib.optional (cfg.agent.acpAgents != { })
                  # Extra ACP agents beside the default one.
                  { name = "ACP_AGENTS_JSON"; value = acpAgentsJson; }
                ++ lib.optional (!cfg.fakeAgent)
                  # Real `goose acp`; the provider selects the model backend.
                  { name = "GOOSE_PROVIDER"; value = cfg.agent.provider; }
                ++ lib.optionals (!cfg.fakeAgent && cfg.agent.provider != "claude-code") [
                  # Bedrock (or another AWS-backed provider): the agent inherits the pod's
                  # IRSA identity via the AWS SDK web-identity chain.
                  { name = "AWS_REGION"; value = cfg.agent.region; }
                  { name = "AWS_DEFAULT_REGION"; value = cfg.agent.region; }
                ] ++ lib.optionals (!cfg.fakeAgent && cfg.agent.provider == "claude-code") [
                  # claude-code provider: the agent-host drives the agent via the Claude
                  # Agent SDK, whose shell/file tools run in the workspace through an
                  # in-process MCP server, with the subscription OAuth token from a Secret.
                  {
                    name = "CLAUDE_CODE_OAUTH_TOKEN";
                    valueFrom.secretKeyRef = { name = cfg.agent.claudeCode.tokenSecret; key = "token"; };
                  }
                  # The SDK's bundled musl `claude` fails on the glibc image, so point it
                  # at the glibc `claude` on PATH.
                  { name = "CLAUDE_CODE_COMMAND"; value = "claude"; }
                  # The SDK runs `claude --dangerously-skip-permissions`, which is refused
                  # under root unless IS_SANDBOX marks a sandboxed context.
                  { name = "IS_SANDBOX"; value = "1"; }
                ] ++ lib.optional (!cfg.fakeAgent && cfg.agent.provider == "claude-code" && cfg.agent.claudeCode.nativeWebSearch)
                  { name = "SCOOTER_NATIVE_WEB_SEARCH"; value = "1"; }
                ++ lib.optional (defaultModelId != null)
                  # The default model, derived from availableModels.<id>.default (or the
                  # deprecated agent.model).
                  { name = "GOOSE_MODEL"; value = defaultModelId; }
                ++ lib.optional hasModels
                  # The catalog is DATA, not an agent capability: a fake agent still has
                  # models to list, group by provider and switch between, and gating it on
                  # fakeAgent left the cluster tier unable to test any of that.
                  { name = "AGENT_MODELS_JSON"; value = modelsJson; }
                ++ lib.optional cfg.fakeAgent
                  # Run the bundled dummy ACP agent (no model, no cluster) for the cluster e2e.
                  { name = "GOOSE_BIN"; value = "fake"; }
                ++ lib.optional (cfg.agent.command != null)
                  (assert lib.assertMsg (!cfg.fakeAgent)
                    "scooter.agent.command and scooter.fakeAgent both pick the agent; set only one.";
                    { name = "GOOSE_BIN"; value = lib.getExe agentCommand; })
                ++ lib.optional (cfg.workspace.resources != null || cfg.workspace.defaultSizeName != null)
                  # The default size a new workspace comes up at as a rendered k8s resources
                  # block; the internal workspace.resources override wins.
                  { name = "WORKSPACE_RESOURCES";
                    value = builtins.toJSON (if cfg.workspace.resources != null then cfg.workspace.resources
                      else cfg.workspace.defaultPresetResources);
                  }
                ++ lib.optional (cfg.workspace.gpuResource != "nvidia.com/gpu")
                  { name = "WORKSPACE_GPU_RESOURCE"; value = cfg.workspace.gpuResource; }
                ++ [
                  # The agent-host mints a conversation token per conversation as the MCP
                  # endpoint's bearer credential and verifies it there, as does the broker
                  # on /mcp; no `optional`, so a missing Secret fails container creation
                  # rather than degrading to an open endpoint.
                  {
                    name = "CONV_TOKEN_SECRET";
                    valueFrom.secretKeyRef = { name = cfg.convTokenSecret; key = "secret"; };
                  }
                ]
                ++ lib.optionals cfg.agent.remoteAgent.enable [
                  # Bring-your-own-Claude: the HS256 signing key for owner-bound join tokens.
                  {
                    name = "REMOTE_AGENT_JOIN_SECRET";
                    valueFrom.secretKeyRef = { name = cfg.agent.remoteAgent.joinSecret; key = "secret"; };
                  }
                  # The ghcr image the Settings one-liner references.
                  { name = "REMOTE_AGENT_IMAGE"; value = cfg.agent.remoteAgent.image; }
                ]
                ++ lib.optional (cfg.agent.remoteAgent.enable && cfg.agent.remoteAgent.bridgeUrl != "")
                  # The BYOC controller's public base URL, which the user's container dials
                  # (/byoc/ws/<session-id> appended per owner).
                  { name = "BYOC_PUBLIC_URL"; value = cfg.agent.remoteAgent.bridgeUrl; }
                ++ lib.optionals cfg.warmStore.enable [
                  # Reserve a pool PV on start; release on suspend.
                  { name = "WARM_STORE_URL"; value = "http://warm-store-controller.${cfg.namespace}.svc.cluster.local:8080"; }
                  { name = "WARM_STORE_STORAGE_CLASS"; value = cfg.warmStore.storageClass; }
                  { name = "WARM_STORE_TOKEN_PATH"; value = "/var/run/secrets/warm-store/token"; }
                  { name = "WARM_STORE_RESERVE_TIMEOUT_MS"; value = toString cfg.warmStore.reserveTimeoutMs; }
                ]
                ++ lib.optional cfg.byoc.enable
                  # The controller's in-cluster base, where the agent-host mints sessions,
                  # resolves ownership, and sends every ACP frame.
                  { name = "BYOC_CONTROLLER_URL"; value = "http://byoc-controller.${cfg.namespace}.svc.cluster.local:8080"; }
                ++ lib.optional (approvalContribsJson != null)
                  # The contribs that raise human approvals, name -> where its verbs live
                  # on the broker, so the agent-host can relay a user's Approve/Deny.
                  { name = "APPROVAL_CONTRIBS_JSON"; value = approvalContribsJson; }
                ++ lib.optional (agentHooks != [ ])
                  # Conversation hooks the agent-host runs in each workspace.
                  { name = "AGENT_HOOKS_JSON"; value = builtins.toJSON agentHooks; }
                ++ lib.optional (cfg.broker.enable && (config.contribs.tour.enable or false))
                  # Where `when: getting-started` hooks learn which conversation is the tour's.
                  { name = "GETTING_STARTED_PATH"; value = "/tour/getting-started"; }
                ++ lib.optional (skillProviders != [ ])
                  { name = "SKILL_PROVIDERS_JSON"; value = builtins.toJSON skillProviders; }
                ++ [ { name = "AGENT_HOOKS_MAX_STOP_BLOCKS"; value = toString cfg.agent.maxStopBlocks; } ]
                ++ lib.optional (blockingTools != { })
                  # Agent tools that block on the user's answer, tool -> { kind, title, dismissed }.
                  { name = "BLOCKING_TOOLS_JSON"; value = builtins.toJSON blockingTools; }
                ++ lib.optional (sensitiveTools != [ ])
                  # Tools whose results history keeps only a reference of.
                  { name = "SENSITIVE_TOOLS_JSON"; value = builtins.toJSON sensitiveTools; }
                ++ lib.optional (gatedCardKinds != [ ])
                  # Kinds an agent may not raise itself.
                  { name = "GATED_CARD_KINDS_JSON"; value = builtins.toJSON gatedCardKinds; }
                ++ lib.optional (contribTopics != [ ])
                  # Notification topics enabled contribs publish, for subscribe to check against.
                  { name = "TOPICS_JSON"; value = builtins.toJSON contribTopics; }
                ++ lib.optional (linkTypeAliases != { })
                  # Canonical resourceType per source, so links upsert onto one row.
                  { name = "LINK_TYPE_ALIASES_JSON"; value = builtins.toJSON linkTypeAliases; }
                ++ lib.optional (cfg.broker.enable && contribUserApi != { })
                  # Contribs whose settings tab reaches its broker half as the signed-in
                  # user through /contrib-api, name -> broker prefix.
                  { name = "CONTRIB_USER_API_JSON"; value = builtins.toJSON contribUserApi; }
                ++ lib.optional (cfg.broker.enable && awaitingInputNotify != { })
                  # Contribs told about each pending question or approval, name -> route.
                  { name = "AWAITING_INPUT_NOTIFY_JSON"; value = builtins.toJSON awaitingInputNotify; }
                ++ lib.optionals cfg.broker.enable [
                  # BROKER_URL and the projected broker token for the approve/deny and
                  # /contrib-api relays, and the links queries the agent-host makes.
                  { name = "BROKER_URL"; value = "http://agent-broker.${cfg.namespace}.svc.cluster.local:8080"; }
                  { name = "BROKER_TOKEN_PATH"; value = "/var/run/secrets/broker/token"; }
                ] ++ lib.optionals overlayCmNeeded [
                  # The manifest-overlay ConfigMap (patches deep-merged onto the generated
                  # Sandbox), read at create time so an edit lands on the next conversation.
                  { name = "WORKSPACE_MANIFEST_OVERLAY_CONFIGMAP"; value = "sandbox-manifest-overlay"; }
                ] ++ [
                  # The named size catalog and which preset is the default, behind the UI
                  # dropdown and the agent's size discovery.
                  { name = "WORKSPACE_SIZES_JSON";
                    value = builtins.toJSON (lib.mapAttrs (name: preset:
                      { cpu = preset.cpu; memory = preset.memory; }
                      # Only the requests that differ from their limit.
                      // (let r = presetRequests name preset; in lib.optionalAttrs (r != { }) { requests = r; })
                      // lib.optionalAttrs (preset.gpu != null) { gpu = preset.gpu; }
                      # Omit an empty hint, since the agent and the dropdown branch on presence.
                      // lib.optionalAttrs (preset.hint != "") { hint = preset.hint; }
                    ) cfg.workspace.sizes);
                  }
                  # "" (not null) when no presets are configured, since an env value must be
                  # a string and the agent-host reads empty as no default.
                  { name = "WORKSPACE_DEFAULT_SIZE_NAME";
                    value = if cfg.workspace.defaultSizeName == null then "" else cfg.workspace.defaultSizeName;
                  }
                ] ++ lib.optionals (cfg.deployTools.scooterConfigMap != null) [
                  # Generic deployment tool injection: the agent-host mounts the .scooter
                  # ConfigMap, projects the token audiences, and sets the deployment env
                  # on each workspace.
                  { name = "SCOOTER_CONFIGMAP"; value = cfg.deployTools.scooterConfigMap; }
                ] ++ lib.optional (cfg.deployTools.tokenAudiences != [ ])
                  { name = "SCOOTER_TOKEN_AUDIENCES"; value = lib.concatStringsSep "," cfg.deployTools.tokenAudiences; }
                ++ lib.optional (cfg.deployTools.env != { })
                  # JSON rather than `k=v;k=v`, so values with newlines, `;` or `=`
                  # round-trip losslessly.
                  { name = "SCOOTER_ENV"; value = builtins.toJSON cfg.deployTools.env; }
                ++ lib.optional (cfg.deployTools.configFiles != { })
                  # Mounted by the agent-host as a flat dir at /etc/scooter/config in
                  # each workspace, file-based so multi-line config survives the CRD controller.
                  { name = "SCOOTER_CONFIG_FILES_CONFIGMAP"; value = "deploy-config-files"; }
                ++ lib.optionals cfg.observability.otel.enable ([
                  # OTel metrics on; the OTLP endpoint/headers come from
                  # observability.otel.env and pricing from the mounted ConfigMap.
                  { name = "OTEL_METRICS_ENABLED"; value = "1"; }
                  { name = "OTEL_SERVICE_NAME"; value = "agent-host"; }
                ] ++ lib.optional (cfg.observability.otel.environment != null)
                    { name = "OTEL_DEPLOYMENT_ENVIRONMENT"; value = cfg.observability.otel.environment; }
                  ++ lib.optional (cfg.observability.otel.pricing != { })
                    { name = "AGENT_PRICING_FILE"; value = "/etc/scooter/pricing/pricing.json"; }
                  ++ lib.mapAttrsToList (k: v: { name = k; value = v; }) cfg.observability.otel.env)
                ++ lib.optionals cfg.webhooks.enable ([
                  # Read access to the webhooks conversation_map and identity store, using
                  # the webhooks role's own secret.
                  { name = "WEBHOOKS_DB_HOST"; value = cfg.postgres.host; }
                  { name = "WEBHOOKS_DB_PORT"; value = toString cfg.postgres.port; }
                  { name = "WEBHOOKS_DB_NAME"; value = "webhooks"; }
                  { name = "WEBHOOKS_DB_USER"; value = "webhooks"; }
                  { name = "WEBHOOKS_DB_PASSWORD"; valueFrom.secretKeyRef = { name = "agent-pg-webhooks"; key = "password"; }; }
                ] ++ lib.optional (cfg.postgres.sslmode != null) { name = "WEBHOOKS_DB_SSLMODE"; value = cfg.postgres.sslmode; })
                # The BYOC database, where agent-host writes byoc.remote_agents alongside
                # byoc-controller; gated on BYOC, not on webhooks.
                ++ lib.optionals cfg.byoc.enable ([
                  { name = "BYOC_DB_HOST"; value = cfg.postgres.host; }
                  { name = "BYOC_DB_PORT"; value = toString cfg.postgres.port; }
                  { name = "BYOC_DB_NAME"; value = "byoc"; }
                  { name = "BYOC_DB_USER"; value = "byoc"; }
                  { name = "BYOC_DB_PASSWORD"; valueFrom.secretKeyRef = { name = "agent-pg-byoc"; key = "password"; }; }
                ] ++ lib.optional (cfg.postgres.sslmode != null) { name = "BYOC_DB_SSLMODE"; value = cfg.postgres.sslmode; })
                # The agent_host database (the tables agent-host owns), wired whenever
                # Postgres is configured rather than behind another service's flag.
                ++ [
                  { name = "AGENT_HOST_DB_HOST"; value = cfg.postgres.host; }
                  { name = "AGENT_HOST_DB_PORT"; value = toString cfg.postgres.port; }
                  { name = "AGENT_HOST_DB_NAME"; value = "agent_host"; }
                  { name = "AGENT_HOST_DB_USER"; value = "agent_host"; }
                  { name = "AGENT_HOST_DB_PASSWORD"; valueFrom.secretKeyRef = { name = "agent-pg-agent-host"; key = "password"; }; }
                ] ++ lib.optional (cfg.postgres.sslmode != null) { name = "AGENT_HOST_DB_SSLMODE"; value = cfg.postgres.sslmode; }
                # The ownership LISTEN bypasses PgBouncer.
                ++ lib.optionals cfg.postgres.pooler.enable ([
                  { name = "AGENT_HOST_DB_LISTEN_HOST"; value = cfg.postgres.directHost; }
                  { name = "AGENT_HOST_DB_LISTEN_PORT"; value = toString cfg.postgres.directPort; }
                ] ++ lib.optional (cfg.postgres.directSslmode != null)
                  { name = "AGENT_HOST_DB_LISTEN_SSLMODE"; value = cfg.postgres.directSslmode; }))
                ++ cfg.contribDbEnv."agent-host"
                # Roles gate Users and Roles and the role-member API.
                ++ [ { name = "SCOOTER_ROLES"; value = cfg.rolesJson; } ];
                volumeMounts = [
                  # Per-pod hot history cache.
                  { name = "state"; mountPath = "/var/lib/agent-host"; }
                  # Ephemeral agent scratch (emptyDir): goose cwd + $HOME.
                  { name = "scratch"; mountPath = "/var/lib/agent-scratch"; }
                  # The image's /tmp is read-only and goose needs a writable one.
                  { name = "tmp"; mountPath = "/tmp"; }
                ]
                ++ lib.optional cfg.conversationController.assets.enable
                  { name = "assets"; mountPath = "/var/lib/agent-assets"; }
                ++ lib.optional (cfg.agent.skills != { })
                  # Skills ConfigMap -> read per conversation into .goosehints.
                  { name = "skills"; mountPath = "/etc/scooter/skills"; readOnly = true; }
                ++ lib.optional (cfg.ui.themes != { })
                  { name = "themes"; mountPath = "/etc/scooter/themes"; readOnly = true; }
                ++ lib.optional (cfg.observability.otel.enable && cfg.observability.otel.pricing != { })
                  # Per-model price table -> cost derivation (AGENT_PRICING_FILE).
                  { name = "pricing"; mountPath = "/etc/scooter/pricing"; readOnly = true; }
                ++ lib.optional cfg.broker.enable
                  # The agent-host's own broker token for the approve/deny and /contrib-api
                  # relays, and the links queries it makes.
                  { name = "broker-token"; mountPath = "/var/run/secrets/broker"; readOnly = true; }
                ++ [
                  { name = "conversation-router-token"; mountPath = "/var/run/secrets/conversation-router"; readOnly = true; }
                ]
                ++ lib.optional cfg.scheduler.enable
                  { name = "scheduler-token"; mountPath = "/var/run/secrets/scheduler"; readOnly = true; }
                ++ lib.optional cfg.warmStore.enable
                  { name = "warm-store-token"; mountPath = "/var/run/secrets/warm-store"; readOnly = true; }
                ++ lib.mapAttrsToList (name: _: { name = "acp-${name}-files"; mountPath = acpSecretDir name; readOnly = true; }) acpSecretVolumes;
                readinessProbe.httpGet = { path = "/healthz"; port = "agui"; };
                # preStop sleeps so endpoint removal propagates before SIGTERM, and the
                # grace period stays above preStop + SHUTDOWN_TIMEOUT_MS so the drain can
                # finish.
                lifecycle.preStop.exec.command = [ "sleep" "5" ];
              };
              terminationGracePeriodSeconds = 20;
              # `state` is an emptyDir hot cache of the durable history mirror, which is what
              # lets the Deployment surge without a Multi-Attach deadlock.
              volumes = [
                { name = "state"; emptyDir = { }; }
                { name = "scratch"; emptyDir = { }; }
                { name = "tmp"; emptyDir = { }; }
              ]
              ++ lib.optional cfg.conversationController.assets.enable
                  { name = "assets"; persistentVolumeClaim.claimName = "agent-host-assets"; }
              ++ lib.optional (cfg.agent.skills != { })
                { name = "skills"; configMap.name = "agent-skills"; }
              ++ lib.optional (cfg.ui.themes != { })
                { name = "themes"; configMap.name = "agent-ui-themes"; }
              ++ lib.optional (cfg.observability.otel.enable && cfg.observability.otel.pricing != { })
                { name = "pricing"; configMap.name = "agent-pricing"; }
              ++ lib.optional cfg.broker.enable
                { name = "broker-token"; projected.sources = [{ serviceAccountToken = { audience = "agent-broker"; path = "token"; }; }]; }
              ++ [
                # The router's own audience, checked by its gateway.
                { name = "conversation-router-token";
                  projected.sources = [{ serviceAccountToken = { audience = "scooter-router"; path = "token"; }; }]; }
              ]
              ++ lib.optional cfg.scheduler.enable
                # The scheduler's /tasks API checks this audience with a TokenReview.
                { name = "scheduler-token";
                  projected.sources = [{ serviceAccountToken = { audience = "agent-scheduler"; path = "token"; }; }]; }
              ++ lib.optional cfg.warmStore.enable
                # Audience `warm-store`, which the controller's /reserve checks.
                { name = "warm-store-token";
                  projected.sources = [{ serviceAccountToken = { audience = "warm-store"; path = "token"; }; }]; }
              ++ lib.mapAttrsToList (name: sources: { name = "acp-${name}-files"; projected = { inherit sources; }; }) acpSecretVolumes;
            };
          };
        };
      };


      # Agent skills (filename -> markdown) injected per conversation as .goosehints;
      # edit the ConfigMap to change a skill without an image rebuild.
      configMaps = lib.optionalAttrs (allSkills != { }) {
        agent-skills = {
          metadata = { name = "agent-skills"; namespace = cfg.namespace; };
          data = allSkills;
        };
      } // lib.optionalAttrs (cfg.ui.themes != { } || uiDefaultTheme != "scooter") {
        agent-ui-themes = {
          metadata = { name = "agent-ui-themes"; namespace = cfg.namespace; };
          data = { default = uiDefaultTheme; } // lib.mapAttrs' (id: theme: lib.nameValuePair "${id}.json"
            (if builtins.isAttrs theme then builtins.toJSON theme else builtins.readFile theme)) cfg.ui.themes;
        };
      } // lib.optionalAttrs (cfg.deployTools.configFiles != { }) {
        # Deployment config files mounted as a flat dir at /etc/scooter/config in
        # each workspace (SCOOTER_CONFIG_FILES_CONFIGMAP).
        deploy-config-files = {
          metadata = { name = "deploy-config-files"; namespace = cfg.namespace; };
          data = cfg.deployTools.configFiles;
        };
      } // lib.optionalAttrs overlayCmNeeded {
        # Manifest overlays deep-merged onto the generated Sandbox, read by name at
        # create time so an edit takes effect on the next conversation.
        sandbox-manifest-overlay = {
          metadata = { name = "sandbox-manifest-overlay"; namespace = cfg.namespace; };
          # Each key holds a whole patch as YAML; the host merges contrib under consumer,
          # so a deployment can override a contrib's env or volume by name.
          data = lib.optionalAttrs (cfg.deployTools.workspaceManifestOverlay != { }) {
            "overlay.yaml" = builtins.toJSON cfg.deployTools.workspaceManifestOverlay;
          } // lib.optionalAttrs (contribPodOverlay != { }) {
            "contrib.yaml" = builtins.toJSON contribPodOverlay;
          };
        };
      } // lib.optionalAttrs (cfg.observability.otel.enable && cfg.observability.otel.pricing != { }) {
        # Per-model price table in the shape pricing.ts parses; null cached rates are dropped.
        agent-pricing = {
          metadata = { name = "agent-pricing"; namespace = cfg.namespace; };
          data."pricing.json" = builtins.toJSON (
            lib.mapAttrs
              (_model: p:
                { inherit (p) inputPerMillion outputPerMillion; }
                // lib.optionalAttrs (p.cachedReadPerMillion != null) { inherit (p) cachedReadPerMillion; }
                // lib.optionalAttrs (p.cachedWritePerMillion != null) { inherit (p) cachedWritePerMillion; })
              cfg.observability.otel.pricing
          );
        };
      };

      # The `agent-host` Service is the front door every caller uses; it selects the
      # router, which reverse-proxies each request to the pod owning the conversation.
      services.agent-host = {
        metadata = { name = "agent-host"; namespace = cfg.namespace; };
        spec = {
          selector.app = "conversation-router";  # the front door always fronts the router
          ports = [{ port = 8080; targetPort = "agui"; name = "agui"; }]
            # The router's workspace-host listener, for the wildcard Ingress only.
            ++ lib.optional (cfg.ingress.workspaceDomain != "") { port = 8082; targetPort = "sandbox"; name = "sandbox"; };
        };
      };
      # ClusterIP Service selecting the agent-host pods directly: the router's fallback
      # target for unassigned or stale-IP requests.
      services.agent-host-pods = {
        metadata = { name = "agent-host-pods"; namespace = cfg.namespace; };
        spec = {
          selector.app = "agent-host";
          ports = [{ port = 8080; targetPort = "agui"; name = "agui"; }];
        };
      };
    }
    # The PVC is provisioned when the mirror is in use, or kept alive so the Postgres
    # migration can read history out of it.
    (lib.mkIf (cfg.conversationController.historyMirror.enable
               || cfg.conversationController.historyMirror.retainForMigration) (
      let hm = cfg.conversationController.historyMirror; in {
        # Shared ReadWriteMany history-mirror PVC every agent-host pod appends to, from
        # which a reassigned conversation's new host reads its history back.
        persistentVolumeClaims.agent-host-history = {
          metadata = { name = "agent-host-history"; namespace = cfg.namespace; };
          spec = {
            accessModes = [ hm.accessMode ];
            resources.requests.storage = hm.size;
          }
          # The hostPath escape hatch binds to the explicit PV below by class; otherwise
          # the given/default class.
          // (if hm.hostPath != null
              then { storageClassName = "agent-host-history-hostpath"; }
              else lib.optionalAttrs (hm.storageClassName != null) { storageClassName = hm.storageClassName; });
        };
      }
      # Single-node hostPath PV so a ReadWriteMany PVC binds where there is no RWX
      # provisioner.
      // lib.optionalAttrs (hm.hostPath != null) {
        persistentVolumes.agent-host-history = {
          metadata.name = "agent-host-history";
          spec = {
            capacity.storage = hm.size;
            accessModes = [ hm.accessMode ];
            storageClassName = "agent-host-history-hostpath";
            persistentVolumeReclaimPolicy = "Retain";
            hostPath = { path = hm.hostPath; type = "DirectoryOrCreate"; };
          };
        };
      }
    ))
    (lib.mkIf cfg.conversationController.assets.enable (
      let as = cfg.conversationController.assets; in {
      # Dedicated bytes-only assets PVC (metadata lives in Postgres), ReadWriteMany so
      # every replica writes to it.
      persistentVolumeClaims.agent-host-assets = {
        metadata = { name = "agent-host-assets"; namespace = cfg.namespace; };
        spec = {
          accessModes = [ as.accessMode ];
          resources.requests.storage = as.size;
        }
        # The hostPath escape hatch binds to the explicit PV below by class; otherwise
        # the given/default class.
        // (if as.hostPath != null
            then { storageClassName = "agent-host-assets-hostpath"; }
            else lib.optionalAttrs (as.storageClassName != null) { storageClassName = as.storageClassName; });
      };
    }
    # Single-node hostPath PV so a ReadWriteMany assets PVC binds where there is no RWX
    # provisioner.
    // lib.optionalAttrs (cfg.conversationController.assets.hostPath != null) {
      persistentVolumes.agent-host-assets = {
        metadata.name = "agent-host-assets";
        spec = {
          capacity.storage = cfg.conversationController.assets.size;
          accessModes = [ cfg.conversationController.assets.accessMode ];
          storageClassName = "agent-host-assets-hostpath";
          persistentVolumeReclaimPolicy = "Retain";
          hostPath = { path = cfg.conversationController.assets.hostPath; type = "DirectoryOrCreate"; };
        };
      };
    }
    ))
    (lib.mkIf cfg.ui.enable {
      # Conversation UI: nginx serving the assistant-ui build and proxying the
      # agent-host API on the same origin.
      deployments.ui = {
        metadata = { name = "ui"; namespace = cfg.namespace; };
        spec = {
          # Stateless, so several replicas keep the UI up through a node drain.
          replicas = cfg.statelessReplicas;
          selector.matchLabels.app = "ui";
          template = {
            metadata.labels.app = "ui";
            # Rolls the pods when the contrib set changes; nginx reads the file at start.
            metadata.annotations."checksum/contrib-manifest" =
              builtins.hashString "sha256" uiContribManifest;
            spec.containers.ui = {
              name = "ui";
              image = cfg.uiImage;
              imagePullPolicy = cfg.pullPolicy;
              # A static file server, so a small footprint.
              resources = lib.mkDefault {
                requests = { cpu = "10m"; memory = "64Mi"; };
                limits = { memory = "256Mi"; };
              };
              ports = [{ containerPort = 8080; name = "http"; }];
              env = [{
                name = "AGENT_HOST_URL";
                value = "http://agent-host.${cfg.namespace}.svc.cluster.local:8080";
              } {
                # Where nginx proxies contribs' public broker paths (brokerPublicPaths).
                name = "BROKER_URL";
                value = "http://agent-broker.${cfg.namespace}.svc.cluster.local:8080";
              } {
                # client_max_body_size on /agui, sized for scooter.uploads.
                name = "UPLOAD_MAX_BODY";
                value = uploadMaxBody;
              }] ++ lib.optional (cfg.ingress.workspaceDomain != "")
                # nginx lets /chat/<id> be framed only by that conversation's own workspace
                # origin, <label>.<workspaceDomain> (services/ui/image/nginx.nix).
                { name = "WORKSPACE_DOMAIN"; value = cfg.ingress.workspaceDomain; }
              ++ lib.optionals cfg.observability.browserTelemetry.enable [
                # Where nginx forwards /telemetry/, asserted rather than defaulted because
                # a wrong collector URL fails silently.
                (assert lib.assertMsg (cfg.observability.browserTelemetry.collectorUrl != null)
                  "scooter.observability.browserTelemetry.enable = true requires observability.browserTelemetry.collectorUrl to be set (e.g. http://alloy-singleton.monitoring.svc.cluster.local:4318 for the Grafana k8s-monitoring chart). There is no safe default: a wrong collector URL discards telemetry silently.";
                  {
                    name = "OTEL_COLLECTOR_URL";
                    value = cfg.observability.browserTelemetry.collectorUrl;
                  })
              ];
              volumeMounts = [{ name = "contrib-manifest"; mountPath = "/etc/scooter-ui/contrib"; readOnly = true; }];
              readinessProbe.httpGet = { path = "/"; port = "http"; };
              # Keep serving until the ingress drops this endpoint.
              lifecycle.preStop.sleep.seconds = 5;
            };
            # Covers preStop plus nginx's 15s SHUTDOWN_TIMEOUT.
            spec.terminationGracePeriodSeconds = 30;
            spec.volumes = [{ name = "contrib-manifest"; configMap.name = "ui-contrib-manifest"; }];
          };
        };
      };

      configMaps.ui-contrib-manifest = {
        metadata = { name = "ui-contrib-manifest"; namespace = cfg.namespace; };
        data."manifest.json" = uiContribManifest;
      };

      services.ui = {
        metadata = { name = "ui"; namespace = cfg.namespace; };
        spec = {
          selector.app = "ui";
          ports = [{ port = 8080; targetPort = "http"; name = "http"; }];
        };
      };
    })
    (lib.mkIf cfg.ingress.enable {
      # The chat/API Ingress: all controller-specific config, including auth and the
      # trusted identity header, comes from `annotations`, and the module gates
      # nothing itself.
      ingresses.agent-host = {
        metadata = {
          name = "agent-host";
          namespace = cfg.namespace;
          # ingress-nginx has its own 1m body limit, so it gets the uploads-derived one
          # (an explicit annotation wins). Other controllers are documented on
          # scooter.uploads.maxFileBytes.
          annotations =
            lib.optionalAttrs (cfg.ingress.className == "nginx") {
              "nginx.ingress.kubernetes.io/proxy-body-size" = uploadMaxBody;
            }
            // cfg.ingress.annotations;
        };
        spec = {
          ingressClassName = lib.mkIf (cfg.ingress.className != "") cfg.ingress.className;
          rules = [(
            # Omit `host` when unset, since a host-less rule is a valid catch-all while
            # `host: ""` is rejected by some controllers.
            lib.optionalAttrs (cfg.ingress.host != "") { host = cfg.ingress.host; }
            // {
              http.paths = [{
                path = "/";
                pathType = "Prefix";
                backend.service = { name = ingressBackend; port.number = 8080; };
              }] ++ ingressBrokerPaths;
            }
          )];
          # Only emit a tls entry when there is a host to name.
          tls = lib.optionals (cfg.ingress.tls && cfg.ingress.host != "") [
            ({ hosts = [ cfg.ingress.host ]; }
              // lib.optionalAttrs (cfg.ingress.tlsSecretName != "") {
                secretName = cfg.ingress.tlsSecretName;
              })
          ];
        };
      };
    })
    # The per-conversation service origins: `*.<workspaceDomain>` straight to the
    # conversation-router's workspace listener (port `sandbox` on the `agent-host`
    # Service). That listener serves a conversation's web services and nothing else,
    # so no other router endpoint is reachable through the wildcard host.
    (lib.mkIf (cfg.ingress.enable && cfg.ingress.workspaceDomain != "") {
      ingresses.sandbox-services = {
        metadata = {
          name = "sandbox-services";
          namespace = cfg.namespace;
          annotations = cfg.ingress.workspaceAnnotations;
        };
        spec = {
          ingressClassName = lib.mkIf (cfg.ingress.className != "") cfg.ingress.className;
          rules = [{
            host = "*.${cfg.ingress.workspaceDomain}";
            http.paths = [{
              path = "/";
              pathType = "Prefix";
              backend.service = { name = "agent-host"; port.name = "sandbox"; };
            }];
          }];
          tls = lib.optionals cfg.ingress.tls [
            ({ hosts = [ "*.${cfg.ingress.workspaceDomain}" ]; }
              // lib.optionalAttrs (cfg.ingress.workspaceTlsSecretName != "") {
                secretName = cfg.ingress.workspaceTlsSecretName;
              })
          ];
        };
      };
    })
    # The webhooks receiver gets its own Ingress in webhooks.nix, with no auth since
    # the handlers verify provider signatures themselves.
    ];
  };
}
