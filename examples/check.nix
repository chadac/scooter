# Render check for the example platform config (`nix eval -f examples/check.nix`,
# via `just check-manifests`). Renders examples/kubenix-config.nix and asserts the
# expected resources and wiring are present, catching eval errors and silent
# resource drops that a plain build renders as a valid-but-wrong manifest set.
let
  flake = builtins.getFlake (toString ../.);
  system = builtins.currentSystem;
  # The vended entry point: it loads platform.nix and the image modules.
  evalPlatform = { module }: flake.lib.evalPlatform { inherit system module; };

  platform = evalPlatform {
    module = ./kubenix-config.nix;
  };

  res = platform.config.kubernetes.resources;

  # resource-kind -> names the platform must render with all features enabled.
  expect = {
    # byoc-controller renders from `byoc.enable = true` alone.
    deployments = [ "agent-host" "agent-broker" "agent-webhooks" "ui" "warm-store-controller" "byoc-controller" ];
    services = [ "agent-host" "agent-host-pods" "agent-broker" "agent-webhooks" "ui" ];
    # deploy-config-files is the deployTools.configFiles ConfigMap.
    configMaps = [ "agent-skills" "deploy-config-files" ];
  };

  missingFor = kind: want:
    let have = builtins.attrNames (res.${kind} or { });
    in builtins.filter (n: !(builtins.elem n have)) want;

  problems = builtins.concatLists (builtins.attrValues (builtins.mapAttrs
    (kind: want: map (n: "${kind}.${n}") (missingFor kind want))
    expect));

  haveDeps = builtins.concatStringsSep ", " (builtins.attrNames (res.deployments or { }));

  # The datadog provider must wire its secret env into the broker, or it stays disabled.
  brokerEnv =
    let ctrs = builtins.attrValues (res.deployments.agent-broker.spec.template.spec.containers or { });
    in builtins.concatMap (c: c.env or [ ]) ctrs;
  ddWired = builtins.any (e: e.name == "DATADOG_API_KEY") brokerEnv;
  ddProblems = if ddWired then [ ] else [ "broker.env.DATADOG_API_KEY (datadog provider not wired)" ];

  # Same for airtable.
  atProblems = if builtins.any (e: e.name == "AIRTABLE_TOKEN") brokerEnv then [ ]
    else [ "broker.env.AIRTABLE_TOKEN (airtable provider not wired)" ];

  # Same for google.
  googleProblems = if builtins.any (e: e.name == "GOOGLE_SERVICE_ACCOUNT_JSON") brokerEnv then [ ]
    else [ "broker.env.GOOGLE_SERVICE_ACCOUNT_JSON (google provider not wired)" ];

  # Bedrock's typed region/models defaults reach the broker's backend config.
  imagegenBedrock = (builtins.fromJSON (builtins.head (map (e: e.value)
    (builtins.filter (e: e.name == "IMAGEGEN_BACKENDS_JSON") brokerEnv) ++ [ "{}" ]))).bedrock or { };
  imagegenGemini = (builtins.fromJSON (builtins.head (map (e: e.value)
    (builtins.filter (e: e.name == "IMAGEGEN_BACKENDS_JSON") brokerEnv) ++ [ "{}" ]))).gemini or { };
  imagegenProblems = (if (imagegenBedrock.models or null) == [ "stability.stable-image-core-v1:1" ] && (imagegenBedrock.region or null) == "us-west-2" then [ ]
    else [ "broker.env.IMAGEGEN_BACKENDS_JSON lacks bedrock's default models/region" ])
    ++ (if (imagegenGemini.models or null) == [ "gemini-nano-banana-2.1" ] && !(imagegenGemini ? apiKeySecret) then [ ]
    else [ "broker.env.IMAGEGEN_BACKENDS_JSON lacks gemini's default models, or carries its apiKeySecret" ])
    ++ (if builtins.any (e: e.name == "GEMINI_API_KEY"
          && (e.valueFrom.secretKeyRef or { }) == { name = "imagegen-gemini"; key = "GEMINI_API_KEY"; }) brokerEnv then [ ]
    else [ "broker.env.GEMINI_API_KEY is not the imagegen-gemini secret" ]);

  # GitHub owners reach both the broker and webhooks.
  ghOwnersProblems =
    let
      webhooksEnv = builtins.concatMap (c: c.env or [ ])
        (builtins.attrValues (res.deployments.agent-webhooks.spec.template.spec.containers or { }));
      owners = env: map (e: e.value or "") (builtins.filter (e: e.name == "GITHUB_APP_OWNERS") env);
    in
    (if owners brokerEnv == [ "my-user,my-org" ] then [ ] else [ "broker.env.GITHUB_APP_OWNERS is not my-user,my-org" ])
    ++ (if owners webhooksEnv == [ "my-user,my-org" ] then [ ] else [ "webhooks.env.GITHUB_APP_OWNERS is not my-user,my-org" ])
    ++ (if builtins.any (e: e.name == "GITHUB_APP_INSTALLATION_ID" && (e.value or "") == "") brokerEnv
        then [ "broker.env.GITHUB_APP_INSTALLATION_ID renders empty, which fails the int parse" ] else [ ]);

  # Web search: each enabled provider's key reaches the broker from its own secret,
  # several providers render together, and keyless duckduckgo renders its switch.
  searchKeyRef = env:
    let m = builtins.filter (e: e.name == env) brokerEnv;
    in if m == [ ] then { } else ((builtins.head m).valueFrom.secretKeyRef or { });
  searchProblems =
    (if (searchKeyRef "BRAVE_SEARCH_API_KEY").name or "" == "brave-search-key" then [ ]
     else [ "broker.env.BRAVE_SEARCH_API_KEY (brave.enable = true not wired, so the agent has no brave_web_search)" ])
    ++ (if (searchKeyRef "KAGI_API_KEY").name or "" == "kagi-search-key" then [ ]
        else [ "broker.env.KAGI_API_KEY (kagi.enable = true not wired — two search providers must both render)" ])
    ++ (if builtins.any (e: e.name == "DUCKDUCKGO_ENABLED" && (e.value or "") == "true") brokerEnv then [ ]
        else [ "broker.env.DUCKDUCKGO_ENABLED (duckduckgo.enable = true not wired, so the keyless provider stays off)" ]);

  # Static shares: the broker must carry a public base URL derived from ingress.host.
  sharesEnvVal = name: let m = builtins.filter (e: e.name == name) brokerEnv; in if m == [ ] then "" else (builtins.head m).value;
  sharesProblems =
    (if builtins.match "https://.+" (sharesEnvVal "SHARES_PUBLIC_BASE_URL") != null then [ ]
        else [ "broker.env.SHARES_PUBLIC_BASE_URL (should derive from ingress.host)" ])
    ++ map (t: "migrate.env.DB_COPIES lacks contrib_shares:${t}:broker — published shares would be left behind in broker")
      (builtins.filter (t: !hasWord "contrib_shares:${t}:broker" (toString (contribEnvValue migrateEnv "DB_COPIES")))
        [ "static_shares" "static_share_versions" ])
    ++ (if contribEnvValue legacySharesEnv "SHARES_PUBLIC_BASE_URL" == "https://legacy.example.com" then [ ]
        else [ "scooter.broker.shares.* no longer reaches contribs.shares — an existing deployment's config is dropped" ])
    ++ (if brokerPathsAt res == [ ] then [ ]
        else [ "ingress routes /s/ to the broker with the UI on — the UI's nginx proxies it" ])
    ++ (if brokerPathsAt (uiOffRes { }) == [ "/s/" ] then [ ]
        else [ "ui-off: the Ingress lacks /s/ -> agent-broker, so share links 404" ])
    ++ (if brokerPathsAt (uiOffRes ({ lib, ... }: { contribs.shares.enable = lib.mkForce false; })) == [ ] then [ ]
        else [ "ui-off, shares disabled: the Ingress still routes /s/ to the broker" ]);
  # The main Ingress's paths that go to the broker.
  brokerPathsAt = r: map (p: p.path) (builtins.filter (p: p.backend.service.name == "agent-broker")
    (builtins.concatMap (rule: rule.http.paths) r.ingresses.agent-host.spec.rules));
  uiOffRes = extra: (evalPlatform {
    module = { lib, ... }: {
      imports = [ ./kubenix-config.nix extra ];
      scooter.ui.enable = lib.mkForce false;
    };
  }).config.kubernetes.resources;
  # The pre-contrib option path still configures the contrib.
  legacySharesEnv = deployEnv (evalPlatform {
    module = { ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.broker.shares.publicBaseUrl = "https://legacy.example.com";
    };
  }).config.kubernetes.resources "agent-broker";

  # deployTools.configFiles must render its ConfigMap and tell the agent-host to mount it.
  hostEnv =
    let ctrs = builtins.attrValues (res.deployments.agent-host.spec.template.spec.containers or { });
    in builtins.concatMap (c: c.env or [ ]) ctrs;
  cfWired = builtins.any (e: e.name == "SCOOTER_CONFIG_FILES_CONFIGMAP") hostEnv;
  cfHasFile = (res.configMaps.deploy-config-files.data or { }) ? "nix.conf";
  cfProblems =
    (if cfWired then [ ] else [ "host.env.SCOOTER_CONFIG_FILES_CONFIGMAP (configFiles not wired)" ])
    ++ (if cfHasFile then [ ] else [ "configMaps.deploy-config-files.data.nix.conf (file missing)" ]);

  # ui.themes renders its ConfigMap, mounted where agent-host reads it.
  hostMounts = builtins.concatMap (c: c.volumeMounts or [ ])
    (builtins.attrValues (res.deployments.agent-host.spec.template.spec.containers or { }));
  themeProblems =
    (if (res.configMaps.agent-ui-themes.data or { }) ? "high-contrast.json" then [ ] else [ "configMaps.agent-ui-themes.data.high-contrast.json (theme missing)" ])
    ++ (if builtins.any (m: m.name == "themes" && m.mountPath == "/etc/scooter/themes") hostMounts then [ ] else [ "agent-host volumeMount themes at /etc/scooter/themes" ])
    ++ (if (res.configMaps.agent-ui-themes.data.default or null) == "high-contrast" then [ ] else [ "configMaps.agent-ui-themes.data.default (ui.defaultTheme not rendered)" ])
    ++ (if themeDefaultRenders "nope" then [ "ui.defaultTheme accepted an id that isn't a theme" ] else [ ])
    ++ (if themeDefaultRenders "scooter" then [ ] else [ "ui.defaultTheme rejected the built-in" ]);
  themeDefaultRenders = id: let r = (evalPlatform {
    module = { lib, ... }: { imports = [ ./kubenix-config.nix ]; scooter.ui.defaultTheme = lib.mkForce id; };
  }).config.kubernetes.resources;
  in (builtins.tryEval (builtins.deepSeq r.configMaps true)).success;

  # A workspace can reach the broker but not the agent-host, so workspace-shaping config
  # must stay off the broker.
  sandboxShapingEnv = [
    "WORKSPACE_IMAGE" "WORKSPACE_PULL_POLICY" "WORKSPACE_RUNTIME_CLASS" "WORKSPACE_VOLUME_CLAIMS" "WORKSPACE_RESOURCES"
    "WORKSPACE_SIZES_JSON" "WORKSPACE_MANIFEST_OVERLAY_CONFIGMAP" "WORKSPACE_VOLUME_MAX_STORAGE" "WORKSPACE_VOLUME_AUTO_MAX_STORAGE"
    "SCOOTER_CONFIGMAP" "SCOOTER_CONFIG_FILES_CONFIGMAP" "SCOOTER_TOKEN_AUDIENCES" "SCOOTER_ENV"
  ];
  oneEntrypointProblems =
    map (n: "broker.env.${n} — workspace-shaping env belongs to the agent-host")
      (builtins.filter (n: builtins.any (e: e.name == n) brokerEnv) sandboxShapingEnv)
    ++ (if (res.roles or { }) ? agent-broker-sandbox
        then [ "roles.agent-broker-sandbox — the broker must not hold Sandbox/SA/PVC RBAC" ] else [ ])
    ++ (if builtins.any (e: e.name == "WORKSPACE_PULL_POLICY") hostEnv then [ ]
        else [ "host.env.WORKSPACE_PULL_POLICY (a side-loaded cluster ImagePullBackOffs every workspace)" ])
    ++ (if builtins.any (e: e.name == "WORKSPACE_SIZES_JSON") hostEnv then [ ]
        else [ "host.env.WORKSPACE_SIZES_JSON (the size picker and the agent's resize tools see no presets)" ]);

  # The fields a seamless rollout depends on: surge strategy and an emptyDir state
  # volume.
  ahDep = res.deployments.agent-host.spec or { };
  ahStrategy = ahDep.strategy or { };
  ahRolling = ahStrategy.rollingUpdate or { };
  stateVol = builtins.head (builtins.filter (v: v.name == "state")
    (res.deployments.agent-host.spec.template.spec.volumes or [ ]) ++ [ { } ]);
  rolloutProblems =
    (if (ahStrategy.type or "") == "RollingUpdate" then [ ] else [ "agent-host.strategy.type != RollingUpdate (needs surge, not Recreate/STS)" ])
    ++ (if (ahRolling.maxUnavailable or null) == 0 then [ ] else [ "agent-host.strategy.maxUnavailable != 0 (a rollout would drop capacity)" ])
    ++ (if (ahRolling.maxSurge or null) == 1 then [ ] else [ "agent-host.strategy.maxSurge != 1 (no new-pod-before-old-drains)" ])
    ++ (if (stateVol ? emptyDir) then [ ] else [ "agent-host `state` volume is not an emptyDir (a per-pod PVC blocks surge via Multi-Attach)" ]);

  # A drain must not evict all of a Deployment's replicas.
  renderedOf = p: kind: builtins.listToAttrs (map (o: { name = o.metadata.name; value = o; })
    (builtins.filter (o: o.kind == kind) p.config.kubernetes.generated.items));
  spreadKeys = dep: map (c: c.topologyKey)
    (builtins.filter (c: c.whenUnsatisfiable == "ScheduleAnyway" && c.labelSelector == { matchLabels = dep.spec.selector.matchLabels; })
      (dep.spec.template.spec.topologySpreadConstraints or [ ]));
  noSpreadPlatform = evalPlatform {
    module = { lib, ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.availability.deployments = lib.mkForce [ ];
    };
  };
  unrenderedPlatform = evalPlatform {
    module = { lib, ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.availability.deployments = lib.mkForce [ "agent-host" "not-rendered" ];
    };
  };
  availabilityProblems =
    let
      deps = renderedOf platform "Deployment";
      pdbs = renderedOf platform "PodDisruptionBudget";
      spread = [ "agent-host" "conversation-router" "agent-broker" "agent-scheduler" "agent-webhooks" "ui" ];
      single = [ "agent-shared-db" "warm-store-controller" "byoc-controller" ];
    in
    builtins.concatMap (n:
      (if (pdbs.${n}.spec or { }) == { maxUnavailable = 1; selector.matchLabels = deps.${n}.spec.selector.matchLabels; } then [ ]
       else [ "${n}: no PodDisruptionBudget with maxUnavailable 1 over its pods (a drain evicts every replica)" ])
      ++ (if spreadKeys deps.${n} == [ "kubernetes.io/hostname" "topology.kubernetes.io/zone" ] then [ ]
          else [ "${n}: no soft topology spread over hostname and zone (replicas share a node)" ]))
      spread
    ++ map (n: "${n}: a Recreate/singleton Deployment got a PDB or spread")
      (builtins.filter (n: pdbs ? ${n} || spreadKeys deps.${n} != [ ]) single)
    ++ (if builtins.attrNames (renderedOf unrenderedPlatform "PodDisruptionBudget") == [ "agent-host" ] then [ ]
        else [ "availability: a listed but unrendered Deployment got a PDB" ])
    ++ (if renderedOf noSpreadPlatform "PodDisruptionBudget" == { }
          && builtins.all (d: !(d.spec.template.spec ? topologySpreadConstraints))
            (builtins.attrValues (renderedOf noSpreadPlatform "Deployment")) then [ ]
        else [ "availability.deployments = [ ] still renders PDBs or topology spread" ]);

  # The model catalog must render AGENT_MODELS_JSON and a derived GOOSE_MODEL into
  # the agent-host env, which the example's fakeAgent gates off, so render a non-fake
  # platform.
  modelPlatform = evalPlatform {
    module = { lib, ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.fakeAgent = lib.mkForce false;
      scooter.agent.availableModels.goose."us.anthropic.claude-opus-4-8".contextLimit = 1000000;
      scooter.agent.env.GOOSE_MAX_TURNS = "200";
      scooter.agent.envPassthrough = [ "GOOSE_TOOLSHIM" ];
    };
  };
  mHostEnv =
    let ctrs = builtins.attrValues (modelPlatform.config.kubernetes.resources.deployments.agent-host.spec.template.spec.containers or { });
    in builtins.concatMap (c: c.env or [ ]) ctrs;
  mEnvVal = name: let m = builtins.filter (e: e.name == name) mHostEnv; in if m == [ ] then "" else (builtins.head m).value;
  modelsJson = mEnvVal "AGENT_MODELS_JSON";
  gooseModel = mEnvVal "GOOSE_MODEL";
  parsedModels = if modelsJson == "" then [ ] else builtins.fromJSON modelsJson;
  sonnetEntry = builtins.filter (m: m.id == "us.anthropic.claude-sonnet-4-6") parsedModels;
  mdProblems =
    (if parsedModels != [ ] then [ ] else [ "host.env.AGENT_MODELS_JSON (model catalog not rendered)" ])
    ++ (if gooseModel == "us.anthropic.claude-sonnet-4-6" then [ ]
        else [ "GOOSE_MODEL should be the default (sonnet), got '${gooseModel}'" ])
    ++ (if sonnetEntry != [ ] && (builtins.head sonnetEntry).default && (builtins.head sonnetEntry).hint != "" then [ ]
        else [ "AGENT_MODELS_JSON: sonnet should be default:true with a hint" ])
    ++ (if (builtins.head (opusEntry ++ [ { } ])).contextLimit or null == 1000000 then [ ]
        else [ "AGENT_MODELS_JSON: opus should carry contextLimit 1000000" ])
    ++ (if sonnetEntry != [ ] && !((builtins.head sonnetEntry) ? contextLimit) then [ ]
        else [ "AGENT_MODELS_JSON: sonnet declares no contextLimit, so it must render none" ])
    ++ (if mEnvVal "GOOSE_MAX_TURNS" == "200" then [ ]
        else [ "agent.env.GOOSE_MAX_TURNS not rendered onto the agent-host" ])
    ++ (if mEnvVal "AGENT_ENV_PASSTHROUGH" == "GOOSE_TOOLSHIM,GOOSE_MAX_TURNS" then [ ]
        else [ "AGENT_ENV_PASSTHROUGH should be 'GOOSE_TOOLSHIM,GOOSE_MAX_TURNS', got '${mEnvVal "AGENT_ENV_PASSTHROUGH"}'" ])
    ++ (let ctrs = builtins.attrValues (clashPlatform.config.kubernetes.resources.deployments.agent-host.spec.template.spec.containers or { });
        in if !(builtins.tryEval (builtins.deepSeq (map (c: c.env or [ ]) ctrs) true)).success then [ ]
           else [ "agent.env.GOOSE_PROVIDER should throw (the platform already sets it)" ]);
  opusEntry = builtins.filter (m: m.id == "us.anthropic.claude-opus-4-8") parsedModels;
  clashPlatform = evalPlatform {
    module = { lib, ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.fakeAgent = lib.mkForce false;
      scooter.agent.env.GOOSE_PROVIDER = "anthropic";
    };
  };

  # With no `goose` provider group the global default falls through to a provider's
  # explicit `default`, which here is `claude-opus-5` even though `claude-fable-5`
  # sorts ahead of it.
  noGoosePlatform = evalPlatform {
    module = { lib, ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.fakeAgent = lib.mkForce false;
      scooter.agent.availableModels = lib.mkForce {
        "claude-code"."claude-opus-5" = { default = true; };
        "claude-code"."claude-fable-5" = { };
        byoc."claude-opus-5" = { default = true; };
        byoc."claude-fable-5" = { };
      };
    };
  };
  ngHostEnv =
    let ctrs = builtins.attrValues (noGoosePlatform.config.kubernetes.resources.deployments.agent-host.spec.template.spec.containers or { });
    in builtins.concatMap (c: c.env or [ ]) ctrs;
  ngEnvVal = name: let m = builtins.filter (e: e.name == name) ngHostEnv; in if m == [ ] then "" else (builtins.head m).value;
  ngGooseModel = ngEnvVal "GOOSE_MODEL";
  ngModels = let j = ngEnvVal "AGENT_MODELS_JSON"; in if j == "" then [ ] else builtins.fromJSON j;
  ngOpus = builtins.filter (m: m.id == "claude-opus-5") ngModels;
  ngProblems =
    (if ngGooseModel == "claude-opus-5" then [ ]
     else [ "no-goose: GOOSE_MODEL should fall through to the per-provider default (claude-opus-5), got '${ngGooseModel}'" ])
    ++ (if ngOpus != [ ] && (builtins.head ngOpus).default then [ ]
        else [ "no-goose: AGENT_MODELS_JSON claude-opus-5 should be default:true" ])
    ++ (if ngOpus != [ ] && (builtins.head ngOpus).priorities == { byoc = 100; claude-code = 100; } then [ ]
        else [ "no-goose: `default = true` should render as priority 100 per provider" ]);

  # Equal top priorities both render as defaults, so the agent-host samples between them.
  tiePlatform = evalPlatform {
    module = { lib, ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.fakeAgent = lib.mkForce false;
      scooter.agent.availableModels = lib.mkForce {
        "claude-code"."claude-opus-5" = { priority = 50; };
        "claude-code"."claude-fable-5" = { priority = 50; };
        "claude-code"."claude-haiku-5" = { };
      };
    };
  };
  tieModels =
    let ctrs = builtins.attrValues (tiePlatform.config.kubernetes.resources.deployments.agent-host.spec.template.spec.containers or { });
        env = builtins.filter (e: e.name == "AGENT_MODELS_JSON") (builtins.concatMap (c: c.env or [ ]) ctrs);
    in if env == [ ] then [ ] else builtins.fromJSON (builtins.head env).value;
  tieDefaults = map (m: m.id) (builtins.filter (m: m.defaultFor == [ "claude-code" ]) tieModels);
  ngProblems' = ngProblems
    ++ (if tieDefaults == [ "claude-fable-5" "claude-opus-5" ] then [ ]
        else [ "priority tie: both priority-50 models should be claude-code defaults, got ${builtins.toJSON tieDefaults}" ]);

  # contribs.aws must stamp a checksum/aws-accounts annotation on the broker pod
  # template, so editing an account rolls the pod.
  brokerAnno = res.deployments.agent-broker.spec.template.metadata.annotations or { };
  awsChecksumWired = brokerAnno ? "checksum/aws-accounts";
  csProblems = if awsChecksumWired then [ ]
    else [ "broker.template.annotations.checksum/aws-accounts (config-rollout annotation missing)" ];

  # Both shared-Postgres probes must carry a generous timeout, since the 1s default
  # restart-loops the DB under load.
  dbCtr = platform.config.kubernetes.resources.deployments.agent-shared-db.spec.template.spec.containers.postgres;
  dbTimeoutOk = (dbCtr.livenessProbe.timeoutSeconds or 1) >= 3 && (dbCtr.readinessProbe.timeoutSeconds or 1) >= 3;
  dbProblems = if dbTimeoutOk then [ ]
    else [ "postgres probe timeoutSeconds too tight (< 3s) — the 1s default caused a restart-loop outage" ];

  # The pooler knows every role; session clients bypass it.
  poolerDep = res.deployments.agent-shared-db-pooler or null;
  poolerSecrets = if poolerDep == null then [ ] else
    map (e: e.valueFrom.secretKeyRef.name)
      (builtins.concatMap (c: c.env or [ ]) poolerDep.spec.template.spec.initContainers);
  envOfDep = dep: builtins.concatMap (c: c.env or [ ])
    (builtins.attrValues (res.deployments.${dep}.spec.template.spec.containers or { }));
  envValue = env: name: map (e: e.value or "") (builtins.filter (e: e.name == name) env);
  pooledHost = platform.config.scooter.postgres.host;
  directHost = platform.config.scooter.postgres.directHost;
  pooledSecrets = nixpkgsLib.unique (builtins.concatMap (w:
    let env = builtins.concatMap (c: c.env or [ ]) (containersOf w);
    in if builtins.any (e: builtins.match ".*DB_HOST" e.name != null && (e.value or "") == pooledHost) env
       then builtins.filter (n: nixpkgsLib.hasPrefix "agent-pg-" n)
         (map (e: e.valueFrom.secretKeyRef.name or "") env)
       else [ ]) allWorkloads);
  poolerProblems =
    if poolerDep == null then [ "deployments.agent-shared-db-pooler missing (postgres.pooler.enable defaults to true in-cluster)" ] else
    map (s: "pooler userlist lacks ${s}, so that consumer's logins fail at PgBouncer")
      (builtins.filter (s: !(builtins.elem s poolerSecrets)) pooledSecrets)
    ++ (if envValue (envOfDep "agent-host") "AGENT_HOST_DB_HOST" == [ pooledHost ] then [ ]
        else [ "agent-host AGENT_HOST_DB_HOST is not the pooler" ])
    ++ (if envValue (envOfDep "agent-host") "AGENT_HOST_DB_LISTEN_HOST" == [ directHost ] then [ ]
        else [ "agent-host AGENT_HOST_DB_LISTEN_HOST is not the server — its LISTEN breaks under transaction pooling" ])
    ++ (if envValue (envOfDep "conversation-router") "AGENT_HOST_DB_HOST" == [ directHost ] then [ ]
        else [ "conversation-router AGENT_HOST_DB_HOST is not the server — its push loops LISTEN" ])
    ++ (if builtins.any (nixpkgsLib.hasInfix "kill -INT 1")
          (poolerDep.spec.template.spec.containers.pgbouncer.lifecycle.preStop.exec.command or [ ]) then [ ]
        else [ "pooler has no SIGINT preStop — SIGTERM waits on pooled clients until SIGKILL drops their queries" ]);

  # With the chat ingress disabled but a host set, PUBLIC_URL and AGENT_MANAGER_URL
  # must still populate from the host while no chat Ingress renders.
  ingressOffPlatform = evalPlatform {
    module = { lib, ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.ingress.enable = lib.mkForce false;
    };
  };
  ioRes = ingressOffPlatform.config.kubernetes.resources;
  envVal = dep: name:
    let
      # Look in both workload kinds.
      workload = ioRes.deployments.${dep} or ioRes.statefulSets.${dep} or null;
      ctrs = builtins.attrValues (workload.spec.template.spec.containers or { });
      env = builtins.concatMap (c: c.env or [ ]) ctrs;
      m = builtins.filter (e: e.name == name) env;
    in if m == [ ] then "" else (builtins.head m).value;
  publicUrlSet = builtins.match "https://.+" (envVal "agent-host" "PUBLIC_URL") != null;
  managerUrlSet = builtins.match "https://.+" (envVal "agent-webhooks" "AGENT_MANAGER_URL") != null;
  noChatIngress = !(ioRes.ingresses.agent-host or null != null);
  puProblems =
    (if publicUrlSet then [ ] else [ "ingress-disabled: PUBLIC_URL empty (should derive from host)" ])
    ++ (if managerUrlSet then [ ] else [ "ingress-disabled: AGENT_MANAGER_URL empty (should derive from host)" ])
    ++ (if noChatIngress then [ ] else [ "ingress-disabled: a chat Ingress was rendered anyway (competing router)" ]);

  # A production render must carry none of modules/testing.nix's affordances, asserted
  # on the rendered manifest rather than the option plumbing.
  prodPlatform = evalPlatform {
    module = { ... }: { imports = [ ./kubenix-config.nix ]; };
  };
  prodRes = prodPlatform.config.kubernetes.resources;
  prodHostEnv =
    let ctrs = builtins.attrValues (prodRes.deployments.agent-host.spec.template.spec.containers or { });
    in builtins.concatMap (c: c.env or [ ]) ctrs;
  hasEnv = name: builtins.any (e: e.name == name) prodHostEnv;
  # The example sets fakeAgent directly; what matters is that the testing module's
  # own artifacts never appear without importing it.
  testProblems =
    (if !(prodRes.configMaps ? agent-testing-marker) then [ ]
     else [ "production render carries the agent-testing-marker ConfigMap (testing.nix leaked in)" ])
    ++ (if !(prodPlatform.options.scooter ? testing) then [ ]
        else [ "scooter.testing option exists WITHOUT importing modules/testing.nix (a deploy could set it)" ]);

  # The scheduler must render its Deployment and carry its tick.
  schedEnv =
    let ctrs = builtins.attrValues (res.deployments.agent-scheduler.spec.template.spec.containers or { });
    in builtins.concatMap (c: c.env or [ ]) ctrs;
  schedProblems =
    (if res.deployments ? agent-scheduler then [ ]
     else [ "deployments.agent-scheduler (scheduler.enable = true rendered nothing)" ])
    ++ (if builtins.any (e: e.name == "SCHEDULER_TICK_SECONDS" || e.name == "TICK_SECONDS") schedEnv
        then [ ] else [ "scheduler.env tick (scheduler cannot know its cadence)" ]);

  # The agent-host must be told metrics are on and receive the OTLP endpoint from otel.env.
  otelProblems =
    (if builtins.any (e: e.name == "OTEL_METRICS_ENABLED") hostEnv then [ ]
     else [ "host.env.OTEL_METRICS_ENABLED (observability.otel.enable = true not wired)" ])
    ++ (if builtins.any (e: e.name == "OTEL_EXPORTER_OTLP_ENDPOINT") hostEnv then [ ]
        else [ "host.env.OTEL_EXPORTER_OTLP_ENDPOINT (otel.env not passed through)" ]);

  # Coverage guard: every top-level scooter.* namespace the example never sets means
  # the reference config fell behind, except the listed defaults.
  allNamespaces = builtins.attrNames (platform.options.scooter or { });
  exampleText = builtins.readFile ./kubenix-config.nix;
  # Exempt: on-by-default or implicitly provisioned services, a one-shot upgrade
  # path, deployment-specific image/identity knobs, readOnly derived options (dbSpec),
  # the contrib seams (db, approvals) that the seam checks below cover more strongly,
  # and renamed aliases.
  coverageExempt = [
    "conversationController" "postgres" "legacyStateMigration"
    "workspaceStorageClass" "serviceAccountRoleArn"
    # TODO(remove next release): renamed to scooter.workspace.*
    "sandboxImage" "sandboxRuntimeClass" "sandboxUserNamespace" "allowUnconfinedSandbox" "sandboxGpuResource"
    "sandboxSizes" "sandboxResources" "sandboxUpdatePolicy" "sandboxPod" "sandbox"
    "agentHostImage" "uiImage"
    "db" "dbSpec" "approvals"
    # internal output of modules/contrib-db.nix, not a deployer setting
    "contribDbEnv"
    # internal output of modules/schema-gate.nix
    "schemaGate"
    # internal output of modules/roles.nix
    "rolesJson" "unfillableRoles"
    # declared per-service module; a deployer overrides a ref, not the tree
    "images" "imagesContentTag"
    # the build itself; set only to patch a package
    "packages" "config"
  ];
  uncovered = builtins.filter
    (n: !(builtins.elem n coverageExempt)
        && builtins.match ".*[^a-zA-Z]${n}[^a-zA-Z].*" exampleText == null)
    allNamespaces;
  coverageProblems = map (n: "example never sets scooter.${n} (add it, or add to coverageExempt with a reason)") uncovered;

  # Same guard for `contribs.*`, exempting no-option and unshipped contribs. Only the
  # registry's: a deployment-declared one (a tokenproxy) is configured by definition.
  contribNames = builtins.filter (n: bareContribs ? ${n}) (builtins.attrNames platform.config.contribs);
  # Own options = resolved fields minus the shared spec's.
  bareContribs = (nixpkgsLib.evalModules {
    specialArgs = { lib = nixpkgsLib; };
    modules = [ ../contrib/all-modules.nix ];
  }).config.contribs;
  specFields = builtins.attrNames (nixpkgsLib.evalModules {
    specialArgs = { lib = nixpkgsLib; name = "schema"; };
    modules = [ ../contrib/submodule.nix ];
  }).options;
  ownOptions = n: nixpkgsLib.subtractLists specFields (builtins.attrNames bareContribs.${n});
  uncoveredContribs = builtins.filter
    (n: platform.config.contribs.${n}.enable
        && ownOptions n != [ ]
        && builtins.match ".*[^a-zA-Z]${n}[^a-zA-Z].*" exampleText == null)
    contribNames;
  contribCoverageProblems = map
    (n: "example never sets contribs.${n} (it declares ${builtins.toString (ownOptions n)} — configure it, or stop shipping it)")
    uncoveredContribs;

  # A skill ships iff its contrib is built.
  skillsWith = contribOverride: let
    e = evalPlatform {
      module = { lib, ... }: {
        imports = [ ./kubenix-config.nix ];
        contribs = contribOverride lib;
      };
    };
    cms = e.config.kubernetes.resources.configMaps or { };
  in if cms ? agent-skills then builtins.attrNames cms.agent-skills.data else [ ];
  # mkForce the whole attr: dropping a contrib drops its config.
  gateProblems = file: name: let
    shipped = builtins.elem file (skillsWith (lib: { ${name}.enable = lib.mkForce true; }));
    unshippedShips = builtins.elem file
      (skillsWith (lib: { ${name} = lib.mkForce { enable = false; }; }));
  in (if shipped then [ ] else [ "${file} missing when contribs.${name}.enable = true" ])
     ++ (if unshippedShips then [ "${file} SHIPPED when contribs.${name}.enable = false (it is not in the image)" ] else [ ]);
  # Driven off the render's own `contribs` tree, the set platform.nix ships from.
  nixpkgsLib = flake.inputs.nixpkgs.lib;
  contribSkills = nixpkgsLib.mapAttrs (_: c: c.skills)
    (nixpkgsLib.filterAttrs (_: c: c.enable && c.skills != { }) platform.config.contribs);
  skillProblems = (if contribSkills != { } then [ ] else
  [ "no contrib ships a skill — this check reads platform.config.contribs, so an EMPTY set means the contribs stopped reaching the platform eval, not that nobody documents anything" ])
  ++ nixpkgsLib.concatLists (nixpkgsLib.mapAttrsToList
    (name: skills: nixpkgsLib.concatMap (file: gateProblems file name) (builtins.attrNames skills))
    contribSkills);

  # A Job's spec.template cannot be patched, so both deploy-time Jobs hash their
  # spec into their name and the hash must move with the spec.
  jobNameOf = p: name: p.config.kubernetes.resources.jobs.${name}.metadata.name or "";
  bumpedMigrator = evalPlatform {
    module = { lib, ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.dbMigrate.image = lib.mkForce "example.test/agent-db-migrator:next";
    };
  };
  bumpedInit = evalPlatform {
    module = { lib, ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.postgres.kubectlImage = lib.mkForce "example.test/kubectl:next";
    };
  };
  isHashed = base: n: builtins.match "${base}-[0-9a-f]{10}" n != null;
  jobImmutabilityProblems = builtins.concatLists (map
    ({ job, bumped, what }:
      let here = jobNameOf platform job; there = jobNameOf bumped job; in
      (if isHashed job here then [ ]
       else [ "jobs.${job}: metadata.name is '${here}', not ${job}-<spec hash> (a fixed name cannot be re-applied after a spec change)" ])
      ++ (if here != there then [ ]
          else [ "jobs.${job}: changing ${what} did NOT change the name ('${here}') — the next upgrade patches an immutable spec.template and fails the deploy" ])
      # The same config must render the same name, or every deploy re-creates the Job.
      ++ (if here == jobNameOf prodPlatform job then [ ]
          else [ "jobs.${job}: two renders of the same config disagree on the name ('${here}' vs '${jobNameOf prodPlatform job}')" ]))
    [
      { job = "agent-db-migrate"; bumped = bumpedMigrator; what = "dbMigrate.image"; }
      { job = "agent-postgres-init"; bumped = bumpedInit; what = "postgres.kubectlImage"; }
    ]);

  # Exactly one workspace.sizes preset may set `default = true`, enforced by a `throw`
  # that only fires when something reads the option, so pin both directions.
  renderSizes = sizes:
    let
      e = evalPlatform {
        module = { lib, ... }: {
          imports = [ ./kubenix-config.nix ];
          scooter.workspace.sizes = lib.mkForce sizes;
        };
      };
    in (builtins.tryEval (builtins.deepSeq e.config.kubernetes.resources true)).success;

  sizeGuardProblems =
    (if renderSizes { a = { cpu = "1"; memory = "2Gi"; default = true; }; b = { cpu = "2"; memory = "4Gi"; }; }
     then [ ] else [ "a catalog with exactly one `default = true` failed to render" ])
    ++ (if renderSizes { a = { cpu = "1"; memory = "2Gi"; }; b = { cpu = "2"; memory = "4Gi"; }; }
        then [ "a catalog with NO `default = true` rendered — the guard is a no-op" ] else [ ])
    ++ (if renderSizes { a = { cpu = "1"; memory = "2Gi"; default = true; }; b = { cpu = "2"; memory = "4Gi"; default = true; }; }
        then [ "a catalog with TWO `default = true` rendered — the guard is a no-op" ] else [ ]);

  # `requests` lower only what they name, on both Sandbox-creating paths. Clears the
  # example's workspace.resources, which would shadow the default preset.
  sizedPlatform = defaultName: evalPlatform {
    module = { lib, ... }: {
      imports = [ ./kubenix-config.nix ../modules/conversation.nix ];
      scooter.workspace.resources = lib.mkForce null;
      scooter.workspace.sizes = lib.mkForce {
        burst = { cpu = "4"; memory = "8Gi"; requests.cpu = "500m"; default = defaultName == "burst"; };
        lean = { cpu = "2"; memory = "4Gi"; requests.memory = "1Gi"; default = defaultName == "lean"; };
        flat = { cpu = "2"; memory = "4Gi"; default = defaultName == "flat"; };
      };
    };
  };
  burstPlatform = sizedPlatform "burst";
  burstHostVal = p: name:
    let
      env = builtins.concatMap (c: c.env or [ ])
        (builtins.attrValues (p.config.kubernetes.resources.deployments.agent-host.spec.template.spec.containers or { }));
      m = builtins.filter (e: e.name == name) env;
    in if m == [ ] then null else builtins.fromJSON (builtins.head m).value;
  burstWant = { requests = { cpu = "500m"; memory = "8Gi"; }; limits = { cpu = "4"; memory = "8Gi"; }; };
  burstConv = (builtins.head (builtins.filter (o: (o.kind or "") == "Sandbox")
    (builtins.attrValues (burstPlatform._module.args.mkConversation { id = "x"; })))).spec.podTemplate.spec.containers;
  burstSizes = burstHostVal burstPlatform "WORKSPACE_SIZES_JSON";
  requestsProblems =
    (if burstHostVal burstPlatform "WORKSPACE_RESOURCES" == burstWant then [ ]
     else [ "WORKSPACE_RESOURCES for a default preset with requests.cpu is not Burstable: ${builtins.toJSON (burstHostVal burstPlatform "WORKSPACE_RESOURCES")}" ])
    ++ (if (builtins.head burstConv).resources == burstWant then [ ]
        else [ "mkConversation renders a preset with requests.cpu as ${builtins.toJSON (builtins.head burstConv).resources}" ])
    ++ (if burstSizes.burst.requests or null == { cpu = "500m"; } && burstSizes.lean.requests or null == { memory = "1Gi"; }
          && !(burstSizes.flat ? requests) then [ ]
        else [ "WORKSPACE_SIZES_JSON does not carry requests only where set: ${builtins.toJSON burstSizes}" ])
    ++ (let r = burstHostVal (sizedPlatform "lean") "WORKSPACE_RESOURCES"; in
        if r == { requests = { cpu = "2"; memory = "1Gi"; }; limits = { cpu = "2"; memory = "4Gi"; }; } then [ ]
        else [ "requests.memory did not lower only the memory request: ${builtins.toJSON r}" ])
    ++ (let r = burstHostVal (sizedPlatform "flat") "WORKSPACE_RESOURCES"; in
        if r == { requests = { cpu = "2"; memory = "4Gi"; }; limits = { cpu = "2"; memory = "4Gi"; }; } then [ ]
        else [ "a preset without requests no longer renders requests == limits: ${builtins.toJSON r}" ])
    ++ (if renderSizes { a = { cpu = "1"; memory = "2Gi"; requests.cpu = "1500m"; default = true; }; }
        then [ "a preset with requests.cpu above cpu rendered — k8s would reject every Sandbox" ] else [ ])
    ++ (if renderSizes { a = { cpu = "1"; memory = "1Gi"; requests.memory = "1025Mi"; default = true; }; }
        then [ "a preset with requests.memory above memory rendered" ] else [ ])
    ++ (if renderSizes { a = { cpu = "1"; memory = "1Gi"; requests.memory = "1024Mi"; default = true; }; }
        then [ ] else [ "a preset with requests.memory equal to memory in other units failed to render" ])
    ++ (if renderSizes { a = { cpu = "1"; memory = "2Gi"; default = true; }; b = { cpu = "2"; memory = "4Gi"; requests.cpu = "half"; }; }
        then [ "a preset with a malformed requests.cpu rendered" ] else [ ]);

  # A manifest on the removed `agentSandbox.*` root must fail to render; rendered
  # rather than asserted on the option, because the forcing is what can silently break.
  renders = extra:
    let
      e = evalPlatform {
        module = { ... }: {
          imports = [ ./kubenix-config.nix ];
          config = extra;
        };
      };
    in (builtins.tryEval (builtins.deepSeq e.config.kubernetes.resources true)).success;

  # The contribs are modules in the platform eval and `enable` gates what ships,
  # read off the platform eval itself; four claims because each fails in a
  # different direction: an enabled contrib reached the eval, a disabled one
  # contributes no skill, configuring an unshipped one throws, and dropping an
  # unconfigured one still renders.
  disabled = builtins.attrNames (nixpkgsLib.filterAttrs (_: c: !c.enable) platform.config.contribs);

  # The skill files an extra config renders, via the same ConfigMap `skillsWith` reads.
  skillFilesWith = extra:
    let
      e = evalPlatform {
        module = { ... }: {
          imports = [ ./kubenix-config.nix ];
          config = extra;
        };
      };
      cms = e.config.kubernetes.resources.configMaps or { };
    in if cms ? agent-skills then builtins.attrNames cms.agent-skills.data else [ ];

  # A disabled contrib that ships a skill, injected here because the fixture must be
  # a contrib the repo does not ship.
  echoSkillFile = "example-check-disabled-fixture.md";
  echoSkills = skillFilesWith {
    contribs.echo.skills.${echoSkillFile} = ../skills/scooter-intro.md;
  };
  echoSkillsRender = (builtins.tryEval (builtins.deepSeq echoSkills true)).success;

  # Skill DIRECTORIES: echo's fixture ships SKILL.md as echo-skill.md only once echo
  # is built, with the workspace note after the frontmatter rather than before it
  # (the agent-host reads `description` from frontmatter that must open the file).
  skillDataWith = extra:
    let
      e = evalPlatform {
        module = { ... }: {
          imports = [ ./kubenix-config.nix ];
          config = extra;
        };
      };
    in (e.config.kubernetes.resources.configMaps or { }).agent-skills.data or { };
  echoDirSkill = (skillDataWith { contribs.echo.enable = nixpkgsLib.mkForce true; })."echo-skill.md" or null;
  dirSkillProblems =
    (if builtins.elem "echo-skill.md" echoSkills then
    [ "echo's skill DIRECTORY shipped with echo disabled — skillDirs is not gated on `enable`" ] else [ ])
    ++ (if echoDirSkill == null then
    [ "echo-skill.md is missing with echo enabled — a contrib's skillDirs do not reach the agent-skills ConfigMap" ]
    else if !(nixpkgsLib.hasPrefix "---\nname: echo-skill\n" echoDirSkill) then
    [ "echo-skill.md does not open with its frontmatter — the workspace note went in front of it, so the agent-host loses the skill's description" ]
    else if !(nixpkgsLib.hasInfix "/etc/scooter/skills/echo-skill" echoDirSkill) then
    [ "echo-skill.md lacks the note naming /etc/scooter/skills/echo-skill — the agent would resolve scripts/ against the agent-host's copy" ]
    else [ ])
    # A `source` with no pin in modules/skills/skills.lock must fail the render, not fetch an unpinned HEAD.
    ++ (if renders {
          contribs.echo.enable = nixpkgsLib.mkForce true;
          contribs.echo.skillDirs.unpinned.source = "github:example/unpinned";
        }
        then [ "a skill directory whose source is not in modules/skills/skills.lock rendered — it must fail and point at `just lock-skills`" ]
        else [ ])
    # Skill directories are a platform feature: a deployment declares one with no
    # contrib, and it ships even with the contribs' own skills turned off.
    ++ (let d = skillDataWith {
              skillDirs.core-skill.path = ../contrib/echo/skills/echo-skill;
              scooter.agent.builtinSkills = false;
            }; in
        if !(d ? "core-skill.md") then
        [ "a deployment-level skillDirs entry did not reach the agent-skills ConfigMap — skill directories only work through a contrib" ]
        else if !(nixpkgsLib.hasInfix "/etc/scooter/skills/core-skill" d."core-skill.md") then
        [ "core-skill.md lacks the note naming /etc/scooter/skills/core-skill" ]
        else [ ]);
  disabledContribProblems =
    (if disabled != [ ] then [ ] else
    [ "every contrib is enabled — the disabled-contrib checks below test nothing; keep one disabled fixture (echo) or delete them" ])
    ++ (if (platform.config.contribs.brave.apiKeySecret.name or "") == "brave-search-key" then [ ] else
    [ "contribs.brave.apiKeySecret did not take the example's value — a contrib's own options are not reaching the platform eval (modules/platform.nix imports the declarations via contrib/all-modules.nix and their deployment halves beside them), so every check below passes for the wrong reason" ])
    ++ (if platform.config.contribs ? aws then [ ] else
    [ "config.contribs.aws is missing — the contrib DECLARATIONS are not in the platform eval, so contrib skills are read from an empty set" ])
    ++ (if echoSkillsRender then [ ] else
    [ "a DISABLED contrib declaring a skill broke the render — platform.nix reads skills off every contrib in the eval instead of only the ones `enable` ships, so it looked for a gate option an unshipped contrib has no reason to declare" ])
    ++ (if echoSkillsRender && builtins.elem echoSkillFile echoSkills then
    [ "a DISABLED contrib's skill SHIPPED — an image that never built the contrib carries instructions for routes it does not serve" ] else [ ])
    # The example configures brave, so unshipping it is the mistake shipGate catches.
    ++ (if renders { contribs.brave.enable = nixpkgsLib.mkForce false; }
        then [ "a render configuring brave succeeded with brave UNSHIPPED (contribs.brave.enable = false) — shipGate is a no-op, so an operator gets a broker with no brave provider, an agent with no brave_web_search, and no error (#599)" ]
        else [ ])
    # duckduckgo has no deployment options; unshipping stays legal.
    ++ (if renders { contribs.duckduckgo.enable = nixpkgsLib.mkForce false; } then [ ]
        else [ "dropping a contrib the example never configures stopped the render — shipGate fires on `enable = false` alone instead of on the unshipped-AND-configured pair, so no deployment can trim the contrib set" ]);

  legacyRootProblems =
    (if renders { } then [ ]
     else [ "the example stopped rendering through the legacy-root harness (the check is broken, not the example)" ])
    ++ (if renders { agentSandbox.broker.enable = true; }
        then [ "a config on the OLD root (agentSandbox.*) still rendered — the #710 guard is a no-op, so that deployment silently gets every option at its default" ]
        else [ ]);

  # Pod-level GIT_AUTHOR_* / GIT_COMMITTER_* outrank the broker's commit identity.
  gitEnv = [ { name = "GIT_AUTHOR_NAME"; value = "bot[bot]"; } ];
  gitIdentityEnvProblems =
    (if renders { scooter.workspace.pod.extraEnv = [ { name = "GIT_SSL_CAINFO"; value = "/ca.crt"; } ]; } then [ ]
     else [ "a workspace.pod.extraEnv GIT_SSL_CAINFO failed to render — the git-identity guard rejects more than GIT_AUTHOR_* / GIT_COMMITTER_*" ])
    ++ (if renders { scooter.workspace.pod.extraEnv = gitEnv; }
        then [ "workspace.pod.extraEnv GIT_AUTHOR_NAME rendered — every commit, the owner's included, would be authored as that name instead of the broker's identity" ]
        else [ ])
    ++ (if renders { scooter.deployTools.workspaceManifestOverlay.spec.podTemplate.spec.containers = [ { name = "sandbox"; env = gitEnv; } ]; }
        then [ "a workspaceManifestOverlay GIT_AUTHOR_NAME rendered — every commit, the owner's included, would be authored as that name instead of the broker's identity" ]
        else [ ]);

  # The router stamps spec.owner on create, so it needs the agent-host's identity
  # config plus the SA allowlist and TokenReview grant that let webhooks/scheduler
  # pass a resolved owner.
  routerEnv =
    let ctrs = builtins.attrValues (res.deployments.conversation-router.spec.template.spec.containers or { });
    in builtins.concatMap (c: c.env or [ ]) ctrs;
  routerEnvVal = name: let m = builtins.filter (e: e.name == name) routerEnv; in if m == [ ] then "" else (builtins.head m).value;
  # The broker is a folder service by default, so kanban can make boards.
  # agent-host trusts identity headers only from callers presenting this token.
  callerAuthProblems =
    let
      ns = platform.config.scooter.namespace;
      hostEnv = builtins.concatMap (c: c.env or [ ])
        (builtins.attrValues (res.deployments.agent-host.spec.template.spec.containers or { }));
      hostVal = name: let m = builtins.filter (e: e.name == name) hostEnv; in if m == [ ] then "" else (builtins.head m).value;
      allowed = nixpkgsLib.splitString "," (hostVal "CALLER_SERVICE_ACCOUNTS");
      presents = dep:
        let
          spec = res.deployments.${dep}.spec.template.spec;
          auds = builtins.concatMap (v: map (s: s.serviceAccountToken.audience or "") (v.projected.sources or [ ])) (spec.volumes or [ ]);
          env = builtins.concatMap (c: c.env or [ ]) (builtins.attrValues (spec.containers or { }));
        in builtins.elem (hostVal "CALLER_TOKEN_AUDIENCE") auds && builtins.any (e: e.name == "CALLER_TOKEN_PATH") env;
    in
    nixpkgsLib.optional (hostVal "CALLER_AUTH_MODE" != "enforce") "agent-host.env.CALLER_AUTH_MODE is not enforce by default"
    ++ builtins.concatMap (dep:
        nixpkgsLib.optional (!(presents dep)) "${dep}: no caller token for agent-host CALLER_TOKEN_AUDIENCE"
        ++ nixpkgsLib.optional (!(builtins.elem "system:serviceaccount:${ns}:${dep}" allowed)) "agent-host.env.CALLER_SERVICE_ACCOUNTS omits ${dep}")
      [ "conversation-router" "conversation-controller" ]
    ++ nixpkgsLib.optional (renders { scooter.deployTools.tokenAudiences = [ "scooter-agent-host-caller" ]; })
      "deployTools.tokenAudiences with scooter-agent-host-caller rendered, handing every workspace a caller token";
  folderServiceProblems = if routerEnvVal "FOLDER_SERVICE_ACCOUNTS" == "system:serviceaccount:${platform.config.scooter.namespace}:agent-broker" then [ ]
    else [ "router.env.FOLDER_SERVICE_ACCOUNTS lacks agent-broker, so kanban can't make boards" ];
  albPlatform = evalPlatform {
    module = { lib, ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.auth.mode = lib.mkForce "alb-oidc";
      scooter.auth.albRegion = "us-east-1";
    };
  };
  albRouterEnv =
    let ctrs = builtins.attrValues (albPlatform.config.kubernetes.resources.deployments.conversation-router.spec.template.spec.containers or { });
    in builtins.concatMap (c: c.env or [ ]) ctrs;
  spawnPlatform = evalPlatform {
    module = { ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.conversationController.spawners = [ "agent-broker" ];
      scooter.conversationController.readers = [ "agent-broker" ];
    };
  };
  spawnRouterEnv =
    let ctrs = builtins.attrValues (spawnPlatform.config.kubernetes.resources.deployments.conversation-router.spec.template.spec.containers or { });
    in builtins.concatMap (c: c.env or [ ]) ctrs;
  spawnEnvVal = name: let m = builtins.filter (e: e.name == name) spawnRouterEnv; in if m == [ ] then "" else (builtins.head m).value;
  ownerProblems =
    (if builtins.match ".*:agent-webhooks.*" (routerEnvVal "WEBHOOKS_SERVICE_ACCOUNT") != null then [ ]
     else [ "router.env.WEBHOOKS_SERVICE_ACCOUNT (a webhooks-resolved conversation owner is dropped)" ])
    ++ (if builtins.match ".*:agent-scheduler.*" (routerEnvVal "WEBHOOKS_SERVICE_ACCOUNT") != null then [ ]
        else [ "router.env.WEBHOOKS_SERVICE_ACCOUNT omits the scheduler SA (scheduled-task owners are dropped)" ])
    ++ (if routerEnvVal "WEBHOOKS_TOKEN_AUDIENCE" != "" then [ ]
        else [ "router.env.WEBHOOKS_TOKEN_AUDIENCE (TokenReview rejects the caller's projected token)" ])
    # Owner-asserting callers' tokens must pass both owner checks.
    ++ builtins.concatMap (dep:
        let
          vols = res.deployments.${dep}.spec.template.spec.volumes or [ ];
          auds = builtins.concatMap (v: map (s: s.serviceAccountToken.audience or "") (v.projected.sources or [ ]))
            (builtins.filter (v: v.name == "agent-host-token") vols);
          hostEnv = builtins.concatMap (c: c.env or [ ])
            (builtins.attrValues (res.deployments.agent-host.spec.template.spec.containers or { }));
          hostAuds = nixpkgsLib.splitString "," (let m = builtins.filter (e: e.name == "WEBHOOKS_TOKEN_AUDIENCE") hostEnv;
            in if m == [ ] then "agent-host" else (builtins.head m).value);
          routerAuds = [ (routerEnvVal "WEBHOOKS_TOKEN_AUDIENCE") (routerEnvVal "ROUTER_TOKEN_AUDIENCE") ];
        in if !(res.deployments ? ${dep}) then [ ]
           else if auds == [ ] then [ "${dep}: no agent-host-token volume (owners are dropped)" ]
           else builtins.concatMap (a:
             nixpkgsLib.optional (!(builtins.elem a hostAuds)) "${dep}: token audience ${a} not accepted by agent-host WEBHOOKS_TOKEN_AUDIENCE"
             ++ nixpkgsLib.optional (!(builtins.elem a routerAuds)) "${dep}: token audience ${a} not accepted by the router's owner check") auds)
      [ "agent-webhooks" "agent-scheduler" ]
    # The gateway must admit the broker's router calls.
    ++ (if builtins.match ".*:agent-broker" (routerEnvVal "ROUTER_SERVICE_ACCOUNTS") != null then [ ]
        else [ "router.env.ROUTER_SERVICE_ACCOUNTS omits the broker SA (its /links calls look unauthenticated)" ])
    ++ (if builtins.any (v: v.name == "scooter-router-token"
            && builtins.any (s: (s.serviceAccountToken.audience or "") == routerEnvVal "ROUTER_TOKEN_AUDIENCE") (v.projected.sources or [ ]))
          (res.deployments.agent-broker.spec.template.spec.volumes or [ ]) then [ ]
        else [ "broker.volumes scooter-router-token must be minted for ROUTER_TOKEN_AUDIENCE" ])
    ++ (if (res.clusterRoleBindings or { }) ? conversation-router-tokenreview then [ ]
        else [ "clusterRoleBindings.conversation-router-tokenreview (TokenReview 403s, so every webhook conversation is unowned)" ])
    # Spawning is off by default, and a spawner never becomes an owner asserter.
    ++ (if routerEnvVal "CONVERSATION_SPAWNER_SERVICE_ACCOUNTS" == "" then [ ]
        else [ "router.env.CONVERSATION_SPAWNER_SERVICE_ACCOUNTS set with no spawners configured" ])
    ++ (if spawnEnvVal "CONVERSATION_SPAWNER_SERVICE_ACCOUNTS" == "system:serviceaccount:${spawnPlatform.config.scooter.namespace}:agent-broker"
          && spawnEnvVal "SPAWNS_PER_SOURCE_PER_HOUR" == "10" then [ ]
        else [ "spawners: router.env.CONVERSATION_SPAWNER_SERVICE_ACCOUNTS / SPAWNS_PER_SOURCE_PER_HOUR not rendered from conversationController.spawners" ])
    # Owned reads are off by default too.
    ++ (if routerEnvVal "CONVERSATION_READER_SERVICE_ACCOUNTS" == "" then [ ]
        else [ "router.env.CONVERSATION_READER_SERVICE_ACCOUNTS set with no readers configured" ])
    ++ (if spawnEnvVal "CONVERSATION_READER_SERVICE_ACCOUNTS" == "system:serviceaccount:${spawnPlatform.config.scooter.namespace}:agent-broker" then [ ]
        else [ "readers: router.env.CONVERSATION_READER_SERVICE_ACCOUNTS not rendered from conversationController.readers" ])
    ++ (if builtins.match ".*:agent-broker.*" (spawnEnvVal "WEBHOOKS_SERVICE_ACCOUNT") == null then [ ]
        else [ "spawners: the broker landed on the owner-asserting allowlist (WEBHOOKS_SERVICE_ACCOUNT)" ])
    ++ (if builtins.any (e: e.name == "AUTH_MODE" && e.value == "alb-oidc") albRouterEnv then [ ]
        else [ "alb-oidc: router.env.AUTH_MODE (the router reads x-auth-user, which an ALB never sets — every caller looks anonymous and sees every conversation)" ]);

  # Enforcement needs a session check, else every browser request is refused.
  emailPlatform = evalPlatform {
    module = { ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.auth.emailHeader = "x-forwarded-email";
    };
  };
  emailRouterEnv =
    let ctrs = builtins.attrValues (emailPlatform.config.kubernetes.resources.deployments.conversation-router.spec.template.spec.containers or { });
    in builtins.concatMap (c: c.env or [ ]) ctrs;
  optOutPlatform = evalPlatform {
    module = { lib, ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.auth = { enforce = false; sessionCheckUrl = lib.mkForce null; userAssertionSecret = lib.mkForce null; };
    };
  };
  optOutEnv = name:
    let ctrs = builtins.attrValues (optOutPlatform.config.kubernetes.resources.deployments.${name}.spec.template.spec.containers or { });
    in builtins.concatMap (c: c.env or [ ]) ctrs;
  enforceProblems =
    (if renders { scooter.auth.sessionCheckUrl = nixpkgsLib.mkForce null; }
     then [ "auth.enforce (the default) rendered without sessionCheckUrl: the router would refuse every browser request" ]
     else [ ])
    ++ (if renders { scooter.auth.mode = nixpkgsLib.mkForce "alb-oidc"; }
        then [ "auth.enforce (the default) rendered in alb-oidc mode without albRegion" ]
        else [ ])
    ++ (if builtins.elem { name = "AUTH_ENFORCE"; value = "true"; } routerEnv then [ ]
        else [ "auth.enforce is on by default but did not reach router.env.AUTH_ENFORCE" ])
    ++ (if builtins.elem { name = "AUTH_ENFORCE"; value = "true"; } hostEnv then [ ]
        else [ "auth.enforce is on by default but did not reach agent-host.env.AUTH_ENFORCE: anonymous callers could change any conversation" ])
    ++ (if builtins.any (e: e.name == "AUTH_ENFORCE") (optOutEnv "conversation-router" ++ optOutEnv "agent-host")
        then [ "auth.enforce = false still sets AUTH_ENFORCE" ] else [ ])
    ++ (if builtins.elem { name = "AUTH_EMAIL_HEADER"; value = "x-forwarded-email"; } emailRouterEnv then [ ]
        else [ "router.env.AUTH_EMAIL_HEADER missing: an enforcing router would leave a client-sent email header in place" ]);

  # Enforce requires assertions; the broker refuses approvers without one.
  uaSecret = "agent-user-assertion-secret";
  uaRef = env: map (e: e.valueFrom.secretKeyRef.name or "") (builtins.filter (e: e.name == "USER_ASSERTION_SECRET") env);
  uaRequired = env: builtins.filter (e: e.name == "USER_ASSERTION_REQUIRED") env;
  uaProblems =
    (if uaRef routerEnv == [ uaSecret ] then [ ]
     else [ "auth.userAssertionSecret did not reach router.env.USER_ASSERTION_SECRET" ])
    ++ (if uaRef brokerEnv == [ uaSecret ] then [ ]
        else [ "auth.userAssertionSecret did not reach broker.env.USER_ASSERTION_SECRET: forged approvers pass" ])
    ++ (if builtins.elem { name = "USER_ASSERTION_SERVICE_ACCOUNTS"; value = "system:serviceaccount:scooter:agent-webhooks"; } routerEnv then [ ]
        else [ "router.env.USER_ASSERTION_SERVICE_ACCOUNTS must name only agent-webhooks" ])
    ++ (if renders { scooter.auth.userAssertionSecret = nixpkgsLib.mkForce null; }
        then [ "auth.enforce rendered without userAssertionSecret: nobody could prove who approved" ]
        else [ ])
    ++ (if renders { scooter.auth.enforce = nixpkgsLib.mkForce false; }
        then [ "auth.userAssertionSecret rendered without enforce: the broker would refuse every approval" ]
        else [ ])
    ++ (if uaRequired brokerEnv == [ ] then [ ]
        else [ "broker.env.USER_ASSERTION_REQUIRED rendered with auth.enforce: unproven approvers would pass" ])
    ++ (if uaRequired (optOutEnv "agent-broker") == [ { name = "USER_ASSERTION_REQUIRED"; value = "false"; } ]
          && uaRef (optOutEnv "agent-broker") == [ ] then [ ]
        else [ "auth.enforce = false did not render broker.env.USER_ASSERTION_REQUIRED = false: every approval would be refused" ]);

  # The shared broker database reaches the broker regardless of which feature wants
  # it: present with aws off, and never declared twice with aws on.
  awsOffPlatform = evalPlatform {
    module = { lib, ... }: {
      imports = [ ./kubenix-config.nix ];
      # mkForce the attr so the config goes with it.
      contribs.aws = lib.mkForce { enable = false; };
      contribs.shares = lib.mkForce { enable = false; };
      contribs.ssh = lib.mkForce { enable = false; };
      contribs.apikeys = lib.mkForce { enable = false; };
      contribs.mcpservers = lib.mkForce { enable = false; };
      contribs.gcp = lib.mkForce { enable = false; };
      contribs.atlassian = lib.mkForce { enable = false; };
      contribs.github.userAuth.enable = lib.mkForce false;
      contribs.github.profiles.work.userAuth.enable = lib.mkForce false;
      contribs.gitlab.userAuth.enable = lib.mkForce false;
    };
  };
  awsOffBrokerEnv =
    let ctrs = builtins.attrValues (awsOffPlatform.config.kubernetes.resources.deployments.agent-broker.spec.template.spec.containers or { });
    in builtins.concatMap (c: c.env or [ ]) ctrs;
  dbEnvNames = [ "BROKER_DB_HOST" "BROKER_DB_PORT" "BROKER_DB_NAME" "BROKER_DB_USER" "BROKER_DB_PASSWORD" ];
  countNamed = env: n: builtins.length (builtins.filter (e: e.name == n) env);
  brokerDbProblems =
    map (n: "aws-off: broker.env.${n} missing — every broker store silently falls back to SQLite and loses its data on restart")
      (builtins.filter (n: countNamed awsOffBrokerEnv n == 0) dbEnvNames);

  # No env name may be declared twice on the broker container, since k8s silently
  # keeps the last value (deduplicated via a set because this file has no `lib`).
  brokerEnvNames = builtins.attrNames
    (builtins.listToAttrs (map (e: { name = e.name; value = null; }) brokerEnv));
  dupEnvProblems = map
    (n: "broker.env.${n} declared more than once (k8s keeps the LAST value silently — a contrib's broker.extraEnv must not reuse a core name)")
    (builtins.filter (n: countNamed brokerEnv n > 1) brokerEnvNames);

  # A contrib's platform module reaches the broker deployment through every seam
  # (env, volume + mount, annotation, its own resource), and with aws off none of it
  # reaches the pod.
  brokerCtr = res.deployments.agent-broker.spec.template.spec.containers.agent-broker;
  awsOffCtrs = builtins.attrValues (awsOffPlatform.config.kubernetes.resources.deployments.agent-broker.spec.template.spec.containers or { });
  hasName = l: n: builtins.any (v: v.name == n) l;
  contribSeamProblems =
    (if countNamed brokerEnv "AWS_ENABLED" == 1 then [ ]
     else [ "broker.env.AWS_ENABLED — contrib/aws/deployment.nix did not reach the broker container through broker.extraEnv" ])
    ++ (if hasName (brokerCtr.volumeMounts or [ ]) "aws-accounts" then [ ]
        else [ "broker.volumeMounts aws-accounts missing (broker.extraVolumeMounts) — the provider reads accounts.json off disk and finds nothing" ])
    ++ (if hasName (res.deployments.agent-broker.spec.template.spec.volumes or [ ]) "aws-accounts" then [ ]
        else [ "broker.volumes aws-accounts missing (broker.extraVolumes) — the mount above has no source" ])
    ++ (if (res.configMaps or { }) ? agent-broker-aws-accounts then [ ]
        else [ "configMaps.agent-broker-aws-accounts missing — a contrib's platform module cannot render its own resources" ])
    ++ (if builtins.all (c: !(hasName (c.volumeMounts or [ ]) "aws-accounts")) awsOffCtrs then [ ]
        else [ "aws-off: broker still mounts aws-accounts — the seam is wired unconditionally, so the pod mounts a ConfigMap that is not rendered" ])
    ++ (if countNamed brokerEnv "GITHUB_OAUTH_REDIRECT_URL" == 1 then [ ]
        else [ "broker.env.GITHUB_OAUTH_REDIRECT_URL missing with github.userAuth on — GitHub has nowhere to send users back" ])
    ++ (if countNamed awsOffBrokerEnv "GITHUB_OAUTH_REDIRECT_URL" == 0 then [ ]
        else [ "github.userAuth off: broker.env.GITHUB_OAUTH_REDIRECT_URL still set — contrib/github/deployment.nix is not gated on userAuth" ])
    ++ (if countNamed brokerEnv "GITLAB_OAUTH_REDIRECT_URL" == 1 then [ ]
        else [ "broker.env.GITLAB_OAUTH_REDIRECT_URL missing with gitlab.userAuth on — GitLab has nowhere to send users back" ])
    ++ (if countNamed awsOffBrokerEnv "GITLAB_OAUTH_REDIRECT_URL" == 0 then [ ]
        else [ "gitlab.userAuth off: broker.env.GITLAB_OAUTH_REDIRECT_URL still set — contrib/gitlab/deployment.nix is not gated on userAuth" ])
    ++ (if builtins.all (c: countNamed (c.env or [ ]) "AWS_ENABLED" == 0) awsOffCtrs then [ ]
        else [ "aws-off: broker.env.AWS_ENABLED present — contrib env is not gated on the contrib's own enable" ])
    ++ (if countNamed brokerEnv "MCPSERVERS_ENABLED" == 1 then [ ]
        else [ "broker.env.MCPSERVERS_ENABLED missing with mcpservers on — the workspace cannot read the owner's servers" ])
    ++ (if builtins.all (c: countNamed (c.env or [ ]) "MCPSERVERS_ENABLED" == 0) awsOffCtrs then [ ]
        else [ "mcpservers-off: broker.env.MCPSERVERS_ENABLED present — contrib env is not gated on the contrib's own enable" ]);

  # A contrib's platform module reaches the workspace pod through the manifest-overlay
  # ConfigMap, and with aws off none of aws's does (an unsatisfiable volume would leave
  # every workspace Pending).
  contribOverlayOf = e:
    let cms = e.config.kubernetes.resources.configMaps or { };
        cm = cms.sandbox-manifest-overlay or null;
    in if cm == null || !(cm.data ? "contrib.yaml") then null
       else (builtins.fromJSON cm.data."contrib.yaml").spec.podTemplate.spec;
  contribPodSpec = contribOverlayOf platform;
  # The overlay keys on the container named `sandbox`, or the patch merges onto nothing.
  contribCtr =
    if contribPodSpec == null then null
    else let m = builtins.filter (c: c.name == "sandbox") contribPodSpec.containers; in
      if m == [ ] then null else builtins.head m;
  sandboxSeamProblems =
    (if contribPodSpec != null then [ ]
     else [ ("configMaps.sandbox-manifest-overlay has no contrib.yaml — contrib/aws/deployment.nix"
             + " did not reach the workspace pod through scooter.workspace.pod, so no workspace"
             + " renders ~/.aws/config and `scooter-aws` has no profiles") ])
    ++ (if contribPodSpec == null || contribCtr != null then [ ]
        else [ "contrib.yaml patches no container named `sandbox` — it would merge onto nothing" ])
    ++ (if contribCtr == null || hasName (contribCtr.volumeMounts or [ ]) "aws-accounts" then [ ]
        else [ "workspace.pod.extraVolumeMounts aws-accounts missing — the workspace has no account registry to read" ])
    ++ (if contribPodSpec == null || hasName (contribPodSpec.volumes or [ ]) "aws-accounts" then [ ]
        else [ "workspace.pod.extraVolumes aws-accounts missing — the mount above has no source, so every workspace pod stays Pending" ])
    ++ (if contribCtr == null || hasName (contribCtr.env or [ ]) "AWS_ACCOUNTS_FILE" then [ ]
        else [ "workspace.pod.extraEnv AWS_ACCOUNTS_FILE missing — the mount is there but nothing tells the workspace where it is" ])
    ++ (let off = contribOverlayOf awsOffPlatform; in
        if off == null || !(hasName (off.volumes or [ ]) "aws-accounts") then [ ]
        else [ ("aws-off: sandbox-manifest-overlay still mounts aws-accounts — the workspace seam is"
                + " wired unconditionally, so every workspace mounts a ConfigMap that is not rendered") ])
    # The forge proxy is always on: every workspace trusts the forge CA (optional, so pods start
    # before the broker first publishes it) and sends HTTPS through the in-pod shim.
    ++ (if contribPodSpec != null && builtins.any (v: v.name == "forge-ca" && (v.configMap.optional or false)) (contribPodSpec.volumes or [ ]) then [ ]
        else [ "workspace.pod.extraVolumes forge-ca (optional ConfigMap scooter-forge-ca) missing — no workspace trusts the forge CA" ])
    ++ (if contribCtr != null && hasName (contribCtr.env or [ ]) "HTTPS_PROXY" && hasName (contribCtr.env or [ ]) "FORGE_PROXY_ADDR" then [ ]
        else [ "workspace.pod.extraEnv HTTPS_PROXY / FORGE_PROXY_ADDR missing — workspace git/gh/glab bypass the forge proxy" ])
    ++ (if contribCtr != null && hasName (contribCtr.env or [ ]) "SSH_AUTH_SOCK" then [ ]
        else [ "workspace.pod.extraEnv SSH_AUTH_SOCK missing with ssh on — workspace ssh never reaches the broker-backed agent" ])
    ++ (let off = contribOverlayOf awsOffPlatform;
            ctrs = if off == null then [ ] else builtins.filter (c: c.name == "sandbox") off.containers;
        in if !(builtins.any (c: hasName (c.env or [ ]) "SSH_AUTH_SOCK") ctrs) then [ ]
        else [ "ssh-off: workspace.pod.extraEnv still sets SSH_AUTH_SOCK — contrib/ssh/deployment.nix is not gated on the contrib" ])
    # apikeys wiring: present when on, absent when off.
    ++ (let
          wiring = r:
            let
              spec = r.deployments.agent-webhooks.spec.template.spec;
              tokens = builtins.concatMap (v: v.projected.sources or [ ]) (spec.volumes or [ ]);
              envOf = dep: builtins.concatMap (c: c.env or [ ]) (builtins.attrValues (r.deployments.${dep}.spec.template.spec.containers or { }));
            in {
              token = builtins.any (s: (s.serviceAccountToken.audience or "") == "agent-broker") tokens;
              brokerUrl = hasName (envOf "agent-webhooks") "BROKER_URL";
              verifiers = builtins.filter (e: e.name == "APIKEYS_VERIFIER_SERVICE_ACCOUNTS") (envOf "agent-broker");
            };
          on = wiring res;
          off = wiring awsOffPlatform.config.kubernetes.resources;
        in
        (if on.token && on.brokerUrl then [ ] else [ "apikeys on: webhooks lacks the agent-broker token or BROKER_URL, so keys can't be verified" ])
        ++ (if map (e: e.value) on.verifiers == [ "system:serviceaccount:${platform.config.scooter.namespace}:agent-webhooks" ] then [ ]
            else [ "apikeys on: APIKEYS_VERIFIER_SERVICE_ACCOUNTS is not exactly the webhooks SA" ])
        ++ (if !off.token && !off.brokerUrl && off.verifiers == [ ] then [ ]
            else [ "apikeys-off: webhooks or broker still carry apikeys wiring — contrib/apikeys/deployment.nix is not gated" ]))
    ++ (if contribCtr != null && hasName (contribCtr.env or [ ]) "CLOUDSDK_AUTH_ACCESS_TOKEN_FILE" then [ ]
        else [ "workspace.pod.extraEnv CLOUDSDK_AUTH_ACCESS_TOKEN_FILE missing with gcp on — workspace gcloud has no token to send" ])
    ++ (let off = contribOverlayOf awsOffPlatform;
            ctrs = if off == null then [ ] else builtins.filter (c: c.name == "sandbox") off.containers;
        in if !(builtins.any (c: hasName (c.env or [ ]) "CLOUDSDK_AUTH_ACCESS_TOKEN_FILE") ctrs) then [ ]
        else [ "gcp-off: workspace.pod.extraEnv still sets CLOUDSDK_AUTH_ACCESS_TOKEN_FILE — contrib/gcp/deployment.nix is not gated on the contrib" ]);

  # Atlassian: one OAuth app reaches the broker and Jira's webhooks, the product
  # toggles reach the forge proxy, and contribs.jira only ships through it.
  atlassianProblems =
    let
      envOf = e: d: builtins.concatMap (c: c.env or [ ])
        (builtins.attrValues (e.config.kubernetes.resources.deployments.${d}.spec.template.spec.containers or { }));
      valueOf = env: n: builtins.head (map (e: e.value or null) (builtins.filter (e: e.name == n) env) ++ [ null ]);
      secretOf = env: n: builtins.head (map (e: e.valueFrom.secretKeyRef or null) (builtins.filter (e: e.name == n) env) ++ [ null ]);
      jiraOff = evalPlatform {
        module = { lib, ... }: { imports = [ ./kubenix-config.nix ]; contribs.atlassian.jira.enable = lib.mkForce false; };
      };
      offCtrs = let off = contribOverlayOf awsOffPlatform; in
        if off == null then [ ] else builtins.filter (c: c.name == "sandbox") off.containers;
      # auth = "token": Jira and Confluence on Data Center sites, each with its own PAT.
      tokenCfg = { lib, ... }: {
        auth = lib.mkForce "token";
        jira = { siteUrl = "https://jira.corp.example.com"; tokenSecret.name = "jira-pat"; };
        confluence = { siteUrl = "https://confluence.corp.example.com"; tokenSecret = { name = "wiki-pat"; key = "pat"; }; };
      };
      tokenEval = evalPlatform {
        module = { lib, ... }: { imports = [ ./kubenix-config.nix ]; contribs.atlassian = tokenCfg { inherit lib; }; };
      };
      tokenEnv = envOf tokenEval "agent-broker";
      tokenSpec = tokenEval.config.kubernetes.resources.deployments.agent-broker.spec.template.spec;
      tokenVols = builtins.filter (v: nixpkgsLib.hasPrefix "atlassian-" v.name) (tokenSpec.volumes or [ ]);
      tokenMounts = builtins.filter (m: nixpkgsLib.hasPrefix "atlassian-" m.name) (tokenSpec.containers.agent-broker.volumeMounts or [ ]);
      tokenSandbox = let o = contribOverlayOf tokenEval; in
        if o == null then [ ] else builtins.concatMap (c: c.env or [ ]) (builtins.filter (c: c.name == "sandbox") o.containers);
    in
    (if secretOf brokerEnv "ATLASSIAN_CLIENT_SECRET" == { name = "atlassian-oauth"; key = "ATLASSIAN_CLIENT_SECRET"; } then [ ]
     else [ "broker.env.ATLASSIAN_CLIENT_SECRET is not the atlassian-oauth secret — the atlassian provider stays disabled" ])
    ++ (if valueOf brokerEnv "ATLASSIAN_PRODUCTS" == "jira confluence" then [ ]
        else [ "broker.env.ATLASSIAN_PRODUCTS is not \"jira confluence\" with both products on by default" ])
    ++ (if valueOf brokerEnv "JIRA_SITE_URL" == "https://example.atlassian.net" then [ ]
        else [ "broker.env.JIRA_SITE_URL missing — contribs.atlassian did not ship and configure contribs.jira" ])
    ++ (if secretOf (envOf platform "agent-webhooks") "ATLASSIAN_CLIENT_ID" != null then [ ]
        else [ "webhooks.env.ATLASSIAN_CLIENT_ID missing — Jira's webhook replies have no OAuth client" ])
    ++ (if contribCtr != null && hasName (contribCtr.env or [ ]) "ATLASSIAN_CLOUD_ID" then [ ]
        else [ "workspace.pod.extraEnv ATLASSIAN_CLOUD_ID missing with atlassian on — the skill's URLs have no cloud id" ])
    ++ (let env = envOf jiraOff "agent-broker"; in
        if valueOf env "ATLASSIAN_PRODUCTS" == "confluence" && !(hasName env "JIRA_SITE_URL") then [ ]
        else [ "atlassian.jira.enable = false still proxies Jira or ships contribs.jira" ])
    ++ (if !(hasName awsOffBrokerEnv "ATLASSIAN_PRODUCTS") && !(hasName awsOffBrokerEnv "JIRA_SITE_URL") then [ ]
        else [ "atlassian-off: the broker still gets Atlassian or Jira env" ])
    ++ (if !(builtins.any (c: hasName (c.env or [ ]) "ATLASSIAN_CLOUD_ID") offCtrs) then [ ]
        else [ "atlassian-off: workspace.pod.extraEnv still sets ATLASSIAN_CLOUD_ID — contrib/atlassian/deployment.nix is not gated on the contrib" ])
    ++ (if valueOf tokenEnv "ATLASSIAN_AUTH" == "token" && valueOf tokenEnv "ATLASSIAN_PRODUCTS" == "jira confluence"
          && valueOf tokenEnv "ATLASSIAN_JIRA_FLAVOR" == "dc"
          && valueOf tokenEnv "ATLASSIAN_CONFLUENCE_SITE_URL" == "https://confluence.corp.example.com"
          && !(hasName tokenEnv "ATLASSIAN_CLIENT_SECRET") then [ ]
        else [ "atlassian auth = \"token\" did not give the broker the sites and flavors, or still sent the OAuth client" ])
    ++ (if map (v: v.secret) tokenVols == [
          { secretName = "jira-pat"; optional = true; items = [ { key = "JIRA_TOKEN"; path = "token"; } ]; }
          { secretName = "wiki-pat"; optional = true; items = [ { key = "pat"; path = "token"; } ]; }
        ] && map (m: m.mountPath) tokenMounts == [ "/var/run/scooter/atlassian/jira" "/var/run/scooter/atlassian/confluence" ]
        then [ ] else [ "atlassian auth = \"token\" did not mount each product's token at /var/run/scooter/atlassian/<product>: ${builtins.toJSON tokenVols}" ])
    ++ (if valueOf tokenSandbox "JIRA_SITE_URL" == "https://jira.corp.example.com" && !(hasName tokenSandbox "ATLASSIAN_CLOUD_ID")
        then [ ] else [ "atlassian auth = \"token\": the workspace has no JIRA_SITE_URL for the skill, or still a cloud id" ])
    ++ (if renders { contribs.atlassian = { lib, ... }: nixpkgsLib.recursiveUpdate (tokenCfg { inherit lib; }) {
          confluence.siteUrl = "https://jira.corp.example.com/wiki"; }; }
        then [ "Jira and Confluence on one host with different tokenSecrets rendered; the forge proxy can only hold one" ] else [ ])
    ++ (if renders { contribs.atlassian = nixpkgsLib.mkForce { enable = false; }; contribs.jira.enable = true; }
        then [ "contribs.jira.enable = true rendered without contribs.atlassian — an old config ships Jira with no OAuth client and no error" ]
        else [ ])
    # Confluence's chip and cards follow confluence.enable.
    ++ (let on = uiManifestOf { }; off = uiManifestOf { contribs.atlassian.confluence.enable = nixpkgsLib.mkForce false; }; in
        (if (on.sources.atlassian-confluence.label or null) == "Confluence" && builtins.elem "atlassian-confluence" on.linkProviders
            && (on.toolCards.confluence_comment.provider or null) == "atlassian-confluence" then [ ]
         else [ "the UI manifest has no Confluence source, link chip or comment card with atlassian on" ])
        ++ (if off.sources ? atlassian-confluence || off.toolCards ? confluence_comment || builtins.elem "atlassian-confluence" off.linkProviders
            then [ "atlassian.confluence.enable = false still ships Confluence's chip or tool cards" ] else [ ])
        ++ (if on.sources ? jira then [ ] else [ "the Jira source row went missing beside Confluence's" ]))
    ++ (if convUiThrow { contribs.atlassian.ui.sources.confluence = { label = "C"; icon = ../contrib/atlassian/confluence.svg; color = "#000"; }; } then [ ]
        else [ "a ui.sources id without its contrib's prefix rendered" ])
    ++ (if convUiThrow { contribs.atlassian.ui.tools.confluence_comment.source = nixpkgsLib.mkForce "atlassian-nope"; } then [ ]
        else [ "a tool card naming a missing source row rendered" ]);

  # scooter.workspace.volumes reaches the provisioner as WORKSPACE_VOLUME_CLAIMS: defaults keep the
  # overlay claim on the warm pool, an override and the renamed workspaceStorageClass land on
  # the workspace claim, and an overlay class off the pool fails the render.
  claimsOf = e: builtins.fromJSON (builtins.head (builtins.filter (x: x.name == "WORKSPACE_VOLUME_CLAIMS")
    e.config.kubernetes.resources.deployments.agent-host.spec.template.spec.containers.agent-host.env)).value;
  withVolumes = m: evalPlatform { module = { imports = [ ./kubenix-config.nix m ]; }; };
  defaultClaims = claimsOf platform;
  setClaims = claimsOf (withVolumes {
    scooter.workspace.volumes.workspace = { spec.storageClassName = "gp3"; metadata.labels.tier = "fast"; };
  });
  legacyClaims = claimsOf (withVolumes { scooter.workspaceStorageClass = "legacy"; });
  growPlatform = withVolumes { scooter.workspace.volumes.workspace = { maxStorage = "200Gi"; autoMaxStorage = "50Gi"; }; };
  growClaims = claimsOf growPlatform;
  growEnv = growPlatform.config.kubernetes.resources.deployments.agent-host.spec.template.spec.containers.agent-host.env;
  growVal = name: let m = builtins.filter (e: e.name == name) growEnv; in if m == [ ] then "" else (builtins.head m).value;
  offPool = builtins.tryEval (builtins.deepSeq
    (claimsOf (withVolumes { scooter.workspace.volumes.overlay.spec.storageClassName = "elsewhere"; })) true);
  volumeProblems =
    (if defaultClaims.workspace or null == { metadata.name = "workspace"; spec = { accessModes = [ "ReadWriteOnce" ]; resources.requests.storage = "10Gi"; }; }
     then [ ] else [ "WORKSPACE_VOLUME_CLAIMS.workspace is not the 10Gi RWO default" ])
    ++ (if (defaultClaims.scooter-rw.spec.storageClassName or null) == platform.config.scooter.warmStore.storageClass
        then [ ] else [ "WORKSPACE_VOLUME_CLAIMS.scooter-rw is off the warm-store pool class" ])
    ++ (if setClaims.workspace.spec.storageClassName or null == "gp3" && setClaims.workspace.metadata.labels.tier or null == "fast"
          && setClaims.workspace.spec.resources.requests.storage or null == "10Gi"
        then [ ] else [ "scooter.workspace.volumes.workspace did not merge onto the default claim" ])
    ++ (if legacyClaims.workspace.spec.storageClassName or null == "legacy" then [ ]
        else [ "scooter.workspaceStorageClass no longer reaches the workspace claim" ])
    ++ (if !offPool.success then [ ]
        else [ "an overlay claim class off the warm-store pool rendered instead of failing" ])
    ++ (if !(hasName hostEnv "WORKSPACE_VOLUME_MAX_STORAGE") then [ ]
        else [ "WORKSPACE_VOLUME_MAX_STORAGE set by default (expand_workspace must be opt-in)" ])
    ++ (if growVal "WORKSPACE_VOLUME_MAX_STORAGE" == "200Gi" && growVal "WORKSPACE_VOLUME_AUTO_MAX_STORAGE" == "50Gi"
          && !(setClaims.workspace ? maxStorage) && !(growClaims.workspace ? maxStorage)
        then [ ] else [ "scooter.workspace.volumes.workspace.{maxStorage,autoMaxStorage} did not reach the agent-host env alone" ]);

  # Workspace self-access: the router serves the listener, a Service fronts it, and every workspace
  # gets the token audience and the URL to reach it.
  routerPorts =
    let ctrs = builtins.attrValues (res.deployments.conversation-router.spec.template.spec.containers or { });
    in builtins.concatMap (c: c.ports or [ ]) ctrs;
  hostEnvVal = name: let m = builtins.filter (e: e.name == name) hostEnv; in if m == [ ] then "" else (builtins.head m).value;
  # The broker reads private conversations' owners to pick per-user credentials.
  conversationServiceProblems =
    if builtins.match ".*:agent-broker.*" (hostEnvVal "CONVERSATION_SERVICE_ACCOUNTS") != null then [ ]
    else [ "host.env.CONVERSATION_SERVICE_ACCOUNTS omits the broker SA (private conversations get no user credentials)" ];
  selfAccessProblems =
    (if hasName routerEnv "SELF_LISTEN_ADDR" then [ ] else [ "router.env.SELF_LISTEN_ADDR (selfAccess.enable not wired into the router)" ])
    ++ (if hasName routerPorts "self" then [ ] else [ "router port `self` missing — the Service below has nothing to target" ])
    ++ (if (res.services or { }) ? conversation-router-self then [ ] else [ "services.conversation-router-self missing" ])
    ++ (if builtins.elem "scooter-self" (builtins.filter builtins.isString (builtins.split "," (hostEnvVal "SCOOTER_TOKEN_AUDIENCES"))) then [ ]
        else [ "host.env.SCOOTER_TOKEN_AUDIENCES lacks scooter-self — workspaces get no token for the listener" ])
    ++ (if (builtins.fromJSON (if hostEnvVal "SCOOTER_ENV" == "" then "{}" else hostEnvVal "SCOOTER_ENV")) ? SCOOTER_SELF_URL then [ ]
        else [ "host.env.SCOOTER_ENV lacks SCOOTER_SELF_URL — the workspace cannot find the listener" ]);

  # Sandbox isolation renders by default, admits only the SA-token surfaces, and turns off.
  sandboxNp = (res.networkPolicies or { }).sandbox-isolation or null;
  npEgress = if sandboxNp == null then [ ] else sandboxNp.spec.egress;
  npPeerApps = rule: map (p: p.podSelector.matchLabels.app or null) (rule.to or [ ]);
  npPortsTo = app: builtins.concatMap (r: if builtins.elem app (npPeerApps r) then map (p: p.port) (r.ports or [ ]) else [ ]) npEgress;
  ctrPortNames = dep: builtins.concatMap (c: map (p: p.name or "") (c.ports or [ ]))
    (builtins.attrValues (res.deployments.${dep}.spec.template.spec.containers or { }));
  npInternet = builtins.concatMap (r: builtins.filter (p: p ? ipBlock) (r.to or [ ])) npEgress;
  npProblems =
    if sandboxNp == null then [ "networkPolicies.sandbox-isolation missing (networkPolicy.enable defaults to true)" ] else
    (if sandboxNp.spec.podSelector.matchExpressions or [ ] == [ { key = "agents.x-k8s.io/sandbox-name-hash"; operator = "Exists"; } ] then [ ]
     else [ "sandbox-isolation does not select sandbox pods by agents.x-k8s.io/sandbox-name-hash (the controller strips the template label)" ])
    ++ (if npPortsTo "agent-broker" == [ "http" "forge-proxy" ] then [ ]
        else [ "sandbox-isolation must admit the broker's http and forge-proxy ports, got ${builtins.toJSON (npPortsTo "agent-broker")}" ])
    ++ (if npPortsTo "conversation-router" == [ "self" ] then [ ]
        else [ "sandbox-isolation must admit the router's `self` port only, got ${builtins.toJSON (npPortsTo "conversation-router")}" ])
    ++ builtins.concatMap (n: if builtins.elem n (ctrPortNames "agent-broker") then [ ] else [ "sandbox-isolation names broker port `${n}`, which the broker does not declare" ]) (npPortsTo "agent-broker")
    ++ (if hasName routerPorts "self" then [ ] else [ "sandbox-isolation names router port `self`, which the router does not declare" ])
    ++ builtins.concatMap (app: if npPortsTo app == [ ] then [ ] else [ "sandbox-isolation lets workspaces reach ${app}" ]) [ "agent-host" "agent-shared-db" "agent-webhooks" "agent-scheduler" "ui" ]
    # Only the agent-host reaches a workspace's MCP ports; the router gets everything else.
    ++ (let
          mcp = import ../modules/workspace-os/mcp-port-range.nix;
          from = r: map (p: p.podSelector.matchLabels.app or null) (r.from or [ ]);
          got = map (r: { apps = from r; ports = r.ports or null; }) sandboxNp.spec.ingress;
          want = [
            { apps = [ "agent-host" ]; ports = null; }
            { apps = [ "conversation-router" ]; ports = [
                { protocol = "TCP"; port = 1; endPort = mcp.first - 1; }
                { protocol = "TCP"; port = mcp.last + 1; endPort = 65535; }
              ]; }
          ];
        in if got == want then [ ]
           else [ "sandbox-isolation ingress must admit only the agent-host, and the router outside the MCP range, got ${builtins.toJSON got}" ])
    ++ (if builtins.all (b: b.ipBlock.cidr == "0.0.0.0/0" && builtins.all (c: builtins.elem c b.ipBlock.except) [ "10.0.0.0/8" "100.64.0.0/10" "169.254.0.0/16" ]) npInternet && npInternet != [ ] then [ ]
        else [ "sandbox-isolation internet egress must except the pod/tailnet/metadata ranges" ])
    ++ (if ((evalPlatform { module = { lib, ... }: { imports = [ ./kubenix-config.nix ]; scooter.networkPolicy.enable = lib.mkForce false; }; }).config.kubernetes.resources.networkPolicies or { }) ? sandbox-isolation
        then [ "networkPolicy.enable = false still renders sandbox-isolation" ] else [ ])
    # The any-destination rule (no `to`) carries exactly udpPorts and tcpPorts.
    ++ (let
          np = platform.config.scooter.networkPolicy;
          anyRules = builtins.filter (r: !(r ? to)) npEgress;
          want = map (port: { protocol = "UDP"; inherit port; }) np.udpPorts
            ++ map (port: { protocol = "TCP"; inherit port; }) np.tcpPorts;
        in if builtins.length anyRules == 1 && (builtins.head anyRules).ports == want then [ ]
           else [ "sandbox-isolation any-destination rule must allow networkPolicy.udpPorts/tcpPorts ${builtins.toJSON want}, got ${builtins.toJSON (map (r: r.ports or [ ]) anyRules)}" ])
    # With no ports, the rule must vanish: an empty `ports` allows all egress.
    ++ (if builtins.any (r: !(r ? to)) (((evalPlatform { module = { lib, ... }: { imports = [ ./kubenix-config.nix ]; scooter.networkPolicy = { udpPorts = lib.mkForce [ ]; tcpPorts = lib.mkForce [ ]; }; }; }).config.kubernetes.resources.networkPolicies.sandbox-isolation.spec.egress))
        then [ "sandbox-isolation renders a port-less any-destination rule when udpPorts and tcpPorts are empty" ] else [ ])
    # Agent-host pods admit only the router and controller, matched by their real pod labels.
    ++ (let
          hostNp = (res.networkPolicies or { }).agent-host-ingress or null;
          podApp = dep: res.deployments.${dep}.spec.template.metadata.labels.app or null;
          from = if hostNp == null then [ ] else builtins.concatMap (r: map (p: p.podSelector.matchLabels.app or null) (r.from or [ ])) hostNp.spec.ingress;
        in if hostNp == null then [ "networkPolicies.agent-host-ingress missing (networkPolicy.enable defaults to true)" ] else
          (if hostNp.spec.podSelector.matchLabels.app == podApp "agent-host" then [ ] else [ "agent-host-ingress does not select the agent-host pods" ])
          ++ (if from == [ (podApp "conversation-router") (podApp "conversation-controller") ] then [ ]
              else [ "agent-host-ingress must admit only the router and controller pods, got ${builtins.toJSON from}" ])
          ++ (if builtins.all (r: r ? from) hostNp.spec.ingress then [ ] else [ "agent-host-ingress has a rule admitting any source" ]));

  # A contrib's approval declaration reaches the agent-host, and with aws off it does not.
  approvalsJson =
    let m = builtins.filter (e: e.name == "APPROVAL_CONTRIBS_JSON") hostEnv;
    in if m == [ ] then null else builtins.fromJSON (builtins.head m).value;
  awsOffApprovals =
    let ctrs = builtins.attrValues (awsOffPlatform.config.kubernetes.resources.deployments.agent-host.spec.template.spec.containers or { });
    in builtins.concatMap (c: c.env or [ ]) ctrs;
  echoApprovalRow = (evalPlatform {
    module = { imports = [ ./kubenix-config.nix ]; contribs.echo.enable = nixpkgsLib.mkForce true; };
  }).config.scooter.approvals.echo or { };
  approvalProblems =
    (if approvalsJson != null then [ ]
     else [ ("host.env.APPROVAL_CONTRIBS_JSON missing — aws declares approvals but the"
             + " agent-host has no route to relay an answer to, so every Approve click"
             + " is recorded nowhere") ])
    ++ (if approvalsJson == null || approvalsJson ? aws then [ ]
        else [ "APPROVAL_CONTRIBS_JSON has no aws row (contrib/aws/default.nix declares one)" ])
    ++ (if approvalsJson == null || (approvalsJson.aws.brokerPrefix or "") == "/aws/aws" then [ ]
        else [ "aws.brokerPrefix must be /aws/aws — the core mounts a provider at /{name} and the transport adds its own prefix" ])
    ++ (if approvalsJson == null || (approvalsJson.aws.pendingPath or null) != null then [ ]
        else [ ("aws.pendingPath is null — an approval window lost to a pod rollout would"
                + " never be re-raised, leaving a blocked agent and a user with nothing to click") ])
    ++ (if approvalsJson == null || (approvalsJson.aws.grantsPrefix or null) == "/aws/grants" then [ ]
        else [ "aws.grantsPrefix must be /aws/grants, where its role grants are listed and changed" ])
    ++ (if approvalsJson == null || (approvalsJson.commits.pendingPath or null) == "/commits/approvals/pending" then [ ]
        else [ "APPROVAL_CONTRIBS_JSON has no commits row at /commits/approvals/pending" ])
    # Every enabled contrib declaring approvals gets a row, by default at /<name>/approvals.
    ++ map (n: "contribs.${n} declares approvals but APPROVAL_CONTRIBS_JSON has no row with a pendingPath for it")
        (builtins.filter (n: (approvalsJson.${n}.pendingPath or null) == null)
          (builtins.attrNames (nixpkgsLib.filterAttrs (_: c: c.enable && c.approvals != null) platform.config.contribs)))
    ++ (if (echoApprovalRow.grantsPrefix or null) == null then [ ]
        else [ "echo leaves no grants, yet its APPROVAL_CONTRIBS_JSON row has a grantsPrefix" ])
    ++ (if (echoApprovalRow.brokerPrefix or null) == "/echo/approvals" then [ ]
        else [ "enabling echo, which declares approvals, did not route it to the derived /echo/approvals" ])
    ++ (if !(platform.config.scooter.approvals ? echo) then [ ]
        else [ "echo is disabled but has an APPROVAL_CONTRIBS_JSON row" ])
    # Other contribs may still raise approvals; only aws's row must go.
    ++ (if builtins.all (e: e.name != "APPROVAL_CONTRIBS_JSON" || !(builtins.fromJSON e.value ? aws)) awsOffApprovals then [ ]
        else [ "aws-off: APPROVAL_CONTRIBS_JSON still has an aws row — approvals are not gated on the contrib's own enable" ]);

  # Slack hears of every pending question, at the route its broker half mounts.
  awaitingNotifyJson =
    let m = builtins.filter (e: e.name == "AWAITING_INPUT_NOTIFY_JSON") hostEnv;
    in if m == [ ] then { } else builtins.fromJSON (builtins.head m).value;
  awaitingNotifyProblems =
    if (awaitingNotifyJson.slack.path or null) == "/slack/awaiting-input" then [ ]
    else [ "AWAITING_INPUT_NOTIFY_JSON has no slack row at /slack/awaiting-input, so a Slack thread never sees the agent waiting" ];

  # `permission_requests` is declared whenever aws is built, even with the broker off.
  brokerOffPlatform = evalPlatform {
    module = { lib, ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.broker.enable = lib.mkForce false;
    };
  };
  brokerOffTables = brokerOffPlatform.config.scooter.db.broker.tables or { };
  stage2Problems =
    (if brokerOffTables ? permission_requests then [ ]
     else [ ("broker-off: scooter.db.broker.tables.permission_requests missing —"
             + " a contrib's table declaration is gated on the DEPLOYMENT running it,"
             + " so `just db-generate` drops the table and the migration history no"
             + " longer describes this tree") ])
    ++ (if (brokerOffTables.permission_requests.writers or [ ]) == [ "broker" ] then [ ]
        else [ "permission_requests.writers should be [\"broker\"] (the contrib writes through the broker's role)" ])
    # Negative half: unshipping aws drops the table.
    ++ (if (awsOffPlatform.config.scooter.db.broker.tables or { }) ? permission_requests
        then [ ("aws-off: permission_requests is declared with aws UNSHIPPED — the"
                + " table declaration is not gated on the contrib being built, so the"
                + " schema describes a writer no image contains") ] else [ ]);

  # aws owns a database (contribs.aws.db): created on the broker's role, migrated as
  # that role, its rows copied out of `broker` once, and named on the broker pod.
  migrateEnv = res.jobs.agent-db-migrate.spec.template.spec.containers.migrate.env;
  contribEnvValue = l: n: let m = builtins.filter (e: e.name == n) l; in if m == [ ] then null else (builtins.head m).value;
  initScript = let c = res.jobs.agent-postgres-init.spec.template.spec.containers.sql.command; in
    builtins.elemAt c (builtins.length c - 1);
  hasWord = w: s: builtins.elem w (builtins.filter builtins.isString (builtins.split "[ \n]+" s));
  # Every reader table grant waits for agent-db-migrate's table first, since the
  # two Jobs run concurrently and a crash-looping init stalls behind kubelet backoff.
  initLines = nixpkgsLib.splitString "\n" initScript;
  initGrantIdx = builtins.filter (i: builtins.match ".*ON TABLE public[.].*" (builtins.elemAt initLines i) != null)
    (nixpkgsLib.range 1 (builtins.length initLines - 1));
  initGrantProblems =
    (if initGrantIdx != [ ] then [ ] else [ "agent-postgres-init grants on no reader table — the wait_table check below is vacuous" ])
    ++ map (i: "agent-postgres-init grants before waiting for the table: ${nixpkgsLib.trim (builtins.elemAt initLines i)}")
      (builtins.filter (i: builtins.match ''[[:space:]]*wait_table .*'' (builtins.elemAt initLines (i - 1)) == null) initGrantIdx);
  # Each Postgres Deployment gates on its databases' migrations.
  gateOf = r: d:
    let ics = r.deployments.${d}.spec.template.spec.initContainers or [ ];
        m = builtins.filter (c: c.name == "wait-for-schema") ics;
    in if m == [ ] then null else builtins.head m;
  gateScriptOf = r: d: let g = gateOf r d; in if g == null then "" else nixpkgsLib.last g.command;
  gateWaitsOn = r: d: db: builtins.match ".*-d \"${db}\" -tAc.*" (gateScriptOf r d) != null;
  askUserOffRes = (evalPlatform {
    module = { ... }: { imports = [ ./kubenix-config.nix ]; config = askUserOff; };
  }).config.kubernetes.resources;
  gateVersions = platform.config.scooter.schemaGate.versions;
  schemaGateProblems =
    builtins.concatMap (d: if gateOf res d != null then [ ] else [ "deployments.${d} has no wait-for-schema initContainer" ])
      [ "agent-host" "conversation-router" "conversation-controller" "agent-scheduler" "agent-broker" "agent-webhooks" "byoc-controller" ]
    ++ builtins.concatMap ({ d, db }: if gateWaitsOn res d db then [ ] else [ "deployments.${d}'s schema gate does not wait on ${db}" ])
      [ { d = "agent-host"; db = "agent_host"; } { d = "conversation-router"; db = "agent_host"; }
        { d = "conversation-router"; db = "contrib_ask_user"; } { d = "agent-broker"; db = "contrib_aws"; }
        { d = "agent-scheduler"; db = "scheduler"; } ]
    ++ (if builtins.match ".*-U \"conversation_router\".*" (gateScriptOf res "conversation-router") != null then [ ]
        else [ "conversation-router's schema gate does not connect as its own role" ])
    ++ (if builtins.match ".*>= '${gateVersions.agent_host or "none"}'.*" (gateScriptOf res "agent-host") != null then [ ]
        else [ "agent-host's schema gate does not expect the newest agent_host migration" ])
    ++ (if gateWaitsOn askUserOffRes "conversation-router" "contrib_ask_user"
        then [ "conversation-router waits on contrib_ask_user while ask-user is disabled" ] else [ ])
    ++ (if builtins.match ''.*GRANT SELECT ON TABLE atlas_schema_revisions[.]atlas_schema_revisions TO "conversation_router".*'' initScript != null then [ ]
        else [ "agent-postgres-init does not let conversation_router read agent_host's Atlas revisions, so its schema gate never passes" ]);
  contribDbProblems =
    (if hasWord "contrib_aws:broker" (toString (contribEnvValue migrateEnv "DB_ENVS")) then [ ]
     else [ "migrate.env.DB_ENVS lacks contrib_aws:broker — aws's own database is never migrated, or not as the broker's role" ])
    ++ (if hasWord "contrib_aws:permission_requests:broker" (toString (contribEnvValue migrateEnv "DB_COPIES")) then [ ]
        else [ "migrate.env.DB_COPIES lacks contrib_aws:permission_requests:broker — the old rows would be left behind in broker" ])
    ++ (if builtins.match ''.*CREATE DATABASE "contrib_aws" OWNER "broker".*'' initScript != null then [ ]
        else [ "agent-postgres-init does not create contrib_aws owned by broker" ])
    ++ (if builtins.match ".*agent-pg-contrib.*" initScript == null then [ ]
        else [ "agent-postgres-init mints a per-contrib Secret — roles stay per service, and a second Secret for broker would reset its password" ])
    ++ (if contribEnvValue brokerEnv "CONTRIB_AWS_DB_NAME" == "contrib_aws" then [ ]
        else [ "broker.env.CONTRIB_AWS_DB_NAME != contrib_aws — the store would connect to the wrong database" ])
    ++ (if (platform.config.scooter.db.contrib_aws.sqlDir or null) == "contrib/aws/sql" then [ ]
        else [ "scooter.db.contrib_aws.sqlDir != contrib/aws/sql — its migrations would be looked for in lib/sql" ])
    # Unshipping aws drops its database entirely.
    ++ (if (awsOffPlatform.config.scooter.db or { }) ? contrib_aws
        then [ "aws-off: scooter.db.contrib_aws still declared — a database for a contrib no image contains" ] else [ ]);

  # A contrib database grants other services table-scoped access on their own roles,
  # and `db.owner` moves it onto another service's role.
  grantPlatform = evalPlatform {
    module = { ... }: {
      imports = [ ./kubenix-config.nix ];
      contribs.aws.db.tables.permission_requests = {
        writers = [ "broker" "agent-host" ];
        readers = [ "conversation-router" ];
      };
    };
  };
  ownerPlatform = evalPlatform {
    module = { lib, ... }: {
      imports = [ ./kubenix-config.nix ];
      contribs.aws.db.owner = "agent-host";
      contribs.aws.db.tables.permission_requests.copyFrom = lib.mkForce null;
    };
  };
  scriptOf = r: let c = r.jobs.agent-postgres-init.spec.template.spec.containers.sql.command; in
    builtins.elemAt c (builtins.length c - 1);
  deployEnv = r: d: builtins.concatMap (c: c.env or [ ])
    (builtins.attrValues (r.deployments.${d}.spec.template.spec.containers or { }));
  grantRes = grantPlatform.config.kubernetes.resources;
  grantScript = scriptOf grantRes;
  has = re: str: builtins.match ".*${re}.*" str != null;
  contribGrantProblems =
    (if has ''GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public."permission_requests" TO "agent_host"'' grantScript then [ ]
     else [ "contrib grants: agent-host is a writer of contrib_aws.permission_requests but its role gets no read-write grant" ])
    ++ (if has ''GRANT SELECT ON TABLE public."permission_requests" TO "conversation_router"'' grantScript then [ ]
        else [ "contrib grants: conversation-router is a reader of contrib_aws.permission_requests but its role gets no SELECT" ])
    ++ (if has ''GRANT CONNECT ON DATABASE "contrib_aws" TO "conversation_router"'' grantScript then [ ]
        else [ "contrib grants: conversation_router cannot CONNECT to contrib_aws" ])
    ++ (if contribEnvValue (deployEnv grantRes "agent-host") "CONTRIB_AWS_DB_NAME" == "contrib_aws" then [ ]
        else [ "contrib grants: agent-host.env.CONTRIB_AWS_DB_NAME missing — granted access but cannot find the database" ])
    ++ (if contribEnvValue (deployEnv grantRes "conversation-router") "CONTRIB_AWS_DB_NAME" == "contrib_aws" then [ ]
        else [ "contrib grants: conversation-router.env.CONTRIB_AWS_DB_NAME missing" ])
    # Without the grant, neither the role nor the pod learns about the database.
    ++ (if has ''TO "agent_host"'' initScript then [ "contrib grants: the example grants agent_host on a contrib database nobody listed it for" ] else [ ])
    ++ (if contribEnvValue hostEnv "CONTRIB_AWS_DB_NAME" == null then [ ]
        else [ "contrib grants: agent-host.env.CONTRIB_AWS_DB_NAME set though agent-host has no access" ])
    ++ (if has ''CREATE DATABASE "contrib_aws" OWNER "agent_host"'' (scriptOf ownerPlatform.config.kubernetes.resources) then [ ]
        else [ "db.owner = agent-host: contrib_aws is not created on the agent_host role" ])
    ++ (if hasWord "contrib_aws:agent_host" (toString (contribEnvValue
          ownerPlatform.config.kubernetes.resources.jobs.agent-db-migrate.spec.template.spec.containers.migrate.env "DB_ENVS")) then [ ]
        else [ "db.owner = agent-host: contrib_aws is not migrated as agent_host" ]);

  # The broker tables are dropped only on a deployment that opts in.
  retirePlatform = evalPlatform {
    module = { ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.dbMigrate.retireCopiedTables = true;
    };
  };
  retireEnv = retirePlatform.config.kubernetes.resources.jobs.agent-db-migrate.spec.template.spec.containers.migrate.env;
  retireProblems =
    (if contribEnvValue migrateEnv "DB_RETIRE_COPIED" == null then [ ]
     else [ "migrate.env.DB_RETIRE_COPIED is set by default — every deployment would drop the broker tables on upgrade" ])
    ++ (if contribEnvValue retireEnv "DB_RETIRE_COPIED" == "1" then [ ]
        else [ "dbMigrate.retireCopiedTables = true does not set migrate.env.DB_RETIRE_COPIED — the tables would never be dropped" ]);

  # `broker.fga` is a core option, so the render proving it is fga on with aws off.
  fgaNoAwsPlatform = evalPlatform {
    module = { lib, ... }: {
      imports = [ ./kubenix-config.nix ];
      # mkForce the attr so the config goes with it.
      contribs.aws = lib.mkForce { enable = false; };
      scooter.broker.fga.enable = true;
    };
  };
  fnaRes = fgaNoAwsPlatform.config.kubernetes.resources;
  fnaBrokerEnv = builtins.concatMap (c: c.env or [ ])
    (builtins.attrValues (fnaRes.deployments.agent-broker.spec.template.spec.containers or { }));
  fgaProblems =
    (if (fnaRes.deployments or { }) ? openfga then [ ]
     else [ "fga-without-aws: deployments.openfga missing — the authorization server is still gated on an integration" ])
    ++ (if countNamed fnaBrokerEnv "FGA_ENABLED" == 1 then [ ]
        else [ "fga-without-aws: broker.env.FGA_ENABLED missing — the broker builds a NoopAuthorizer and every approver check passes" ])
    ++ (if (fgaNoAwsPlatform.config.scooter.postgres.consumers or { }) ? openfga then [ ]
        else [ "fga-without-aws: postgres.consumers.openfga missing — openfga has no database or role" ]);

  # Roles reach both services; FGA_TYPES carries contrib types.
  rolesPlatform = evalPlatform {
    module = { ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.roles.ops = { members = [ "ops@example.com" "role:admin" ]; };
      scooter.broker.fga.enable = true;
      contribs.aws.permissions.approvers = [ "role:ops" ];
    };
  };
  rolesRes = rolesPlatform.config.kubernetes.resources;
  rolesEnvOf = d: builtins.concatMap (c: c.env or [ ])
    (builtins.attrValues (rolesRes.deployments.${d}.spec.template.spec.containers or { }));
  rolesValue = d: n: (nixpkgsLib.findFirst (e: e.name == n) { value = null; } (rolesEnvOf d)).value;
  rolesJson = d: builtins.fromJSON (rolesValue d "SCOOTER_ROLES");
  # Undeclared roles and include cycles must fail the eval.
  rolesThrows = module: let p = evalPlatform { inherit module; }; in !(builtins.tryEval (builtins.deepSeq
    [ p.config.scooter.rolesJson p.config.kubernetes.resources.configMaps ] null)).success;
  rolesProblems =
    (if (rolesJson "agent-host").ops.members == [ "ops@example.com" "role:admin" ] then [ ]
     else [ "roles: agent-host.env.SCOOTER_ROLES does not carry scooter.roles" ])
    ++ (if (rolesJson "agent-broker").approvers.members == [ "role:admin" ] then [ ]
        else [ "roles: broker.env.SCOOTER_ROLES does not carry scooter.roles" ])
    ++ (if (builtins.fromJSON (rolesValue "agent-broker" "FGA_TYPES")) ? aws_account then [ ]
        else [ "roles: broker.env.FGA_TYPES lacks aws's aws_account type — its role approvers can't be written" ])
    ++ (if rolesThrows ({ ... }: { imports = [ ./kubenix-config.nix ]; scooter.roles.a.members = [ "role:nope" ]; }) then [ ]
        else [ "roles: an include of an undeclared role evaluates" ])
    ++ (if rolesThrows ({ ... }: { imports = [ ./kubenix-config.nix ];
          scooter.roles.a.members = [ "role:b" ]; scooter.roles.b.members = [ "role:a" ]; }) then [ ]
        else [ "roles: a cycle of role includes evaluates" ])
    ++ (if rolesThrows ({ ... }: { imports = [ ./kubenix-config.nix ]; contribs.aws.permissions.approvers = [ "role:nope" ]; }) then [ ]
        else [ "roles: an aws approver naming an undeclared role evaluates" ]);

  # The approver allowlist belongs to core auth and shares reads it too, so with aws
  # off and shares on the env must be present and name the agent-host (an empty
  # value authenticates nobody).
  sharesNoAwsPlatform = evalPlatform {
    module = { lib, ... }: {
      imports = [ ./kubenix-config.nix ];
      # mkForce the attr so the config goes with it.
      contribs.aws = lib.mkForce { enable = false; };
      # shares.enable stays true from the example.
    };
  };
  snaBrokerEnv =
    let ctrs = builtins.attrValues (sharesNoAwsPlatform.config.kubernetes.resources.deployments.agent-broker.spec.template.spec.containers or { });
    in builtins.concatMap (c: c.env or [ ]) ctrs;
  snaApprover =
    let m = builtins.filter (e: e.name == "APPROVER_SERVICE_ACCOUNTS") snaBrokerEnv;
    in if m == [ ] then "" else (builtins.head m).value or "";
  approverProblems =
    (if snaApprover != "" then [ ]
     else [ ("shares-without-aws: broker.env.APPROVER_SERVICE_ACCOUNTS missing or empty"
             + " — the agent-host is not an approver, so the UI's cross-conversation"
             + " share listing 403s") ])
    ++ (if builtins.elem "system:serviceaccount:${sharesNoAwsPlatform.config.scooter.namespace}:agent-host" (nixpkgsLib.splitString "," snaApprover) then [ ]
        else [ "broker.env.APPROVER_SERVICE_ACCOUNTS does not name the agent-host: '${snaApprover}'" ]);

  # Every container carrying a `<prefix>DB_HOST` must also carry `<prefix>DB_SSLMODE`
  # once the deployment sets one, derived from what each workload emits; this needs a
  # non-cluster render because in-cluster leaves sslmode null.
  tlsPlatform = evalPlatform {
    module = { lib, ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.postgres.external = {
        host = "pg.example.invalid";
        sslmode = "require";
        user = "postgres";
        passwordSecret = { name = "pg-admin"; key = "password"; };
      };
    };
  };
  tlsRes = tlsPlatform.config.kubernetes.resources;
  # Every container of every workload kind.
  # Per-conversation service origins: with ingress.workspaceDomain set, a wildcard Ingress
  # goes straight to the router, and the router and agent-host both learn the domain.
  sandboxRes = (evalPlatform {
    module = { lib, ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.ingress.workspaceDomain = "sandbox.example.com";
      scooter.ingress.workspaceTlsSecretName = "sandbox-wildcard-tls";
    };
  }).config.kubernetes.resources;
  envIn = dep: name:
    let env = builtins.concatMap (c: c.env or [ ])
          (builtins.attrValues (sandboxRes.deployments.${dep}.spec.template.spec.containers or { }));
        m = builtins.filter (e: e.name == name) env;
    in if m == [ ] then null else (builtins.head m).value;
  sbIngress = sandboxRes.ingresses.sandbox-services or null;
  sandboxOriginProblems =
    (if (res.ingresses or { }) ? sandbox-services then
    [ "the sandbox-services Ingress renders with no ingress.workspaceDomain" ] else [ ])
    ++ (if sbIngress == null then
    [ "ingress.workspaceDomain set but no sandbox-services Ingress rendered" ]
    else
      let rule = builtins.head sbIngress.spec.rules; in
      (if rule.host != "*.sandbox.example.com" then [ "sandbox-services Ingress host is ${rule.host}, not *.sandbox.example.com" ] else [ ])
      ++ (let b = (builtins.head rule.http.paths).backend.service; in
          if b.name != "agent-host" || (b.port.name or "") != "sandbox" then
          [ "sandbox-services Ingress must go to the router's workspace listener (agent-host Service, port `sandbox`); any other port exposes the router's API on the wildcard host" ] else [ ])
      ++ (if !(builtins.any (p: p.name == "sandbox" && p.targetPort == "sandbox") (sandboxRes.services.agent-host.spec.ports or [ ])) then
          [ "the agent-host Service has no `sandbox` port for the wildcard Ingress" ] else [ ])
      ++ (if builtins.any (p: p.name == "sandbox") (res.services.agent-host.spec.ports or [ ]) then
          [ "the agent-host Service exposes a `sandbox` port with no ingress.workspaceDomain" ] else [ ])
      ++ (if (builtins.head (sbIngress.spec.tls or [ { } ])).secretName or "" != "sandbox-wildcard-tls" then
          [ "sandbox-services Ingress does not use workspaceTlsSecretName" ] else [ ]))
    ++ (if envIn "conversation-router" "WORKSPACE_LISTEN_ADDR" != ":8082" then
    [ "the conversation-router does not get WORKSPACE_LISTEN_ADDR, so its workspace listener is not the port the Service targets" ] else [ ])
    ++ (if envIn "conversation-router" "WORKSPACE_DOMAIN" != "sandbox.example.com" then
    [ "the conversation-router does not get WORKSPACE_DOMAIN, so it never routes workspace hosts" ] else [ ])
    ++ (if envIn "agent-host" "WORKSPACE_DOMAIN" != "sandbox.example.com" then
    [ "the agent-host does not get WORKSPACE_DOMAIN, so workspaces never learn their origin" ] else [ ])
    ++ (if envIn "ui" "WORKSPACE_DOMAIN" != "sandbox.example.com" then
    [ "the ui does not get WORKSPACE_DOMAIN, so no workspace can frame its own /chat/<id>" ] else [ ]);
  allWorkloads = builtins.concatMap
    (kind: builtins.attrValues (tlsRes.${kind} or { }))
    [ "deployments" "statefulSets" "jobs" "cronJobs" ];
  containersOf = w:
    let spec = w.spec.template.spec or (w.spec.jobTemplate.spec.template.spec or { });
    in builtins.attrValues (spec.containers or { });
  # "AGENT_HOST_DB_HOST" -> "AGENT_HOST_DB_", "DB_HOST" -> "DB_"
  prefixOf = name: builtins.substring 0 (builtins.stringLength name - 4) name;
  # A derived check can pass by scanning nothing, so fail if the examined count collapses.
  dbHostCount = builtins.length (builtins.concatMap
    (w: builtins.concatMap
      (c: builtins.filter (n: builtins.match ".*DB_HOST" n != null) (map (e: e.name) (c.env or [ ])))
      (containersOf w))
    allWorkloads);
  vacuityProblems = if dbHostCount >= 6 then [ ]
    else [ ("sslmode guard scanned only ${toString dbHostCount} DB_HOST vars (expected >= 6)"
            + " — the render or the scan broke, and the check is passing vacuously") ];

  sslProblems = builtins.concatMap
    (w: builtins.concatMap
      (c:
        let
          env = c.env or [ ];
          names = map (e: e.name) env;
          hosts = builtins.filter (n: builtins.match ".*DB_HOST" n != null) names;
          missing = builtins.filter
            (h: !(builtins.elem "${prefixOf h}SSLMODE" names)) hosts;
        in map (h: "${w.metadata.name or "?"}: emits ${h} but no ${prefixOf h}SSLMODE "
                 + "(cleartext to a TLS-only Postgres, silently)") missing)
      (containersOf w))
    allWorkloads;

  # Contrib settings tabs, resolved by the same function the UI manifest uses, over
  # the platform eval's contribs with fixture overrides. Echo declares a tab and is
  # disabled; each bad declaration must throw, since a tab the UI cannot route is
  # otherwise a silently broken page.
  resolveSettingsTabs = import ../contrib/settings-tabs.nix { lib = nixpkgsLib; };
  tabsWith = extra:
    let
      e = evalPlatform {
        module = { ... }: {
          imports = [ ./kubenix-config.nix ];
          config = extra;
        };
      };
    in resolveSettingsTabs (nixpkgsLib.filterAttrs (_: c: c.enable) e.config.contribs);
  tabsThrow = extra: !(builtins.tryEval (builtins.deepSeq (tabsWith extra) true)).success;
  echoOn = tabs: {
    contribs.echo.enable = nixpkgsLib.mkForce true;
    contribs.echo.ui.settingsTabs = nixpkgsLib.mkForce tabs;
  };
  echoTab = { label = "Echo"; section = "integrations"; entry = "ui/SettingsTab.tsx"; };
  settingsTabProblems =
    (if (tabsWith { }) ? echo
     then [ "the echo settings tab is in the manifest while echo is disabled — tabs are not gated on the contrib's `enable`" ] else [ ])
    ++ (if ((tabsWith { contribs.echo.enable = nixpkgsLib.mkForce true; }).echo.entry or null) == "echo/ui/SettingsTab.tsx" then [ ]
        else [ "enabling echo did not put its settings tab in the manifest as id `echo` with entry echo/ui/SettingsTab.tsx" ])
    ++ (if tabsThrow (echoOn [ (echoTab // { id = "other"; }) ]) then [ ]
        else [ "a settings tab id outside `<contrib>[-…]` rendered — tab URLs are no longer scoped by contrib" ])
    ++ (if tabsThrow (echoOn [ echoTab echoTab ]) then [ ]
        else [ "two settings tabs with the same id rendered — one silently replaces the other in the manifest" ])
    ++ (if tabsThrow (echoOn [ (echoTab // { entry = "ui/Missing.tsx"; }) ]) then [ ]
        else [ "a settings tab whose entry does not exist rendered — the UI would show an error card instead of failing the eval" ])
    ++ (if tabsThrow (echoOn [ (echoTab // { id = "echo_Bad"; }) ]) then [ ]
        else [ "a settings tab id that is not a URL slug rendered" ])
    ++ (if tabsThrow (echoOn [ (echoTab // { section = "admin"; }) ]) then [ ]
        else [ "a contrib settings tab rendered in the admin-only section" ])
    ++ (if tabsThrow (echoOn [ (echoTab // { parent = "skills"; }) ]) then [ ]
        else [ "a settings tab with both a section and a parent rendered — the UI would drop it" ])
    ++ (if tabsThrow (echoOn [ (removeAttrs echoTab [ "section" ]) ]) then [ ]
        else [ "a settings tab with neither a section nor a parent rendered — it would appear nowhere" ])
    ++ (if ((tabsWith (echoOn [ ((removeAttrs echoTab [ "section" ]) // { parent = "skills"; }) ])).echo.parent or null) == "skills" then [ ]
        else [ "a settings tab with parent = \"skills\" did not reach the manifest with that parent" ]);

  # The /contrib-api relay: a tab's `api = true` reaches the agent-host as a row in
  # CONTRIB_USER_API_JSON, only while its contrib is enabled, and the broker trusts the
  # relayed user header from the agent-host alone.
  hostEnvOf = extra:
    let
      e = evalPlatform {
        module = { ... }: {
          imports = [ ./kubenix-config.nix ];
          config = extra;
        };
      };
      ctrs = builtins.attrValues (e.config.kubernetes.resources.deployments.agent-host.spec.template.spec.containers or { });
    in builtins.concatMap (c: c.env or [ ]) ctrs;
  userApiOf = env:
    let m = builtins.filter (e: e.name == "CONTRIB_USER_API_JSON") env;
    in if m == [ ] then { } else builtins.fromJSON (builtins.head m).value;
  relayAccounts =
    let m = builtins.filter (e: e.name == "USER_RELAY_SERVICE_ACCOUNTS") brokerEnv;
    in if m == [ ] then "" else (builtins.head m).value or "";
  contribApiProblems =
    (if userApiOf hostEnv ? echo
     then [ "host.env.CONTRIB_USER_API_JSON has an echo row while echo is disabled — the relay is not gated on the contrib's `enable`" ] else [ ])
    ++ (if ((userApiOf (hostEnvOf { contribs.echo.enable = nixpkgsLib.mkForce true; })).echo.brokerPrefix or null) == "/echo" then [ ]
        else [ "enabling echo (whose tab sets api = true) did not put { echo = { brokerPrefix = \"/echo\"; }; } in host.env.CONTRIB_USER_API_JSON" ])
    ++ (if builtins.match ".*:agent-host" relayAccounts != null then [ ]
        else [ "broker.env.USER_RELAY_SERVICE_ACCOUNTS does not name the agent-host ('${relayAccounts}') — every /contrib-api call would 403" ])
    ++ (if tabsThrow (nixpkgsLib.recursiveUpdate (echoOn [ (echoTab // { api = true; }) ]) { contribs.echo.services.broker.enable = nixpkgsLib.mkForce false; }) then [ ]
        else [ "a settings tab with api = true rendered for a contrib without a broker half — its relay would 404 at the broker" ]);

  # System tasks: scooter.systemTasks renders into the scheduler's ConfigMap, contribs map
  # in as "<contrib>-<id>" only while enabled, and bad config fails the render.
  sysEval = extra: evalPlatform {
    module = { ... }: { imports = [ ./kubenix-config.nix ]; config = extra; };
  };
  sysJsonOf = e: e.config.kubernetes.resources.configMaps.scheduler-system-tasks.data."system-tasks.json";
  sysById = e: builtins.listToAttrs (map (t: { name = t.id; value = t; }) (builtins.fromJSON (sysJsonOf e)));
  sysThrows = extra: !(builtins.tryEval (builtins.deepSeq (sysJsonOf (sysEval extra)) true)).success;
  sysBase = sysById platform;
  sysEcho = sysById (sysEval { contribs.echo.enable = nixpkgsLib.mkForce true; });
  sysPersEval = extra: sysEval ({ contribs.personalization.enable = nixpkgsLib.mkForce true; } // extra);
  sysPers = (sysById (sysPersEval { })).personalization-refresh-profile or { };
  handoffEval = sysEval { contribs.handoff.enable = nixpkgsLib.mkForce true; };
  sysHandoff = (sysById handoffEval).handoff-index or { };
  handoffRouterEnv =
    let ctrs = builtins.attrValues (handoffEval.config.kubernetes.resources.deployments.conversation-router.spec.template.spec.containers or { });
    in builtins.concatMap (c: c.env or [ ]) ctrs;
  handoffBrokerEnv =
    let ctrs = builtins.attrValues (handoffEval.config.kubernetes.resources.deployments.agent-broker.spec.template.spec.containers or { });
    in builtins.concatMap (c: c.env or [ ]) ctrs;
  # acpAgents: an extra ACP agent renders into ACP_AGENTS_JSON, its Secret files mounted.
  acpEval = sysEval {
    scooter.agent.acpAgents.echo = {
      command = "echo-acp";
      args = [ "acp" ];
      home = {
        env = "ECHO_HOME";
        files."config.yaml".text = "x: 1";
        files.".env".secret = { secret = "echo-env"; key = "env"; };
      };
    };
  };
  agentHostPodOf = e: e.config.kubernetes.resources.deployments.agent-host.spec.template.spec;
  agentHostEnvOf = e: builtins.concatMap (c: c.env or [ ]) (builtins.attrValues ((agentHostPodOf e).containers or { }));
  acpAgentsOf = e:
    let v = builtins.filter (x: x.name == "ACP_AGENTS_JSON") (agentHostEnvOf e);
    in if v == [ ] then null else builtins.fromJSON (builtins.head v).value;
  acpVolumesOf = e: let v = (agentHostPodOf e).volumes or [ ]; in if builtins.isList v then v else builtins.attrValues v;
  echoAgent = (acpAgentsOf acpEval).echo or { };
  # hermes: `hermes acp` and its Secret-backed home files render.
  hermesEval = sysEval {
    contribs.hermes.enable = nixpkgsLib.mkForce true;
    contribs.hermes.environmentFile = { secret = "hermes-env"; key = "env"; };
    scooter.agent.availableModels.hermes."openrouter:anthropic/claude-sonnet-4.5" = { };
  };
  hermesAgent = (acpAgentsOf hermesEval).hermes or { };
  hermesConfig = builtins.fromJSON (hermesAgent.home.files."config.yaml".content or "{}");
  hermesSharedConfig = builtins.fromJSON (hermesAgent.home.sharedFiles."config.yaml".content or "{}");
  # k8s: cluster env, kubeconfig secretKeyRefs and broker role bindings render.
  k8sEval = sysEval {
    contribs.k8s.enable = nixpkgsLib.mkForce true;
    contribs.k8s.clusters = {
      home = {
        auth.inCluster.clusterRoles = [ "view" "edit" ];
        impersonate = { user = "scooter-k8s"; clusterRoles = [ "view" ]; namespaceRoles.scooter = [ "edit" ]; };
      };
      prod-eu = { auth.kubeconfig.secret.name = "k8s-prod"; protectedNamespaces = [ "vault-*" ]; };
      eks-prod = {
        auth.eks = { clusterName = "prod"; region = "us-east-1"; roleArn = "arn:aws:iam::123456789012:role/scooter-k8s"; };
      };
    };
    contribs.k8s.permissions = {
      profile = [ "standard" "tools-only" ];
      rules."prod-eu.write" = { effect = "ask"; ttl = "30m"; approvers = [ "admin@example.com" ]; };
    };
  };
  k8sDoc = builtins.fromJSON (k8sEval.config.kubernetes.resources.configMaps.scooter-permissions-k8s.data."k8s.json" or "null");
  # Only `c`'s clusters and rules, not the example's.
  k8sWith = c: sysEval { contribs.k8s = {
    enable = nixpkgsLib.mkForce true;
    clusters = nixpkgsLib.mkForce c.clusters;
    permissions = removeAttrs (c.permissions or { }) [ "rules" ] // { rules = nixpkgsLib.mkForce (c.permissions.rules or { }); };
  }; };
  k8sThrows = c: !(builtins.tryEval (builtins.deepSeq (k8sWith c).config.kubernetes.resources true)).success;
  k8sBrokerEnv =
    let ctrs = builtins.attrValues (k8sEval.config.kubernetes.resources.deployments.agent-broker.spec.template.spec.containers or { });
    in builtins.concatMap (c: c.env or [ ]) ctrs;
  k8sEnv = name: builtins.filter (e: e.name == name) k8sBrokerEnv;
  k8sClusters = builtins.fromJSON ((builtins.head (k8sEnv "K8S_CLUSTERS_JSON" ++ [ { value = "{}"; } ])).value);
  k8sHostEnv = builtins.concatMap (c: c.env or [ ])
    (builtins.attrValues (k8sEval.config.kubernetes.resources.deployments.agent-host.spec.template.spec.containers or { }));
  sensitiveOf = env: let m = builtins.filter (e: e.name == "SENSITIVE_TOOLS_JSON") env;
    in if m == [ ] then null else builtins.fromJSON (builtins.head m).value;
  # contribs.billing (type = "tokenproxy") reaches the broker as config and a token file.
  tokenproxyCfg = builtins.fromJSON (builtins.head (map (e: e.value)
    (builtins.filter (e: e.name == "TOKENPROXY_PROVIDERS") brokerEnv) ++ [ "{}" ]));
  tokenproxyVol = builtins.filter (v: v.name == "tokenproxy-billing")
    (res.deployments.agent-broker.spec.template.spec.volumes or [ ]);
  tokenproxyProblems =
    (if (tokenproxyCfg.billing or null) == {
          url = "https://billing.internal.example.com"; apiPrefixes = [ "/v1/" ]; methods = null;
          credential = { kind = "header"; headerName = "X-Api-Key"; };
        } then [ ]
     else [ "broker.env.TOKENPROXY_PROVIDERS lacks contribs.billing: ${builtins.toJSON tokenproxyCfg}" ])
    ++ (if (tokenproxyCfg.inventory or null) == {
          url = "http://inventory.tools.svc.cluster.local:8080"; apiPrefixes = [ "/" ];
          methods = [ "GET" "HEAD" "OPTIONS" ]; credential = { kind = "none"; headerName = null; };
        } then [ ]
        else [ "broker.env.TOKENPROXY_PROVIDERS lacks contribs.inventory: ${builtins.toJSON tokenproxyCfg}" ])
    ++ (if builtins.any (v: v.name == "tokenproxy-inventory") (res.deployments.agent-broker.spec.template.spec.volumes or [ ]) then
          [ "kind = \"none\" mounted a token volume for contribs.inventory" ] else [ ])
    ++ (if map (v: v.secret) tokenproxyVol == [ {
          secretName = "billing-token"; optional = true; items = [ { key = "api-key"; path = "token"; } ];
        } ] then [ ]
        else [ "broker.volumes tokenproxy-billing is not billing-token's api-key as `token`: ${builtins.toJSON tokenproxyVol}" ])
    ++ (if builtins.any (m: m.name == "tokenproxy-billing" && m.mountPath == "/var/run/scooter/tokenproxy/billing")
          (brokerCtr.volumeMounts or [ ]) then [ ]
        else [ "broker.volumeMounts tokenproxy-billing not at /var/run/scooter/tokenproxy/billing" ])
    # The same contrib renders with `methods` alone, so the failure is the readOnly + methods throw.
    ++ (if (tokenproxyRenders { methods = [ "GET" "PROPFIND" ]; }) && !(tokenproxyRenders { readOnly = true; methods = [ "GET" ]; }) then [ ]
        else [ "tokenproxy did not render with methods alone, or rendered with both readOnly and methods" ])
    ++ (if tokenproxyRenders { url = ""; } && !(builtins.fromJSON (tokenproxyEnvOf { url = ""; }).TOKENPROXY_PROVIDERS ? repo) then [ ]
        else [ "tokenproxy with an empty url still reached TOKENPROXY_PROVIDERS" ])
    # Airflow's context path reaches its API prefix and permissions.
    ++ (if (tokenproxyCfg.airflow or null) == {
          url = "https://airflow.example.com/team"; apiPrefixes = [ "/team/api/v1/" ];
          methods = null;
          credential = { kind = "bearer"; headerName = null; };
        } then [ ]
        else [ "broker.env.TOKENPROXY_PROVIDERS lacks the airflow preset: ${builtins.toJSON (tokenproxyCfg.airflow or null)}" ])
    ++ (let d = builtins.fromJSON (res.configMaps.scooter-permissions-airflow.data."airflow.json" or "null"); in
        if d != null && d.capabilities.write.match == [ { method = "POST|PUT|PATCH|DELETE"; path = "/team/api/v1/**"; } ]
          && d.rules.write.effect or null == "ask" && d.rules.read == "allow" then [ ]
        else [ "contribs.airflow's writes do not ask under /team: ${builtins.toJSON d}" ])
    # credential.source reaches the broker only when set.
    ++ (if (tokenproxyCredOf { kind = "multi-header"; source = "my-sso"; secret.name = "repo-session"; })
          == { kind = "multi-header"; headerName = null; source = "my-sso"; }
          && (tokenproxyCredOf { secret.name = "repo-token"; }) == { kind = "bearer"; headerName = null; } then [ ]
        else [ "tokenproxy credential.source did not reach TOKENPROXY_PROVIDERS, or appeared unset" ])
    # An unlimited tokenproxy warns until unclassified is set.
    ++ (let openWith = repo: (sysEval { contribs.repo = nixpkgsLib.recursiveUpdate { enable = true; type = "tokenproxy";
              tokenproxy = { url = "https://repo.example.com"; credential.kind = "none"; }; } repo; })
              .config.scooter.permissions.openTokenproxies; in
        if platform.config.scooter.permissions.openTokenproxies == [ ]
          && openWith { } == [ "repo" ]
          && openWith { tokenproxy.readOnly = true; } == [ ]
          && openWith { tokenproxy.methods = [ "GET" ]; } == [ ]
          && openWith { permissions.unclassified = "allow"; } == [ ]
          && openWith { permissions.unclassified = "deny"; } == [ ]
        then [ ] else [ "scooter.permissions.openTokenproxies does not name exactly the tokenproxies that limit nothing" ]);
  tokenproxyEnvOf = tp: builtins.listToAttrs (map (e: { inherit (e) name value; })
    (sysEval { contribs.repo = { enable = true; type = "tokenproxy";
      tokenproxy = { url = "https://repo.example.com"; credential.kind = "none"; } // tp; }; })
      .config.kubernetes.resources.deployments.agent-broker.spec.template.spec.containers.agent-broker.env);
  tokenproxyCredOf = cred:
    let
      env = (sysEval { contribs.repo = { enable = true; type = "tokenproxy";
        tokenproxy = { url = "https://repo.example.com"; credential = cred; }; }; })
        .config.kubernetes.resources.deployments.agent-broker.spec.template.spec.containers.agent-broker.env;
      providers = builtins.head (builtins.filter (e: e.name == "TOKENPROXY_PROVIDERS") env);
    in (builtins.fromJSON providers.value).repo.credential;
  tokenproxyRenders = policy: (builtins.tryEval (builtins.deepSeq (sysEval { contribs.repo = { enable = true; type = "tokenproxy";
      tokenproxy = { url = "https://repo.example.com"; credential.kind = "none"; } // policy; }; })
      .config.kubernetes.resources.deployments.agent-broker.spec true)).success;


  # contribs.billing.permissions: folded into its own ConfigMap, mounted for the broker.
  permDoc = builtins.fromJSON (res.configMaps.scooter-permissions-billing.data."billing.json" or "null");
  permWith = perms: sysEval { contribs.repo = { enable = true; type = "tokenproxy";
      tokenproxy = { url = "https://repo.example.com"; credential.kind = "none"; }; permissions = perms; }; };
  permDocOf = e: builtins.fromJSON e.config.kubernetes.resources.configMaps.scooter-permissions-repo.data."repo.json";
  permThrows = e: !(builtins.tryEval (builtins.deepSeq (permDocOf e) true)).success;
  permCaps = { "read.a" = { match = [ { method = "GET"; path = "/a"; } ]; }; "read.b" = { }; "write" = { }; };
  # An `ask` for memberless role:empty; `admins` could fill it.
  permEmptyRole = admins: sysEval {
    scooter.roles = { admin.members = nixpkgsLib.mkForce admins; empty = { }; };
    contribs.repo = { enable = true; type = "tokenproxy"; tokenproxy = { url = "https://repo.example.com"; credential.kind = "none"; };
      permissions = { capabilities = permCaps; rules."write" = { effect = "ask"; approvers = [ "role:empty" ]; }; }; };
  };
  # Slack, GitHub and GitLab ship layers but enable none, so by default nothing changes.
  slackDoc = e: builtins.fromJSON e.config.kubernetes.resources.configMaps.scooter-permissions-slack.data."slack.json";
  shippedPermProblems =
    # Snowflake is read-only by default; its tests load this same document.
    (let d = builtins.fromJSON (res.configMaps.scooter-permissions-snowflake.data."snowflake.json" or "null"); in
      if d == builtins.fromJSON (builtins.readFile ../contrib/snowflake/tests/permissions.json) then [ ]
      else [ "snowflake's read-only permissions differ from contrib/snowflake/tests/permissions.json: ${builtins.toJSON d}" ])
    ++
    (if res.configMaps ? scooter-permissions-slack then [ "slack enforces permissions with no layer chosen" ] else [ ])
    ++ (let d = slackDoc (sysEval { contribs.slack.permissions = {
          profile = [ "standard" "tools-only" ];
          profiles.standard.rules."read.users" = "allow";
        }; }); in
      if d.rules == {
          "files.read" = "allow"; "post" = { effect = "allow"; via = [ "mcp" ]; }; "post.as-other" = "deny";
          "read.channels" = "deny"; "read.dms" = "deny"; "read.users" = "allow";
        } && d.unclassified == "deny"
      then [ ] else [ "slack standard + tools-only, with read.users allowed: ${builtins.toJSON d}" ])
    ++ (if res.configMaps ? scooter-permissions-github then [ "github enforces permissions with no layer chosen" ] else [ ])
    ++ (let r = (sysEval { contribs.github.permissions.profile = [ "standard" "read-only" ]; }).config.kubernetes.resources;
            d = builtins.fromJSON r.configMaps.scooter-permissions-github.data."github.json"; in
      # The example's profiles `work` (GHES) and `oss` get their own copy, on their own host.
      if builtins.all (c: d.rules.${c} == { effect = "deny"; priority = 100; })
          (nixpkgsLib.concatMap (p: map (c: p + c) [ "code.push" "code.push.default" "issues.write" "pulls.write" "pulls.merge" "checks.write" "orgs.admin" ]) [ "default." "work." "oss." ])
        && builtins.all (c: d.rules.${c} == "allow") [ "default.repo.read" "default.pulls.read" "default.checks.read" "default.actions.read" "default.search" "work.repo.read" "oss.pulls.read" ]
        && d.unclassified == "deny"
        && builtins.elem { git = { ref = "refs/heads/{main,master}"; service = "receive-pack"; }; kind = "git"; host = "{github.com,api.github.com,uploads.github.com}"; }
          d.capabilities."default.code.push.default".match
        && builtins.all (m: m.host == "ghe.example.com") d.capabilities."work.pulls.write".match
        && d.capabilities."default.pulls.write".tools or [ ] != [ ] && !(d.capabilities."work.pulls.write" ? tools)
      then [ ] else [ "github standard + read-only, per connection: ${builtins.toJSON d}" ])
    ++ (if res.configMaps ? scooter-permissions-gitlab then [ "gitlab enforces permissions with no layer chosen" ] else [ ])
    ++ (let r = (sysEval { contribs.gitlab.permissions.profile = [ "standard" "read-only" ]; }).config.kubernetes.resources;
            d = builtins.fromJSON r.configMaps.scooter-permissions-gitlab.data."gitlab.json"; in
      if builtins.all (c: d.rules.${c} == { effect = "deny"; priority = 100; }) [ "code.push" "code.push.default" "mrs.write" "mrs.merge" "pipelines.run" "groups.admin" ]
        && builtins.all (c: d.rules.${c} == "allow") [ "repo.read" "mrs.read" "pipelines.read" "users.read" ]
        && d.unclassified == "deny"
      then [ ] else [ "gitlab standard + read-only: ${builtins.toJSON d}" ]);
  permProblems =
    (if permDoc == {
          capabilities = {
            "invoices.draft".match = [ { method = "POST"; params.status = "draft"; path = "/v1/invoices"; } ];
            "invoices.read".match = [ { method = "GET"; path = "/v1/invoices/**"; } ];
            "refunds.create".match = [ { method = "POST"; path = "/v1/refunds/**"; } ];
          };
          rules = { "invoices.draft" = "allow"; "invoices.read" = "allow"; "refunds.create" = "deny"; };
          unclassified = "deny";
        } then [ ] else [ "scooter-permissions-billing is not the folded billing permissions: ${builtins.toJSON permDoc}" ])
    ++ (if builtins.any (v: v.name == "scooter-permissions" && v.projected.sources == [
              { configMap.name = "scooter-permissions-airflow"; } { configMap.name = "scooter-permissions-billing"; }
              { configMap.name = "scooter-permissions-k8s"; } { configMap.name = "scooter-permissions-snowflake"; }
              { configMap.name = "scooter-permissions-tour"; } ])
          (res.deployments.agent-broker.spec.template.spec.volumes or [ ])
          && builtins.any (m: m.name == "scooter-permissions" && m.mountPath == "/etc/scooter/permissions") (brokerCtr.volumeMounts or [ ])
        then [ ] else [ "broker does not mount scooter-permissions-airflow, -billing, -k8s, -snowflake and -tour at /etc/scooter/permissions" ])
    # tour_start asks an admin by default.
    ++ (let d = builtins.fromJSON (res.configMaps.scooter-permissions-tour.data."tour.json" or "null"); in
        if (d.capabilities.start.tools or null) == [ "tour_start" ]
          && (d.rules.start or null) == { effect = "ask"; approvers = [ "role:admin" ]; } then [ ]
        else [ "tour_start is not an ask approved by role:admin by default: ${builtins.toJSON d}" ])
    # Exact beats glob within a layer; a later layer beats both; `via` survives.
    ++ (let d = permDocOf (permWith { capabilities = permCaps; profile = [
            { rules = { "read.*" = "deny"; "read.a" = "allow"; "*" = "allow"; }; }
            { rules."write" = { effect = "allow"; via = [ "mcp" ]; }; }
          ]; }); in
        if d.rules == { "read.a" = "allow"; "read.b" = "deny"; "write" = { effect = "allow"; via = [ "mcp" ]; }; }
          && d.unclassified == "deny"
        then [ ] else [ "permissions fold: ${builtins.toJSON d}" ])
    ++ map (c: "permissions accepted ${c.what}") (builtins.filter (c: !(permThrows c.eval)) [
      { what = "a rule for an unknown capability"; eval = permWith { capabilities = permCaps; rules."nope" = "deny"; }; }
      { what = "a glob matching nothing"; eval = permWith { capabilities = permCaps; rules."raed.*" = "deny"; }; }
      { what = "an unknown profile"; eval = permWith { capabilities = permCaps; profile = "missing"; }; }
      { what = "an empty layer"; eval = permWith { capabilities = permCaps; profile = [ { } ]; }; }
      { what = "a ttl on allow"; eval = permWith { capabilities = permCaps; rules."write" = { effect = "allow"; ttl = "1h"; }; }; }
      { what = "an approver naming an undeclared role"; eval = permWith { capabilities = permCaps; rules."write" = { effect = "ask"; approvers = [ "role:nobody" ]; }; }; }
      { what = "an ask nobody may approve: selfApprove = false and no approvers"; eval = permWith { capabilities = permCaps; rules."write" = { effect = "ask"; selfApprove = false; }; }; }
      { what = "an ask whose only approver is a role nobody can join"; eval = permEmptyRole [ ]; }
      # The AWS-only fields, on a contrib checked per request.
      { what = "an iam matcher"; eval = permWith { capabilities = permCaps // { x.match = [ { iam.actions = [ "s3:Get*" ]; } ]; }; profile = [ { unclassified = "deny"; } ]; }; }
      { what = "unclassified = ask"; eval = permWith { capabilities = permCaps; unclassified = "ask"; }; }
      { what = "matchers capturing different {key}s"; eval = permWith { rules.w = "allow"; capabilities.w.match = [ { path = "/n/{ns}/*"; } { path = "/c/{cluster}"; } ]; }; }
    ])
    # Admins can fill an empty role, so it may approve.
    ++ (if permThrows (permEmptyRole [ "admin@example.com" ]) then [ "permissions refused an ask for an empty role an admin could fill" ] else [ ])
    # AWS enforces its own permissions, so the broker loads none.
    ++ (if !(platform.config.kubernetes.resources.configMaps ? scooter-permissions-aws) then [ ]
        else [ "permissions: aws has a broker permissions ConfigMap; its grants are checked by the contrib" ])
    # `ask` reaches the broker with its approvers resolved, and brings the approval route and FGA type.
    ++ (let e = permWith { capabilities = permCaps; approvers = [ "role:admin" ]; rules."write" = { effect = "ask"; ttl = "15m"; }; };
            d = permDocOf e;
            fga = builtins.fromJSON (builtins.head (map (v: v.value) (builtins.filter (v: v.name == "FGA_TYPES")
              (builtins.head e.config.kubernetes.resources.deployments.agent-broker.spec.template.spec.containers).env) ++ [ "{}" ]));
        in
        if d.rules.write == { effect = "ask"; ttl = 900; approvers = [ "role:admin" ]; }
          && e.config.scooter.approvals ? permissions
          && e.config.scooter.approvals.permissions.grantsPrefix == "/permissions/grants"
          && (!e.config.scooter.broker.fga.enable || fga ? permission)
        then [ ] else [ "permissions ask: ${builtins.toJSON d} ${builtins.toJSON e.config.scooter.approvals}" ])
    # The example's k8s clusters, Snowflake's role switch, Airflow and tour_start ask; without them nothing does.
    ++ (if (sysEval { contribs.k8s = { clusters = nixpkgsLib.mkForce { }; permissions.rules = nixpkgsLib.mkForce { }; };
                      contribs.snowflake.enable = nixpkgsLib.mkForce false; contribs.airflow.enable = nixpkgsLib.mkForce false;
                      contribs.tour.permissions.rules.start = nixpkgsLib.mkForce "deny"; })
          .config.scooter.approvals ? permissions then [ "the approval route for ask appears with no ask rule" ] else [ ])
    ++ (if builtins.filter (e: e.name == "PERMISSIONS") brokerEnv == [ { name = "PERMISSIONS"; value = builtins.toJSON [ "airflow" "billing" "k8s" "snowflake" "tour" ]; } ] then [ ]
        else [ "broker.env.PERMISSIONS does not list airflow, billing, k8s, snowflake and tour" ])
    # The broker refuses a mounted file whose hash is not this.
    ++ (let digests = builtins.fromJSON (builtins.head (map (e: e.value) (builtins.filter (e: e.name == "PERMISSIONS_SHA256") brokerEnv) ++ [ "{}" ]));
            want = nixpkgsLib.mapAttrs (n: _: builtins.hashString "sha256" res.configMaps."scooter-permissions-${n}".data."${n}.json") digests; in
        if digests != { } && digests == want then [ ]
        else [ "broker.env.PERMISSIONS_SHA256 is not the sha256 of each permissions ConfigMap: ${builtins.toJSON digests}" ])
    # Scope keys and exceptParams reach the broker.
    ++ (let d = permDocOf (permWith { rules.w = "ask"; capabilities.w = { scope = [ "labels" ];
            match = [ { path = "/n/{ns}/**"; exceptParams.dryRun = "All"; } { path = "/m/{ns}"; } ]; }; }); in
        if d.capabilities.w == { scope = [ "labels" ]; match = [ { path = "/n/{ns}/**"; exceptParams.dryRun = "All"; } { path = "/m/{ns}"; } ]; }
        then [ ] else [ "permissions scope: ${builtins.toJSON d}" ])
    # Tool-only catalogs are fine; unclassified covers the rest.
    ++ (let d = permDocOf (permWith { capabilities.post = { tools = [ "repo_post" ]; }; rules.post = "allow"; }); in
        if d.capabilities.post == { match = [ ]; tools = [ "repo_post" ]; } then [ ] else [ "permissions tools: ${builtins.toJSON d}" ])
    ++ (let r = (sysEval { contribs.brave.permissions.unclassified = "deny"; }).config.kubernetes.resources;
            d = builtins.fromJSON r.configMaps.scooter-permissions-brave.data."brave.json"; in
        if d == { capabilities = { }; rules = { }; unclassified = "deny"; } then [ ]
        else [ "a python contrib's permissions: ${builtins.toJSON d}" ])
    ++ shippedPermProblems;
  # github.profiles: each profile's settings and token reach the broker, gh in the
  # workspace gets a placeholder for both kinds of host, and profiles that clash fail the render.
  githubProfilesRenders = profiles: (builtins.tryEval (builtins.deepSeq
    (contribEnvValue (deployEnv (evalPlatform {
      module = { lib, ... }: { imports = [ ./kubenix-config.nix ]; contribs.github.profiles = lib.mkForce profiles; };
    }).config.kubernetes.resources "agent-broker") "GITHUB_PROFILES") true)).success;
  githubPermsRender = perms:
    let r = (evalPlatform {
      module = { ... }: { imports = [ ./kubenix-config.nix ]; contribs.github.permissions = perms // { profile = [ "standard" ]; }; };
    }).config.kubernetes.resources; in
    (builtins.tryEval (builtins.deepSeq
      [ (contribEnvValue (deployEnv r "agent-broker") "GITHUB_PROFILES") r.configMaps.scooter-permissions-github.data ] true)).success;

  # userAuth on a profile alone still brings its client secret and the OAuth callback base.
  githubUserAuthOnProfileOnly =
    let
      e = evalPlatform {
        module = { lib, ... }: {
          imports = [ ./kubenix-config.nix ];
          contribs.github.userAuth.enable = lib.mkForce false;
          contribs.github.profiles = lib.mkForce {
            a = { host = "ghe.example.com"; tokenSecret.name = "p"; userAuth = { enable = true; clientId = "cid"; clientSecretSecret.name = "cs"; }; };
          };
        };
      };
      env = deployEnv e.config.kubernetes.resources "agent-broker";
      secret = map (x: x.valueFrom.secretKeyRef or null) (builtins.filter (x: x.name == "GITHUB_PROFILE_A_APP_CLIENT_SECRET") env);
    in
    contribEnvValue env "GITHUB_OAUTH_REDIRECT_URL" != null
    && secret == [ { name = "cs"; key = "client-secret"; } ]
    && (builtins.fromJSON (contribEnvValue env "GITHUB_PROFILES")).a.user_auth;
  githubProfilesProblems =
    let
      secretOf = n: map (e: e.valueFrom.secretKeyRef or null) (builtins.filter (e: e.name == n) brokerEnv);
      sandboxEnv = n: if contribCtr == null then null else contribEnvValue (contribCtr.env or [ ]) n;
      pat = { name = "ghes-pat"; key = "token"; };
      ghes = { host = "ghe.example.com"; tokenSecret = pat; };
      dotcom = extra: { host = "github.com"; tokenSecret = pat; } // extra;
    in
    (if builtins.fromJSON (contribEnvValue brokerEnv "GITHUB_PROFILES") == {
          work = { host = "ghe.example.com"; owners = [ ]; app_id = ""; installation_id = ""; user_auth = true; client_id = ""; };
          oss = { host = "github.com"; owners = [ "my-oss-org" ]; app_id = ""; installation_id = ""; user_auth = false; client_id = ""; };
        } then [ ]
     else [ "broker.env.GITHUB_PROFILES is not the example's work and oss: ${contribEnvValue brokerEnv "GITHUB_PROFILES"}" ])
    ++ (if secretOf "GITHUB_PROFILE_WORK_TOKEN" == [ pat ] && secretOf "GITHUB_PROFILE_OSS_TOKEN" == [ { name = "oss-pat"; key = "token"; } ] then [ ]
        else [ "broker.env.GITHUB_PROFILE_{WORK,OSS}_TOKEN are not the profiles' tokens" ])
    ++ (if sandboxEnv "GH_TOKEN" == "scooter-forge-proxy" && sandboxEnv "GH_ENTERPRISE_TOKEN" == "scooter-forge-proxy"
          && sandboxEnv "GH_HOST" == null && sandboxEnv "SCOOTER_GH_HOSTS" == "github.com ghe.example.com" then [ ]
        else [ "workspace.pod.extraEnv: gh lacks a placeholder for github.com or the GHES host, or SCOOTER_GH_HOSTS is wrong" ])
    ++ (if githubUserAuthOnProfileOnly then [ ]
        else [ "github.profiles: userAuth on a profile alone lost its client secret, its user_auth flag or the OAuth callback" ])
    ++ (if githubProfilesRenders { a = ghes; b = dotcom { owners = [ "x" ]; }; c = dotcom { owners = [ ]; }; } then [ ]
        else [ "github.profiles: a GHES profile and two github.com ones split by owner failed the render" ])
    ++ (if githubProfilesRenders { a = { host = "ghe.example.com"; appId = "1"; privateKeySecret.name = "k"; }; } then [ ]
        else [ "github.profiles: a profile on an App failed the render" ])
    ++ builtins.concatMap ({ why, profiles }: if !(githubProfilesRenders profiles) then [ ]
        else [ "github.profiles: ${why} should fail the render" ]) [
      { why = "an owner the root also lists"; profiles.a = dotcom { owners = [ "My-Org" ]; }; }
      { why = "two profiles serving every account on one host"; profiles = { a = dotcom { }; b = dotcom { }; }; }
      { why = "an uppercase hostname"; profiles.a = ghes // { host = "GHE.example.com"; }; }
      { why = "an uppercase profile name"; profiles.Work = ghes; }
      { why = "a profile named default"; profiles.default = ghes; }
      { why = "a profile with neither App nor token"; profiles.a = { host = "ghe.example.com"; }; }
      { why = "a profile with both App and token"; profiles.a = ghes // { appId = "1"; privateKeySecret.name = "k"; }; }
      { why = "an App key without appId"; profiles.a = { host = "ghe.example.com"; privateKeySecret.name = "k"; }; }
    ]
    ++ (if githubPermsRender { rules."pulls.merge" = "deny"; } then [ "github.permissions: a bare `pulls.merge` rule should fail the render" ] else [ ])
    ++ (if githubPermsRender { rules."default.pulls.merge" = "deny"; catalog."deploy.run" = {
          description = "Dispatch the deploy workflow"; profiles = [ "work" ];
          match = [ { method = "POST"; repoPath = "/actions/workflows/*/dispatches"; } ]; }; rules."work.deploy.run" = "ask"; } then [ ]
        else [ "github.permissions: a per-connection rule and a catalog entry for one profile failed the render" ])
    # The Python tests load this rendering, so they test what ships.
    ++ (let got = import ../contrib/github/tests/profiles-catalog.nix { lib = nixpkgsLib; }; in
        if got == builtins.fromJSON (builtins.readFile ../contrib/github/tests/profiles-catalog.json) then [ ]
        else [ "contrib/github/tests/profiles-catalog.json is stale; regenerate it (see profiles-catalog.nix)" ]);

  # databricks: apps and path-only workspaces reach the broker; a host claimed by two
  # forge workspaces, or apps on a path-only one, fails the render.
  databricksWith = ws: (evalPlatform {
    module = { lib, ... }: { imports = [ ./kubenix-config.nix ]; contribs.databricks.workspaces = lib.mkForce ws; };
  }).config.kubernetes.resources;
  databricksRenders = ws: (builtins.tryEval (builtins.deepSeq
    (contribEnvValue (deployEnv (databricksWith ws) "agent-broker") "DATABRICKS_PATH_ONLY") true)).success;
  databricksProblems =
    (if contribEnvValue brokerEnv "DATABRICKS_PATH_ONLY" == builtins.toJSON [ "prod-sp" ] then [ ]
     else [ "broker.env.DATABRICKS_PATH_ONLY is not [\"prod-sp\"]" ])
    ++ (if contribEnvValue brokerEnv "DATABRICKS_PAT" == builtins.toJSON [ "prod-sp" ] then [ ]
        else [ "broker.env.DATABRICKS_PAT is not [\"prod-sp\"]" ])
    ++ (if (builtins.fromJSON (contribEnvValue brokerEnv "DATABRICKS_APPS")).dev or null == [ "*" ] then [ ]
        else [ "broker.env.DATABRICKS_APPS lacks dev's \"*\"" ])
    ++ (if !(databricksRenders {
          a.host = "https://shared.cloud.databricks.com";
          b.host = "shared.cloud.databricks.com/";
        }) then [ ] else [ "databricks: two forge workspaces on one host should fail the render" ])
    ++ (if !(databricksRenders {
          a = { host = "https://a.cloud.databricks.com"; apps = [ "https://x.databricksapps.com" ]; };
          b = { host = "https://b.cloud.databricks.com"; apps = [ "x.databricksapps.com" ]; };
        }) then [ ] else [ "databricks: one app on two forge workspaces should fail the render" ])
    ++ (if !(databricksRenders {
          a = { host = "https://a.cloud.databricks.com"; forge = false; apps = [ "*" ]; };
        }) then [ ] else [ "databricks: apps on a forge = false workspace should fail the render" ]);

  # contribs.aws.permissions: each account gets only its own capabilities.
  awsAccountsOf = r: builtins.fromJSON r.configMaps.agent-broker-aws-accounts.data."accounts.json";
  awsWith = m: (evalPlatform { module = { lib, ... }: { imports = [ ./kubenix-config.nix ]; contribs.aws = m lib; }; }).config.kubernetes.resources;
  awsThrows = m: !(builtins.tryEval (builtins.deepSeq (awsAccountsOf (awsWith m)) true)).success;
  awsPermProblems =
    (let a = awsAccountsOf res; sb = a.readonly-sandbox.permissions; prod = a.prod-api.permissions; in
      if builtins.attrNames sb.capabilities == map (c: "readonly-sandbox.${c}") [
          "guard.audit-tampering" "guard.iam-escalation" "guard.key-destruction" "guard.organization"
          "kms.decrypt" "read" "secrets.read" "write" ]
        && (builtins.head sb.capabilities."readonly-sandbox.read".match).iam.account == "readonly-sandbox"
        && sb.rules."readonly-sandbox.read" == { effect = "allow"; ttl = 28800; }
        && sb.rules."readonly-sandbox.write" == "deny"
        && prod.rules."prod-api.write" == { effect = "ask"; ttl = 1800; approvers = [ "role:approvers" ]; }
        && prod.rules."prod-api.read".effect == "ask"
        && prod.rules."prod-api.guard.iam-escalation".effect == "deny"
        && !(prod.capabilities ? "readonly-sandbox.read")
      then [ ] else [ "agent-broker-aws-accounts is not each account's own capabilities and rules: ${builtins.toJSON a}" ])
    # The Python tests load this rendering, so they test what ships.
    ++ (let got = import ../contrib/aws/tests/profiles.nix { lib = nixpkgsLib; }; in
        if got == builtins.fromJSON (builtins.readFile ../contrib/aws/tests/profiles.json) then [ ]
        else [ "contrib/aws/tests/profiles.json is stale; regenerate it from contrib/aws/tests/profiles.nix" ])
    ++ map (c: "contribs.aws accepted ${c.what}") (builtins.filter (c: !(awsThrows c.m)) [
      { what = "accounts.<a>.profile"; m = _: { accounts.prod-api.profile = [ "standard" ]; }; }
      { what = "a forAccounts layer"; m = _: { permissions.profile = [ { forAccounts = [ "prod-*" ]; rules.write = "deny"; } ]; }; }
      { what = "a rule naming an unknown account"; m = _: { permissions.rules."staging.write" = "deny"; }; }
      { what = "an alias with a dot"; m = _: { accounts."a.b" = { account_id = "1"; broker_role_arn = "arn:aws:iam::1:role/b"; enabled = true; }; }; }
    ]);

  k8sProblems =
    (if (builtins.head (k8sEnv "K8S_ENABLED" ++ [ { value = ""; } ])).value == "true" then [ ]
     else [ "contribs.k8s with clusters did not set K8S_ENABLED=true on the broker" ])
    ++ (if (k8sClusters.prod-eu.auth or { }) == { type = "kubeconfig"; env = "K8S_KUBECONFIG_PROD_EU"; context = ""; }
          && (k8sClusters.home.auth.type or "") == "inCluster" then [ ]
        else [ "K8S_CLUSTERS_JSON does not carry each cluster's auth" ])
    # A catalog per cluster, folded with its profiles and the deployment's own rules.
    ++ (let d = k8sDoc; in
        if d != null
          && builtins.all (id: d.capabilities ? ${id}) (builtins.concatMap
               (c: map (k: "${c}.${k}") [ "exec" "read" "secrets.helm" "secrets.helm.all" "secrets.read" "write" "write.cluster"
                 "deployments.restart" "scale" "configmaps.write" "pods.delete" ])
               [ "eks-prod" "home" "prod-eu" ])
          && d.capabilities."home.exec".scope == [ "labels" "container" "argv" ]
          && (builtins.head d.capabilities."home.write".match).exceptParams == { dryRun = "All"; }
          && d.rules."home.read" == "allow" && d.rules."home.secrets.helm" == "allow" && d.rules."home.secrets.helm.all" == "allow"
          && d.rules."home.exec" == { effect = "ask"; ttl = 3600; via = [ "mcp" ]; }
          && d.rules."home.write.cluster" == { effect = "ask"; ttl = 3600; via = [ "mcp" ]; }
          && d.rules."prod-eu.write" == { effect = "ask"; ttl = 1800; via = [ "mcp" ]; approvers = [ "admin@example.com" ]; }
          && d.rules."home.scale" == { effect = "ask"; ttl = 3600; priority = -1; }
          && d.unclassified == "deny"
        then [ ] else [ "scooter-permissions-k8s is not the per-cluster catalog folded with standard and tools-only: ${builtins.toJSON d}" ])
    # The Python tests load this rendering, so they test what ships.
    ++ (let got = builtins.fromJSON ((k8sWith { clusters.home.auth.inCluster = { }; })
              .config.kubernetes.resources.configMaps.scooter-permissions-k8s.data."k8s.json");
        in if got == builtins.fromJSON (builtins.readFile ../contrib/k8s/tests/catalog.json) then [ ]
        else [ "contrib/k8s/tests/catalog.json is stale; it should be ${builtins.toJSON got}" ])
    # A catalog entry renders, RBAC fields as paths, on the clusters it names.
    ++ (let d = builtins.fromJSON ((k8sWith {
              clusters = { home.auth.inCluster = { }; prod-eu.auth.inCluster = { }; };
              permissions.catalog."payments.write" = { description = "Change payments"; verbs = [ "patch" ];
                apiGroups = [ "apps" ]; resources = [ "deployments" ]; namespaces = [ "payments-*" ]; clusters = [ "prod-*" ]; };
              permissions.rules."prod-eu.payments.write" = { effect = "allow"; priority = 20; };
            }).config.kubernetes.resources.configMaps.scooter-permissions-k8s.data."k8s.json");
            m = builtins.head (d.capabilities."prod-eu.payments.write".match or [ { } ]);
        in if !(d.capabilities ? "home.payments.write")
          && m.host or "" == "prod-eu.k8s.scooter" && m.method or "" == "PATCH"
          && m.path or "" == "/apis/apps/*/namespaces/payments-*/deployments/*"
          && m.exceptParams or { } == { dryRun = "All"; }
        then [ ] else [ "contribs.k8s.permissions.catalog did not render per cluster: ${builtins.toJSON d.capabilities}" ])
    ++ map (c: "contribs.k8s accepted ${c.what}") (builtins.filter (c: !(k8sThrows c.cfg)) [
      { what = "a catalog entry with no verbs"; cfg = { clusters.a.auth.inCluster = { }; permissions.catalog.x.description = "x"; }; }
      { what = "a catalog entry naming objects it creates"; cfg = { clusters.a.auth.inCluster = { };
          permissions.catalog.x = { description = "x"; verbs = [ "create" ]; names = [ "web" ]; }; }; }
      { what = "a {key} capture among other globs"; cfg = { clusters.a.auth.inCluster = { };
          permissions.catalog.x = { description = "x"; verbs = [ "patch" ]; namespaces = [ "{namespace}" "kube-*" ]; }; }; }
      { what = "clusters.<c>.readOnly"; cfg = { clusters.a = { auth.inCluster = { }; readOnly = true; }; }; }
      { what = "clusters.<c>.approvers"; cfg = { clusters.a = { auth.inCluster = { }; approvers = [ "x@y" ]; }; }; }
      { what = "clusters.<c>.grants"; cfg = { clusters.a = { auth.inCluster = { }; grants.maxMinutes = 30; }; }; }
      { what = "a rule naming an unknown cluster"; cfg = { clusters.a.auth.inCluster = { }; permissions.rules."b.write" = "deny"; }; }
      { what = "clusters with no permissions layer"; cfg = { clusters.a.auth.inCluster = { }; permissions.profile = [ ]; }; }
    ])
    ++ (if (k8sClusters.eks-prod.auth or { }) == { type = "eks"; cluster_name = "prod"; region = "us-east-1";
          role_arn = "arn:aws:iam::123456789012:role/scooter-k8s"; endpoint = ""; certificate_authority = ""; } then [ ]
        else [ "K8S_CLUSTERS_JSON does not carry an eks cluster's auth" ])
    ++ (if (k8sClusters.home.impersonate or null) == "scooter-k8s" && (k8sClusters.prod-eu.impersonate or "x") == null then [ ]
        else [ "K8S_CLUSTERS_JSON does not carry each cluster's impersonate user" ])
    # null lets the broker default an inCluster cluster to its own namespace and kube-system.
    ++ (if (k8sClusters.home ? protected_namespaces) && k8sClusters.home.protected_namespaces == null
          && (k8sClusters.prod-eu.protected_namespaces or null) == [ "vault-*" ] then [ ]
        else [ "K8S_CLUSTERS_JSON does not carry each cluster's protectedNamespaces" ])
    # The k8s tools' disclosing results reach history as references only while it is enabled.
    ++ (if sensitiveOf k8sHostEnv == [ "k8s_exec" "k8s_secret_reveal" ] then [ ]
        else [ "host.env.SENSITIVE_TOOLS_JSON does not list k8s_exec and k8s_secret_reveal while k8s is enabled" ])
    ++ (if sensitiveOf (hostEnvOf { contribs.k8s = { enable = nixpkgsLib.mkForce false; clusters = nixpkgsLib.mkForce { }; }; }) == null then [ ]
        else [ "host.env.SENSITIVE_TOOLS_JSON is set while k8s is disabled; sensitive tools are not gated on the contrib" ])
    ++ (let r = k8sEval.config.kubernetes.resources; in
        if (builtins.head (r.clusterRoles.agent-broker-k8s-impersonate.rules or [ { } ])).resourceNames or [ ] == [ "scooter-k8s" ]
          && (r.clusterRoleBindings.agent-broker-k8s-impersonate.subjects or [ ]) != [ ]
          && (r.clusterRoleBindings.agent-broker-k8s-helm-releases.subjects or [ ]) != [ ]
          && (r.clusterRoles.agent-broker-k8s-helm-releases.rules or [ ]) == [ { apiGroups = [ "" ]; resources = [ "secrets" ]; verbs = [ "get" "list" ]; } ]
          && (r.clusterRoleBindings.k8s-user-scooter-k8s-view.subjects or [ ]) == [ { kind = "User"; apiGroup = "rbac.authorization.k8s.io"; name = "scooter-k8s"; } ]
          && (r.roleBindings.scooter-k8s-user-scooter-k8s-edit.metadata.namespace or "") == "scooter" then [ ]
        else [ "k8s impersonate did not render the broker's impersonate role and the user's bindings" ])
    ++ (if !(builtins.tryEval (builtins.deepSeq (sysEval { contribs.k8s = { enable = nixpkgsLib.mkForce true;
          clusters.far = { auth.kubeconfig.secret.name = "k"; impersonate = { user = "u"; clusterRoles = [ "edit" ]; }; }; }; })
          .config.kubernetes.resources.deployments.agent-broker.spec true)).success then [ ]
        else [ "k8s impersonate roles on a kubeconfig cluster rendered" ])
    ++ (if map (e: e.valueFrom.secretKeyRef or null) (k8sEnv "K8S_KUBECONFIG_PROD_EU") == [ { name = "k8s-prod"; key = "config"; } ] then [ ]
        else [ "the prod-eu kubeconfig is not a secretKeyRef on k8s-prod/config" ])
    ++ (if (k8sEval.config.kubernetes.resources.clusterRoleBindings ? agent-broker-k8s-edit)
          && (k8sEval.config.kubernetes.resources.clusterRoleBindings ? agent-broker-k8s-view) then [ ]
        else [ "an in-cluster k8s cluster's clusterRoles are not bound to agent-broker" ])
    ++ (if !((sysEval { contribs.k8s = { enable = nixpkgsLib.mkForce true; clusters = nixpkgsLib.mkForce { }; }; })
          .config.kubernetes.resources.clusterRoleBindings ? agent-broker-k8s-view)
          && !((sysEval { contribs.k8s = { enable = nixpkgsLib.mkForce true; clusters = nixpkgsLib.mkForce { home.auth.inCluster = { }; }; }; })
          .config.kubernetes.resources.clusterRoles ? agent-broker-k8s-impersonate) then [ ]
        else [ "k8s with no clusters bound roles, or without impersonate rendered its role" ])
    ++ (let
          kc = builtins.fromJSON (k8sEval.config.kubernetes.resources.configMaps.agent-k8s-kubeconfig.data.kubeconfig or "{}");
          pod = k8sEval.config.scooter.workspace.pod;
        in
        if builtins.elem { name = "prod-eu"; cluster = { server = "https://prod-eu.k8s.scooter"; certificate-authority = "/etc/ssl/certs/ca-certificates.crt"; }; } (kc.clusters or [ ])
          && (kc.users or [ ]) == [ { name = "scooter"; user.token = "scooter-forge-proxy"; } ]
          && !(kc ? current-context)
          && builtins.any (m: m.name == "k8s-kubeconfig" && m.mountPath == "/etc/scooter/k8s") pod.extraVolumeMounts
          && builtins.any (v: v.name == "k8s-kubeconfig") pod.extraVolumes then [ ]
        else [ "contribs.k8s did not publish the workspace kubeconfig (agent-k8s-kubeconfig) and mount it at /etc/scooter/k8s" ])
    ++ (if !(builtins.tryEval (builtins.deepSeq (sysEval { contribs.k8s = { enable = nixpkgsLib.mkForce true; clusters."Bad_Name".auth.inCluster = { }; }; })
          .config.kubernetes.resources.deployments.agent-broker.spec true)).success then [ ]
        else [ "a k8s cluster name that is not lowercase and dashes rendered" ]);
  sysEchoTuned = sysById (sysEval {
    contribs.echo.enable = nixpkgsLib.mkForce true;
    scooter.systemTasks.echo-greet.every = "4h";
  });
  sysFast = sysById (sysEval { scooter.agent.availableModels.goose."us.anthropic.claude-opus-4-8".fast = true; });
  schedImageOf = e: e.config.scooter.images.agent-scheduler.package.drvPath;
  publishedSchedImage = flake.packages.${system}.scheduler-image.drvPath;
  schedEnvVal = name: let m = builtins.filter (e: e.name == name) schedEnv; in if m == [ ] then "" else (builtins.head m).value or "";
  brokerEnvVal = name: let m = builtins.filter (e: e.name == name) brokerEnv; in if m == [ ] then "" else (builtins.head m).value or "";
  health = sysBase.broker-health or { };
  sysTaskProblems =
    (if health != { } then [ ] else [ "the example's systemTasks.broker-health is missing from the scheduler-system-tasks ConfigMap" ])
    ++ (if (health.interval_seconds or null) == 900 && (health.timeout_seconds or null) == 60 && (health.cron or 1) == null then [ ]
        else [ "broker-health should render interval_seconds 900, timeout_seconds 60 and no cron" ])
    ++ (if nixpkgsLib.hasPrefix builtins.storeDir (health.command or "") then [ ]
        else [ "broker-health's command is not a store path" ])
    ++ (if (health.model or null) == "us.anthropic.claude-sonnet-4-6" then [ ]
        else [ "with no model flagged `fast`, a task should run on the default model, got '${toString (health.model or null)}'" ])
    ++ (if ((sysFast.broker-health or { }).model or null) == "us.anthropic.claude-opus-4-8" then [ ]
        else [ "a model flagged `fast` is not what a task without `model` runs on" ])
    ++ (if !(builtins.hasContext (sysJsonOf platform)) then [ ]
        else [ "the scheduler-system-tasks ConfigMap carries string context, so rendering manifests would build every task" ])
    ++ (if !(sysBase ? echo-greet) then [ ]
        else [ "echo is disabled but its system task rendered" ])
    ++ (if (sysEcho.echo-greet.interval_seconds or null) == 86400 && nixpkgsLib.hasSuffix "/bin/echo-greet" (sysEcho.echo-greet.command or "") then [ ]
        else [ "enabling echo did not render its task as scooter.systemTasks.echo-greet (every 1d, bin/echo-greet)" ])
    ++ (if !(sysBase ? personalization-refresh-profile) then [ ]
        else [ "personalization is disabled but its refresh-profile task rendered" ])
    ++ (if (sysPers.interval_seconds or null) == 3600 && builtins.elem "10d" (sysPers.args or [ ]) then [ ]
        else [ "enabling personalization did not render personalization-refresh-profile (every 1h, --interval 10d)" ])
    ++ (if schedImageOf (sysPersEval { scooter.systemTasks.broker-health.enable = false; }) == publishedSchedImage then [ ]
        else [ "with personalization enabled the scheduler image differs from the published one" ])
    ++ (if !(sysBase ? handoff-index) then [ ]
        else [ "handoff is disabled but its index task rendered" ])
    ++ (if (sysHandoff.interval_seconds or null) == 300 then [ ]
        else [ "enabling handoff did not render handoff-index (every 5m)" ])
    # handoff spawns through the router, so enabling it must make the broker a spawner.
    ++ (if builtins.any (e: e.name == "CONVERSATION_SPAWNER_SERVICE_ACCOUNTS" && nixpkgsLib.hasSuffix ":agent-broker" e.value) handoffRouterEnv then [ ]
        else [ "enabling handoff did not add the broker to conversationController.spawners" ])
    ++ (if (handoffEval.config.scooter.approvals.handoff.brokerPrefix or null) == "/handoff/approvals" then [ ]
        else [ "enabling handoff did not route its approval cards to /handoff/approvals" ])
    ++ (if builtins.any (e: e.name == "HANDOFF_REQUIRE_APPROVAL" && e.value == "true") handoffBrokerEnv then [ ]
        else [ "handoff spawns did not default to needing approval (HANDOFF_REQUIRE_APPROVAL)" ])
    ++ (if builtins.any (e: e.name == "CONVERSATION_READER_SERVICE_ACCOUNTS" && nixpkgsLib.hasSuffix ":agent-broker" e.value) handoffRouterEnv then [ ]
        else [ "enabling handoff did not add the broker to conversationController.readers" ])
    ++ (if acpAgentsOf platform == null then [ ]
        else [ "no acpAgents are declared but agent-host got ACP_AGENTS_JSON" ])
    ++ (if (echoAgent.command or null) == "echo-acp" && (echoAgent.args or [ ]) == [ "acp" ] && (echoAgent.home.env or null) == "ECHO_HOME"
          && (echoAgent.home.files."config.yaml".content or null) == "x: 1" then [ ]
        else [ "a declared acpAgent did not render its command, args and home into ACP_AGENTS_JSON" ])
    ++ (if (echoAgent.home.files.".env".path or null) == "/var/run/secrets/acp-agents/echo/files-.env"
          && builtins.any (v: v.name == "acp-echo-files" && builtins.any (s: (s.secret.name or null) == "echo-env") (v.projected.sources or [ ])) (acpVolumesOf acpEval) then [ ]
        else [ "an acpAgent home file from a Secret is not mounted into agent-host" ])
    ++ (if (hermesAgent.command or null) == "hermes" && (hermesAgent.args or [ ]) == [ "acp" ] && (hermesAgent.home.env or null) == "HERMES_HOME" then [ ]
        else [ "enabling hermes did not declare `hermes acp` with a HERMES_HOME in ACP_AGENTS_JSON" ])
    # Local tools stay off whatever the settings say.
    ++ (if builtins.all (t: builtins.elem t (hermesConfig.agent.disabled_toolsets or [ ])) [ "terminal" "file" "code_execution" "browser" ] then [ ]
        else [ "hermes config.yaml does not disable its terminal, file, code and browser tools" ])
    ++ (if builtins.elem "memory" (hermesSharedConfig.agent.disabled_toolsets or [ ]) && !(builtins.elem "memory" (hermesConfig.agent.disabled_toolsets or [ ])) then [ ]
        else [ "hermes memory is not on in private conversations and off in shared ones" ])
    ++ (if (hermesAgent.home.files.".env".path or null) == "/var/run/secrets/acp-agents/hermes/files-.env"
          && builtins.any (v: v.name == "acp-hermes-files" && builtins.any (s: (s.secret.name or null) == "hermes-env") (v.projected.sources or [ ])) (acpVolumesOf hermesEval) then [ ]
        else [ "hermes environmentFile is not mounted from its Secret as the home .env" ])
    # Its private reads ship as a rule a deployment can tighten.
    ++ (if (builtins.fromJSON (handoffEval.config.kubernetes.resources.configMaps.scooter-permissions-handoff.data."handoff.json" or "{}")).rules.read-private or null
           == { effect = "allow"; requires = [ "untainted" ]; } then [ ]
        else [ "handoff's read-private rule did not render as allow, requiring untainted" ])
    ++ (if schedImageOf (sysEval { contribs.handoff.enable = nixpkgsLib.mkForce true; scooter.systemTasks.broker-health.enable = false; }) == publishedSchedImage then [ ]
        else [ "with handoff enabled the scheduler image differs from the published one" ])
    ++ (if (sysEchoTuned.echo-greet.interval_seconds or null) == 14400 then [ ]
        else [ "an operator could not retune a contrib task (systemTasks.echo-greet.every = \"4h\")" ])
    ++ (if !((sysById (sysEval { scooter.systemTasks.broker-health.enable = false; })) ? broker-health) then [ ]
        else [ "systemTasks.<id>.enable = false did not drop the task" ])
    ++ (if sysThrows { scooter.systemTasks.bare = { command = "sh"; every = "1h"; }; } then [ ]
        else [ "a bare-name system task command (\"sh\") rendered; it must be a store path" ])
    ++ (if sysThrows { scooter.systemTasks.broker-health.cron = "0 * * * *"; } then [ ]
        else [ "a system task with both `every` and `cron` rendered" ])
    ++ (if sysThrows { scooter.systemTasks.broker-health.every = nixpkgsLib.mkForce null; } then [ ]
        else [ "a system task with neither `every` nor `cron` rendered" ])
    ++ (if sysThrows { scooter.systemTasks.broker-health.every = nixpkgsLib.mkForce "15 minutes"; } then [ ]
        else [ "a system task with an unparseable `every` rendered" ])
    ++ (if sysThrows { scooter.systemTasks.broker-health.model = "not-a-model"; } then [ ]
        else [ "a system task `model` outside availableModels rendered" ])
    ++ (if sysThrows { scooter.agent.availableModels.goose = {
          "us.anthropic.claude-opus-4-8".fast = true;
          "us.anthropic.claude-sonnet-4-6".fast = true;
        }; } then [ ]
        else [ "two models flagged `fast` rendered" ])
    # The image: a deployment's own task is in it; with none, it is the published image.
    ++ (if schedImageOf (sysEval { scooter.systemTasks.broker-health.enable = false; }) == publishedSchedImage then [ ]
        else [ "with no operator task, the scheduler image differs from the published one, so its content tag would not exist on the registry" ])
    ++ (if schedImageOf platform != publishedSchedImage then [ ]
        else [ "an operator task did not change the scheduler image, so its command is not in the image" ])
    # The Deployment names this config's image, not upstream's.
    ++ (let
          tag = platform.config.scooter.imagesContentTag platform.config.scooter.images.agent-scheduler.package;
          ctrs = builtins.attrValues res.deployments.agent-scheduler.spec.template.spec.containers;
        in if builtins.any (c: nixpkgsLib.hasSuffix ":${tag}" (c.image or "")) ctrs then [ ]
           else [ "the scheduler Deployment does not name the image this config built (tag ${tag})" ])
    ++ (if schedEnvVal "SYSTEM_TASKS_PATH" != "" && schedEnvVal "SCHEDULER_URL" != "" then [ ]
        else [ "scheduler.env SYSTEM_TASKS_PATH / SCHEDULER_URL (the scheduler cannot find or hand out its system tasks)" ])
    ++ (if builtins.match ".*:agent-scheduler" (brokerEnvVal "SYSTEM_TASK_SERVICE_ACCOUNTS") != null then [ ]
        else [ "broker.env.SYSTEM_TASK_SERVICE_ACCOUNTS does not name the scheduler, so a task's /system calls would 403" ]);

  # ask-user: its blocking tool reaches the agent-host as BLOCKING_TOOLS_JSON and its card
  # reaches the UI manifest, both only while it is enabled, and a kind outside the
  # contrib's namespace or a missing entry fails the eval.
  resolveInterruptRenderers = import ../contrib/interrupt-renderers.nix { lib = nixpkgsLib; };
  renderersWith = extra:
    let
      e = evalPlatform {
        module = { ... }: {
          imports = [ ./kubenix-config.nix ];
          config = extra;
        };
      };
    in resolveInterruptRenderers (nixpkgsLib.filterAttrs (_: c: c.enable) e.config.contribs);
  renderersThrow = extra: !(builtins.tryEval (builtins.deepSeq (renderersWith extra) true)).success;
  # broker.env.CARD_REQUIRES as JSON, null when unset.
  cardRequiresOf = extra:
    let
      e = evalPlatform {
        module = { ... }: {
          imports = [ ./kubenix-config.nix ];
          config = extra;
        };
      };
      env = builtins.concatMap (c: c.env or [ ])
        (builtins.attrValues (e.config.kubernetes.resources.deployments.agent-broker.spec.template.spec.containers or { }));
      m = builtins.filter (x: x.name == "CARD_REQUIRES") env;
    in if m == [ ] then null else builtins.fromJSON (builtins.head m).value;
  blockingOf = env:
    let m = builtins.filter (e: e.name == "BLOCKING_TOOLS_JSON") env;
    in if m == [ ] then { } else builtins.fromJSON (builtins.head m).value;
  askUserOff = { contribs.ask-user.enable = nixpkgsLib.mkForce false; };
  # ask-user provides awaiting-input: agent-host and the router find its database by feature.
  awaitingOf = extra:
    let
      e = evalPlatform {
        module = { ... }: {
          imports = [ ./kubenix-config.nix ];
          config = extra;
        };
      };
      envOf = d: builtins.concatMap (c: c.env or [ ])
        (builtins.attrValues (e.config.kubernetes.resources.deployments.${d}.spec.template.spec.containers or { }));
      valueIn = d: map (x: x.value) (builtins.filter (x: x.name == "AWAITING_INPUT_DB_NAME") (envOf d));
    in { host = valueIn "agent-host"; router = valueIn "conversation-router"; };
  awaitingOn = awaitingOf { };
  # UI anchors reach the manifest; bad or duplicate ids fail.
  resolveAnchors = import ../contrib/ui-anchors.nix { lib = nixpkgsLib; };
  anchorsWith = extra:
    let e = evalPlatform { module = { ... }: { imports = [ ./kubenix-config.nix ]; config = extra; }; };
    in resolveAnchors (nixpkgsLib.filterAttrs (_: c: c.enable) e.config.contribs);
  anchorsThrow = extra: !(builtins.tryEval (builtins.deepSeq (anchorsWith extra) true)).success;
  anchorProblems =
    let a = anchorsWith { contribs.ask-user.ui.anchors."ask-user.card" = { label = "Question card"; reveal.panelTab = "approvals"; }; }; in
    (if a ? composer && a.composer.contrib == null then [ ] else [ "the core anchors (services/ui/src/anchors.json) do not reach the manifest" ])
    ++ (if (a."settings.ssh".reveal.route or null) == "settings/ssh" && (a."panel.shares".contrib or null) == "shares"
          && (a."view.boards".contrib or null) == "kanban" then [ ]
        else [ "a settings tab, Session-tab section or view gets no anchor of its own" ])
    ++ (if (a."ask-user.card".reveal.panelTab or null) == "approvals" && a."ask-user.card".contrib == "ask-user" then [ ]
        else [ "a contrib's ui.anchors row does not reach the manifest" ])
    ++ (if anchorsThrow { contribs.ask-user.ui.anchors."other.card".label = "x"; } then [ ]
        else [ "a ui.anchors id outside the contrib's namespace does not fail the eval" ])
    ++ (if anchorsThrow { contribs.ask-user.ui.anchors."ask-user.card" = { label = "x"; reveal.route = "https://example.com"; }; } then [ ]
        else [ "a ui.anchors reveal.route that is not an app route does not fail the eval" ])
    ++ (if anchorsThrow { contribs.settings.ui.anchors."settings.ssh".label = "x"; } then [ ]
        else [ "two sources claiming one anchor id does not fail the eval" ]);

  # Onboarding steps: enabled contribs' steps in order; bad references and clashes fail.
  resolveOnboarding = import ../contrib/onboarding.nix { lib = nixpkgsLib; };
  stepsWith = extra:
    let e = evalPlatform { module = { ... }: { imports = [ ./kubenix-config.nix ]; config = extra; }; };
    in resolveOnboarding (nixpkgsLib.filterAttrs (_: c: c.enable) e.config.contribs);
  stepsThrow = extra: !(builtins.tryEval (builtins.deepSeq (stepsWith extra) true)).success;
  sshStep = { title = "SSH"; why = "To push."; settingsTab = "ssh"; anchor = "settings.ssh"; };
  probeIds = steps: builtins.filter (id: nixpkgsLib.hasPrefix "probe-" id) (map (x: x.id) steps);
  onboardingProblems =
    (let s = builtins.filter (x: nixpkgsLib.hasPrefix "probe-" x.id) (stepsWith {
          contribs.ssh.onboarding.steps.probe-ssh = sshStep // { order = 30; };
          contribs.shares.onboarding.steps.probe-share = { title = "Share"; why = "To show."; order = 10; optional = true; };
        }); in
        if map (x: x.id) s == [ "probe-share" "probe-ssh" ] && (builtins.elemAt s 1).contrib == "ssh"
          && (builtins.elemAt s 1).settingsTab == "ssh" && (builtins.head s).optional then [ ]
        else [ "contribs' onboarding.steps do not resolve in order with their fields: ${builtins.toJSON s}" ])
    ++ (if probeIds (stepsWith { contribs.ssh.onboarding.steps.probe-ssh = sshStep // { enable = false; }; }) == [ ] then [ ]
        else [ "an onboarding step with enable = false is still offered" ])
    ++ (if probeIds (stepsWith { contribs.ssh.enable = nixpkgsLib.mkForce false; contribs.ssh.onboarding.steps.probe-ssh = sshStep // { settingsTab = null; anchor = null; }; }) == [ ] then [ ]
        else [ "a disabled contrib's onboarding step is offered" ])
    ++ (if stepsThrow { contribs.ssh.onboarding.steps.probe-ssh = sshStep // { settingsTab = "nope"; }; } then [ ]
        else [ "an onboarding step naming an unknown settings tab does not fail the eval" ])
    ++ (if stepsThrow { contribs.ssh.onboarding.steps.probe-ssh = sshStep // { settingsTab = "roles"; }; } then [ ]
        else [ "an onboarding step opening an admin-only tab does not fail the eval" ])
    ++ (if stepsThrow { contribs.ssh.onboarding.steps.probe-ssh = sshStep // { anchor = "nope"; }; } then [ ]
        else [ "an onboarding step naming an unknown anchor does not fail the eval" ])
    ++ (if stepsThrow { contribs.ssh.onboarding.steps.probe-ssh = sshStep; contribs.shares.onboarding.steps.probe-ssh = sshStep; } then [ ]
        else [ "two contribs declaring one onboarding step id does not fail the eval" ]);

  askUserProblems =
    (if ((blockingOf hostEnv).AskUserQuestion.kind or null) == "ask-user.questions" then [ ]
     else [ "host.env.BLOCKING_TOOLS_JSON has no AskUserQuestion -> ask-user.questions row while ask-user is enabled" ])
    ++ (if blockingOf (hostEnvOf askUserOff) == { } then [ ]
        else [ "host.env.BLOCKING_TOOLS_JSON is set while ask-user is disabled — blocking tools are not gated on the contrib's `enable`" ])
    ++ (if ((renderersWith { })."ask-user.questions".entry or null) == "ask-user/ui/QuestionCard.tsx" then [ ]
        else [ "the ask-user.questions renderer is not in the manifest as ask-user/ui/QuestionCard.tsx" ])
    ++ (if (renderersWith askUserOff) ? "ask-user.questions"
        then [ "the ask-user.questions renderer is in the manifest while ask-user is disabled" ] else [ ])
    ++ (if renderersThrow { contribs.ask-user.ui.interruptRenderers."other.questions".entry = "ui/QuestionCard.tsx"; } then [ ]
        else [ "an interrupt renderer kind outside `<contrib>.` rendered — request kinds are no longer scoped by contrib" ])
    ++ (if renderersThrow { contribs.ask-user.ui.interruptRenderers."ask-user.more".entry = "ui/Missing.tsx"; } then [ ]
        else [ "an interrupt renderer whose entry does not exist rendered" ])
    # Blocking tools skip the broker, so their kinds can't require.
    ++ (if renderersThrow { contribs.ask-user.ui.interruptRenderers."ask-user.questions".requires = [ "sealed" ]; } then [ ]
        else [ "requires on a blocking tool's kind rendered, though nothing would check it" ])
    ++ (let r = renderersWith { contribs.ask-user.ui.interruptRenderers."ask-user.more" = { entry = "ui/QuestionCard.tsx"; placement = "overlay"; }; }; in
        if r."ask-user.more".placement or null == "overlay" && r."ask-user.questions".placement or null == "thread" then [ ]
        else [ "an interrupt renderer's placement is not in the manifest" ])
    ++ (if cardRequiresOf { contribs = { settings.enable = nixpkgsLib.mkForce false; selfconfig.enable = nixpkgsLib.mkForce false; skills.enable = nixpkgsLib.mkForce false; }; } == null then [ ]
        else [ "broker.env.CARD_REQUIRES is set though no card kind requires anything" ])
    ++ (if (cardRequiresOf { contribs.ask-user.ui.interruptRenderers."ask-user.more" = { entry = "ui/QuestionCard.tsx"; requires = [ "sealed" ]; }; })."ask-user.more" or null
          == [ "sealed" ] then [ ]
        else [ "a card kind's requires does not reach broker.env.CARD_REQUIRES" ])
    ++ (let env = hostEnvOf { contribs.ask-user.ui.interruptRenderers."ask-user.more" = { entry = "ui/QuestionCard.tsx"; requires = [ "sealed" ]; }; };
            m = builtins.filter (x: x.name == "GATED_CARD_KINDS_JSON") env; in
        if m != [ ] && builtins.elem "ask-user.more" (builtins.fromJSON (builtins.head m).value) then [ ]
        else [ "a card kind with requires is not in host.env.GATED_CARD_KINDS_JSON, so an agent could raise it unchecked" ])
    ++ (if !(builtins.tryEval (builtins.deepSeq (hostEnvOf { contribs.ask-user.agent.blockingTools.Other.kind = "aws.x"; }) true)).success then [ ]
        else [ "a blocking tool kind outside `<contrib>.` rendered" ])
    ++ (if awaitingOn == { host = [ "contrib_ask_user" ]; router = [ "contrib_ask_user" ]; } then [ ]
        else [ "AWAITING_INPUT_DB_NAME is not contrib_ask_user on agent-host and the router: ${builtins.toJSON awaitingOn}" ])
    ++ (if awaitingOf askUserOff == { host = [ ]; router = [ ]; } then [ ]
        else [ "AWAITING_INPUT_DB_NAME is set while ask-user is disabled" ])
    ++ (if !(builtins.tryEval (builtins.deepSeq (awaitingOf { contribs.aws.db.provides = [ "awaiting-input" ]; }) true)).success then [ ]
        else [ "two contribs providing awaiting-input rendered" ]);

  # Hooks: name-conversation and the shipped contribs' (kanban, tour), opt-out, contrib namespacing and gating.
  hooksOf = env:
    let m = builtins.filter (e: e.name == "AGENT_HOOKS_JSON") env;
    in if m == [ ] then [ ] else builtins.fromJSON (builtins.head m).value;
  hookIds = extra: map (h: h.id) (hooksOf (hostEnvOf extra));
  echoHook = enable: {
    contribs.echo.enable = nixpkgsLib.mkForce enable;
    contribs.echo.agent.hooks.ping = { event = "PreToolUse"; command = "exit 0"; };
  };
  stopHook = enable: { scooter.agent.hooks.nag = { inherit enable; event = "Stop"; command = "exit 0"; userCanDisable = true; }; };
  hookProblems =
    (if hookIds { } == [ "name-conversation" "kanban.prompt-submit" "kanban.session-start" "kanban.stop" "tour.guide" ] then [ ] else [ "AGENT_HOOKS_JSON has undeclared hooks: ${builtins.toJSON (hookIds { })}" ])
    ++ (let d = hooksOf (hostEnvOf { }); in
        if d != [ ] && ((builtins.head d).when or null) == "untitled" then [ ]
        else [ "the default name-conversation hook lost its `when = untitled` pre-filter" ])
    ++ (let f = builtins.filter (h: h.id == "nag") (hooksOf (hostEnvOf (stopHook true))); in
        if f != [ ] && (builtins.head f).event == "Stop" && (builtins.head f).userCanDisable then [ ]
        else [ "a declared opt-out-able Stop hook is not in AGENT_HOOKS_JSON" ])
    ++ (if !(builtins.elem "nag" (hookIds (stopHook false))) then [ ]
        else [ "a hook still renders with enable = false" ])
    ++ (if builtins.elem "echo.ping" (hookIds (echoHook true)) then [ ]
        else [ "an enabled contrib's hook is not in AGENT_HOOKS_JSON as <contrib>.<id>" ])
    ++ (if !(builtins.elem "echo.ping" (hookIds (echoHook false))) then [ ]
        else [ "a disabled contrib's hook is in AGENT_HOOKS_JSON" ]);

  # Skill providers: only the shipped contribs' (kanban, skills) by default, wait capped, contrib namespacing and gating.
  providersOf = extra:
    let m = builtins.filter (e: e.name == "SKILL_PROVIDERS_JSON") (hostEnvOf extra);
    in if m == [ ] then [ ] else builtins.fromJSON (builtins.head m).value;
  echoProvider = enable: { contribs.echo.enable = nixpkgsLib.mkForce enable; };
  providerIds = extra: map (p: p.id) (providersOf extra);
  providerById = extra: id: builtins.filter (p: p.id == id) (providersOf extra);
  providerProblems =
    (if providerIds { } == [ "kanban.board" "skills.sandbox" ] then [ ]
     else [ "SKILL_PROVIDERS_JSON has undeclared providers: ${builtins.toJSON (providerIds { })}" ])
    ++ (let r = providerById { scooter.agent.skillProviders.team = { command = "x"; timeout = 90; }; } "team"; in
        if r != [ ] && (builtins.head r).timeoutSec == 90 && (builtins.head r).waitSec == 90 then [ ]
        else [ "a provider with no `wait` does not wait its whole timeout" ])
    ++ (let r = providerById { } "kanban.board"; in
        if r != [ ] && (builtins.head r).brokerPath or null == "kanban/skills" && !((builtins.head r) ? command) then [ ]
        else [ "kanban's board provider is not a broker provider, so a cold workspace holds it" ])
    ++ (if providerById { scooter.agent.skillProviders.team = { command = "x"; enable = false; }; } "team" == [ ] then [ ]
        else [ "a provider still renders with enable = false" ])
    ++ (let r = providerById (echoProvider true) "echo.hello"; in
        if r != [ ] && nixpkgsLib.hasInfix "echo-provided-skill-marker" (builtins.head r).command then [ ]
        else [ "an enabled contrib's provider is not in SKILL_PROVIDERS_JSON as <contrib>.<id>" ])
    ++ (if providerById (echoProvider false) "echo.hello" == [ ] then [ ]
        else [ "a disabled contrib's provider is in SKILL_PROVIDERS_JSON" ]);

  # The UI pod serves the DEPLOYMENT's contrib manifest, mounted from a ConfigMap, so a
  # contrib left off here shows no settings tab even though the image's built-in
  # manifest (built from the repo's list) has one.
  uiManifestOf = extra:
    let
      e = evalPlatform {
        module = { ... }: {
          imports = [ ./kubenix-config.nix ];
          config = extra;
        };
      };
      r = e.config.kubernetes.resources;
      mounted = builtins.any (c: builtins.any (m: m.mountPath == "/etc/scooter-ui/contrib") (c.volumeMounts or [ ]))
        (builtins.attrValues r.deployments.ui.spec.template.spec.containers);
    in if mounted then builtins.fromJSON r.configMaps.ui-contrib-manifest.data."manifest.json" else null;
  uiManifestProblems =
    let off = uiManifestOf { }; on = uiManifestOf { contribs.echo.enable = nixpkgsLib.mkForce true; };
    in if off == null then [ "the UI pod does not mount the deployment's contrib manifest at /etc/scooter-ui/contrib" ]
    else (if off.settingsTabs ? echo then [ "the UI manifest has the echo settings tab while echo is disabled" ] else [ ])
      ++ (if on.settingsTabs ? echo then [ ] else [ "enabling echo did not put its settings tab in the UI's mounted manifest" ]);

  # shares' Shares tab and scooter-embed fence reach the mounted manifest and the relay
  # only while it is enabled, and a clashing fence or a missing entry fails the eval.
  sharesOff = { contribs.shares.enable = nixpkgsLib.mkForce false; };
  convUiThrow = extra: !(builtins.tryEval (builtins.deepSeq (uiManifestOf extra) true)).success;
  conversationUiProblems =
    let on = uiManifestOf { }; off = uiManifestOf sharesOff; in
    (if (on.panels.shares.entry or null) == "shares/ui/Panel.tsx" then [ ]
     else [ "the UI manifest has no shares panel at shares/ui/Panel.tsx while shares is enabled" ])
    ++ (if (on.markdownFences."scooter-embed".entry or null) == "shares/ui/Embed.tsx" then [ ]
        else [ "the UI manifest has no scooter-embed fence at shares/ui/Embed.tsx while shares is enabled" ])
    ++ (if (off.panels or { }) ? shares || (off.markdownFences or { }) ? "scooter-embed"
        then [ "the UI manifest has shares' panel or fence while shares is disabled" ] else [ ])
    ++ (if ((userApiOf hostEnv).shares.brokerPrefix or null) == "/shares" then [ ]
        else [ "shares' panel sets api = true but host.env.CONTRIB_USER_API_JSON has no /shares row" ])
    ++ (if userApiOf (hostEnvOf sharesOff) ? shares
        then [ "host.env.CONTRIB_USER_API_JSON has a shares row while shares is disabled" ] else [ ])
    ++ (if convUiThrow { contribs.echo.enable = nixpkgsLib.mkForce true; contribs.echo.ui.markdownFences."scooter-embed".entry = "ui/SettingsTab.tsx"; } then [ ]
        else [ "two contribs claiming one fence language rendered" ])
    ++ (if convUiThrow { contribs.shares.ui.panel.entry = nixpkgsLib.mkForce "ui/Missing.tsx"; } then [ ]
        else [ "a panel whose entry does not exist rendered" ])
    ++ (let probe = enable: uiManifestOf {
          contribs.echo.enable = nixpkgsLib.mkForce enable;
          contribs.echo.ui.views.probe = { label = "Probe"; entry = "ui/SettingsTab.tsx"; };
        }; in
        (if ((probe true).views.probe.entry or null) == "echo/ui/SettingsTab.tsx" && (probe true).views.probe.switcher then [ ]
         else [ "an enabled contrib's view is not in the UI's mounted manifest, listed in the switcher" ])
        ++ (let hidden = uiManifestOf {
              contribs.echo.enable = nixpkgsLib.mkForce true;
              contribs.echo.ui.views.probe = { label = "Probe"; entry = "ui/SettingsTab.tsx"; switcher = false; };
            }; in
            if hidden.views.probe.switcher == false && !(hidden.anchors ? "view.probe") then [ ]
            else [ "a view with switcher = false is listed, or has a switcher anchor" ])
        ++ (if (probe false).views or { } ? probe then [ "a disabled contrib's view is in the UI manifest" ] else [ ])
        ++ (if (probe true).views.probe.badge == null then [ ] else [ "a view without a badge has one in the UI manifest" ])
        ++ (let badged = uiManifestOf {
              contribs.echo.enable = nixpkgsLib.mkForce true;
              contribs.echo.ui.views.probe = { label = "Probe"; entry = "ui/SettingsTab.tsx"; badge = "ui/ViewBadge.tsx"; };
            }; in
            if (badged.views.probe.badge or null) == "echo/ui/ViewBadge.tsx" then [ ]
            else [ "a view's badge is not in the UI's mounted manifest as echo/ui/ViewBadge.tsx" ]))
    ++ (if convUiThrow { contribs.echo.enable = nixpkgsLib.mkForce true; contribs.echo.ui.views.probe = { label = "X"; entry = "ui/SettingsTab.tsx"; badge = "ui/Missing.tsx"; }; } then [ ]
        else [ "a view whose badge does not exist rendered" ])
    ++ (let item = enable: extra: uiManifestOf {
          contribs.echo.enable = nixpkgsLib.mkForce enable;
          contribs.echo.ui.sidebar = { label = "Probe"; entry = "ui/SettingsTab.tsx"; } // extra;
        }; in
        (if ((item true { }).sidebar.echo.entry or null) == "echo/ui/SettingsTab.tsx"
          && ((item true { }).anchors."sidebar.echo".reveal.drawer or null) == "sessions" then [ ]
         else [ "an enabled contrib's sidebar item or its anchor is not in the UI's mounted manifest" ])
        ++ (if (item false { }).sidebar or { } ? echo then [ "a disabled contrib's sidebar item is in the UI manifest" ] else [ ]))
    ++ (if convUiThrow { contribs.echo.enable = nixpkgsLib.mkForce true; contribs.echo.ui.sidebar = { label = "X"; entry = "ui/Missing.tsx"; }; } then [ ]
        else [ "a sidebar item whose entry does not exist rendered" ])
    ++ (let header = enable: uiManifestOf {
          contribs.echo.enable = nixpkgsLib.mkForce enable;
          contribs.echo.ui.threadHeader = { label = "Probe"; entry = "ui/SettingsTab.tsx"; };
        }; in
        (if ((header true).threadHeaders.echo.entry or null) == "echo/ui/SettingsTab.tsx" then [ ]
         else [ "an enabled contrib's thread header is not in the UI's mounted manifest" ])
        ++ (if (header false).threadHeaders or { } ? echo then [ "a disabled contrib's thread header is in the UI manifest" ] else [ ]))
    ++ (if convUiThrow { contribs.echo.enable = nixpkgsLib.mkForce true; contribs.echo.ui.threadHeader = { label = "X"; entry = "ui/Missing.tsx"; }; } then [ ]
        else [ "a thread header whose entry does not exist rendered" ])
    ++ (if convUiThrow { contribs.echo.enable = nixpkgsLib.mkForce true; contribs.echo.ui.views.settings = { label = "X"; entry = "ui/SettingsTab.tsx"; }; } then [ ]
        else [ "a view shadowing /settings rendered" ])
    ++ (if convUiThrow { contribs.echo.enable = nixpkgsLib.mkForce true; contribs.echo.ui.views.usersboard = { label = "X"; entry = "ui/SettingsTab.tsx"; }; } then [ ]
        else [ "a view under the proxied /users prefix rendered" ])
    ++ (let syntax = entry: uiManifestOf { contribs.echo.enable = nixpkgsLib.mkForce true; contribs.echo.ui.markdownSyntax = { inherit entry; }; }; in
        (if ((syntax "ui/SettingsTab.tsx").markdownSyntax.echo.entry or null) == "echo/ui/SettingsTab.tsx" then [ ]
         else [ "an echo markdownSyntax did not reach the UI manifest as echo/ui/SettingsTab.tsx" ])
        ++ (if (on.markdownSyntax or { }) == { } then [ ] else [ "the default UI manifest has markdownSyntax rows" ])
        ++ (if convUiThrow { contribs.echo.enable = nixpkgsLib.mkForce true; contribs.echo.ui.markdownSyntax.entry = "ui/Missing.tsx"; } then [ ]
            else [ "a markdownSyntax whose entry does not exist rendered" ]));

  # math ships its syntax and skill only when enabled.
  mathProblems =
    let on = uiManifestOf { contribs.math.enable = true; }; off = uiManifestOf { }; in
    (if (on.markdownSyntax.math.entry or null) == "math/ui/MathSyntax.tsx" then [ ]
     else [ "enabling math did not put its markdownSyntax row in the UI's mounted manifest" ])
    ++ (if (off.markdownSyntax or { }) ? math then [ "the UI manifest has math's markdownSyntax while math is off by default" ] else [ ])
    ++ gateProblems "scooter-math.md" "math"
    ++ (if builtins.elem "scooter-math.md" (skillsWith (_: { })) then [ "scooter-math.md ships while math is off by default" ] else [ ])
    ++ (if convUiThrow { contribs.math.enable = true; contribs.math.ui.markdownSyntax.entry = nixpkgsLib.mkForce "ui/Missing.tsx"; } then [ ]
        else [ "a markdownSyntax whose entry does not exist rendered" ]);

  # recipe ships its fence and skill only when enabled.
  recipeProblems =
    let on = uiManifestOf { contribs.recipe.enable = true; }; off = uiManifestOf { }; in
    (if (on.markdownFences.recipe.entry or null) == "recipe/ui/Recipe.tsx" then [ ]
     else [ "enabling recipe did not put its markdownFences row in the UI's mounted manifest" ])
    ++ (if (off.markdownFences or { }) ? recipe then [ "the UI manifest has recipe's fence while recipe is off by default" ] else [ ])
    ++ gateProblems "scooter-recipe.md" "recipe"
    ++ (if builtins.elem "scooter-recipe.md" (skillsWith (_: { })) then [ "scooter-recipe.md ships while recipe is off by default" ] else [ ]);

  # scooter.uploads: the body-limit formula, and that every layer gets it. The example
  # sets 50MB x 4 on an nginx-class Ingress.
  uploadBody = import ../modules/upload-max-body.nix;
  uploadsEval = extra:
    (evalPlatform {
      module = { ... }: {
        imports = [ ./kubenix-config.nix ];
        config = extra;
      };
    }).config.kubernetes.resources;
  envOf = r: dep: name:
    let
      ctrs = builtins.attrValues (r.deployments.${dep}.spec.template.spec.containers or { });
      m = builtins.filter (e: e.name == name) (builtins.concatMap (c: c.env or [ ]) ctrs);
    in if m == [ ] then null else (builtins.head m).value;
  bodyAnn = r: r.ingresses.agent-host.metadata.annotations."nginx.ingress.kubernetes.io/proxy-body-size" or null;
  traefikRes = uploadsEval { scooter.ingress.className = nixpkgsLib.mkForce "traefik"; };
  overrideRes = uploadsEval {
    scooter.ingress.annotations."nginx.ingress.kubernetes.io/proxy-body-size" = "1g";
  };
  uploadsProblems =
    (if uploadBody { maxFileBytes = 25 * 1024 * 1024; maxFilesPerMessage = 4; } == "144m" then [ ]
     else [ "upload-max-body: 4 x 25MB should give 144m (the ui image's render default)" ])
    ++ (if uploadBody { maxFileBytes = 50 * 1024 * 1024; maxFilesPerMessage = 1; } == "72m" then [ ]
        else [ "upload-max-body: 1 x 50MB should give 72m" ])
    ++ (if uploadBody { maxFileBytes = 1024; maxFilesPerMessage = 1; } == "2m" then [ ]
        else [ "upload-max-body: a tiny cap should still get the 1MiB headroom (2m)" ])
    ++ (if envOf res "agent-host" "FILE_MAX_BYTES" == toString (50 * 1024 * 1024)
          && envOf res "agent-host" "FILE_MAX_PER_MESSAGE" == "4" then [ ]
        else [ "agent-host.env FILE_MAX_BYTES / FILE_MAX_PER_MESSAGE do not carry scooter.uploads" ])
    ++ (if envOf res "ui" "UPLOAD_MAX_BODY" == "287m" then [ ]
        else [ "ui.env UPLOAD_MAX_BODY should be 287m for 4 x 50MB (got ${toString (envOf res "ui" "UPLOAD_MAX_BODY")})" ])
    ++ (if bodyAnn res == "287m" then [ ]
        else [ "the nginx-class Ingress lacks proxy-body-size = UPLOAD_MAX_BODY, so ingress-nginx's 1m default would 413 uploads" ])
    ++ (if bodyAnn traefikRes == null then [ ]
        else [ "a non-nginx Ingress got the ingress-nginx proxy-body-size annotation" ])
    ++ (if bodyAnn overrideRes == "1g" then [ ]
        else [ "an explicit proxy-body-size annotation did not win over the derived one" ]);

  # A replaced library rebuilds exactly the images shipping it.
  forkedLib = evalPlatform {
    module = { config, ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.packages.scooter-lib = config.scooter.config.buildPkgs.python3Packages.toolz;
    };
  };
  imageDrv = p: n: p.config.scooter.images.${n}.package.drvPath;
  packageProblems =
    nixpkgsLib.concatMap (n: if imageDrv forkedLib n != imageDrv platform n then [ ]
      else [ "scooter.packages.scooter-lib override did not reach the ${n} image" ])
      [ "agent-broker" "agent-webhooks" "agent-scheduler" ]
    ++ (if imageDrv forkedLib "conversation-router" == imageDrv platform "conversation-router" then [ ]
        else [ "scooter.packages.scooter-lib override changed conversation-router, which does not use it" ]);

  # GOOSE_BIN names the image's wrapper only when agent.command is set.
  commandEval = extra: evalPlatform {
    module = { config, lib, ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.fakeAgent = lib.mkForce false;
      scooter.agent.command = lib.mkIf extra {
        program = config.scooter.config.buildPkgs.hello;
        args = [ "--greeting" "it's ACP" ];
      };
    };
  };
  withCommand = commandEval true;
  noCommand = commandEval false;
  commandBin = envOf withCommand.config.kubernetes.resources "agent-host" "GOOSE_BIN";
  commandPkgs = withCommand.config.scooter.images.agent-host.extraPackages;
  commandScript = (builtins.head (commandPkgs ++ [ { text = ""; } ])).text or "";
  bothAgents = evalPlatform {
    module = { config, ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.agent.command.program = config.scooter.config.buildPkgs.hello;
    };
  };
  commandProblems =
    (if commandBin != null && nixpkgsLib.hasSuffix "/bin/scooter-agent-command" commandBin then [ ]
     else [ "agent.command: GOOSE_BIN should be the wrapper's bin, got '${toString commandBin}'" ])
    ++ (if map nixpkgsLib.getExe commandPkgs == [ commandBin ] then [ ]
        else [ "agent.command: the agent-host image does not ship the GOOSE_BIN wrapper" ])
    ++ (if nixpkgsLib.hasInfix "/bin/hello --greeting 'it'\\''s ACP'" commandScript
          && !(nixpkgsLib.hasInfix "$@" commandScript) then [ ]
        else [ "agent.command: the wrapper should exec program + args only, got: ${commandScript}" ])
    ++ (if envOf noCommand.config.kubernetes.resources "agent-host" "GOOSE_BIN" == null
          && noCommand.config.scooter.images.agent-host.extraPackages == [ ] then [ ]
        else [ "agent.command unset: GOOSE_BIN should be absent and the image unchanged" ])
    ++ (if envOf res "agent-host" "GOOSE_BIN" == "fake" then [ ]
        else [ "fakeAgent: GOOSE_BIN should be 'fake'" ])
    ++ (if !(builtins.tryEval (builtins.deepSeq
              (envOf bothAgents.config.kubernetes.resources "agent-host" "GOOSE_BIN") true)).success then [ ]
        else [ "agent.command with fakeAgent should fail the render" ]);

  # TODO(remove next release): the scooter.sandbox* aliases still reach the new options, with a warning.
  sandboxAliasEval = evalPlatform {
    module = { lib, ... }: {
      imports = [ ./kubenix-config.nix ];
      scooter.ingress.sandboxDomain = lib.mkForce "old.example.com";
      scooter.sandboxPod.extraEnv = [ { name = "OLD_ALIAS"; value = "1"; } ];
      scooter.images.agent-sandbox-ui.ref.tag = lib.mkForce "pinned";
    };
  };
  sandboxAliasProblems =
    (if sandboxAliasEval.config.scooter.ingress.workspaceDomain == "old.example.com"
        && builtins.any (e: e.name == "OLD_ALIAS") sandboxAliasEval.config.scooter.workspace.pod.extraEnv
     then [ ] else [ "a scooter.sandbox* alias no longer reaches its scooter.workspace* option" ])
    ++ (if sandboxAliasEval.config.scooter.images.agent-ui.ref.tag == "pinned" then [ ]
        else [ "scooter.images.agent-sandbox-ui no longer reaches scooter.images.agent-ui" ])
    ++ (if builtins.length sandboxAliasEval.config.warnings == 3 then [ ]
        else [ "the scooter.sandbox* aliases stopped warning (scooter.warnings has ${toString (builtins.length sandboxAliasEval.config.warnings)})" ]);

  allProblems = sandboxAliasProblems ++ commandProblems ++ packageProblems ++ uploadsProblems ++ sysTaskProblems ++ askUserProblems ++ anchorProblems ++ onboardingProblems ++ hookProblems ++ providerProblems ++ disabledContribProblems ++ settingsTabProblems ++ uiManifestProblems ++ conversationUiProblems ++ mathProblems ++ recipeProblems ++ contribApiProblems ++ dirSkillProblems ++ legacyRootProblems ++ gitIdentityEnvProblems ++ searchProblems ++ oneEntrypointProblems ++ ownerProblems ++ jobImmutabilityProblems ++ sizeGuardProblems ++ requestsProblems ++ skillProblems ++ problems ++ ddProblems ++ imagegenProblems ++ atProblems ++ googleProblems ++ ghOwnersProblems ++ sharesProblems ++ cfProblems ++ themeProblems ++ csProblems ++ dbProblems ++ poolerProblems ++ puProblems ++ mdProblems ++ ngProblems' ++ rolloutProblems ++ availabilityProblems ++ testProblems ++ schedProblems ++ otelProblems ++ coverageProblems ++ contribCoverageProblems ++ brokerDbProblems ++ dupEnvProblems ++ contribSeamProblems ++ sandboxSeamProblems ++ atlassianProblems ++ volumeProblems ++ approvalProblems ++ awaitingNotifyProblems ++ stage2Problems ++ contribDbProblems ++ contribGrantProblems ++ retireProblems ++ initGrantProblems ++ schemaGateProblems ++ fgaProblems ++ rolesProblems ++ sslProblems ++ vacuityProblems ++ approverProblems ++ conversationServiceProblems ++ selfAccessProblems ++ npProblems ++ sandboxOriginProblems ++ enforceProblems ++ uaProblems ++ folderServiceProblems ++ callerAuthProblems ++ k8sProblems ++ awsPermProblems ++ tokenproxyProblems ++ permProblems ++ databricksProblems ++ githubProfilesProblems;
in
if allProblems == [ ]
then "ok: deployments = ${haveDeps}; datadog + airtable + brave + kagi + duckduckgo (three search providers, each with its own tool) + configFiles + broker config-rollout + models + scheduler + otel wired; example covers every scooter.* namespace and every shipped contrib's own options; skills gated on the contrib being built; workspace-shaping env is agent-host-only (one provisioning entrypoint); workspace size default guard fires on 0 and 2 defaults; the renamed root (agentSandbox.*) fails the render; contribs reach the platform eval and configuring an unshipped one fails the render; deploy-time Jobs are spec-hash named; the stateless Deployments carry PDBs and soft topology spread; a scooter.packages override reaches exactly the images that use it; agent.command sets GOOSE_BIN to a wrapper the agent-host image ships\n"
else builtins.throw "example manifests missing: ${builtins.concatStringsSep ", " allProblems}"
