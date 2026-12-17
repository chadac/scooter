# Example platform configuration: a kubenix module that imports
# modules/platform.nix and sets the `scooter.*` options with every feature on.
#
# Use it as a starting point for a deployment, and read modules/platform.nix for
# the full option set. It is also what `just check-manifests` renders through
# examples/check.nix, so a change that breaks eval or drops a resource fails CI.
{ buildPkgs, lib, ... }:
{
  # No platform.nix import: evalPlatform supplies it.

  kubenix.project = "agent-sandbox";
  kubernetes.version = "1.31";

  scooter = {
    namespace = "agent-sandbox";

    # The HS256 key for conversation tokens, created out-of-band with
    # `kubectl create secret generic agent-conv-token-secret --from-literal=secret=$(openssl rand -hex 32)`.
    convTokenSecret = "agent-conv-token-secret";

    # `admin` sees Users and Roles; others are named `role:<name>`.
    roles = {
      admin.members = [ "admin@example.com" ];
      approvers = {
        description = "May approve AWS access requests.";
        members = [ "role:admin" ];
      };
    };

    # An empty registryPrefix means bare local image names for kind/k3s.
    registryPrefix = "";
    pullPolicy = "IfNotPresent";

    # The dummy agent lets this example render without cloud config.
    fakeAgent = true;

    # Required by the default user-namespaced sandbox: a cgroup-delegating runtime.
    sandboxRuntimeClass = "crun";

    # The scheduler reserves the full request per sandbox, so size this down on
    # small clusters.
    sandboxResources = {
      requests = { cpu = "2"; memory = "4Gi"; };
      limits = { cpu = "2"; memory = "4Gi"; };
    };

    agent = {
      name = "Scooter"; # the agent's user-facing identity
      provider = "aws_bedrock";
      # The model catalog keyed provider -> model id, each group marking its own
      # `default`, with `hint` guiding the agent's own model choice.
      availableModels = {
        goose = {
          "us.anthropic.claude-sonnet-4-6" = {
            default = true;
            hint = "Fast + cheap. Use for simple edits, config/CI fixes, straightforward PRs.";
          };
          "us.anthropic.claude-opus-4-8" = {
            hint = "Slow + powerful. Escalate for architecture, novel implementations, hard debugging.";
          };
        };
        # The user's own container runs API ids, never Bedrock ids.
        byoc."claude-sonnet-4-5" = { default = true; hint = "The user's own subscription."; };
      };
      region = "us-east-1";

      # Skills injected into the agent as .goosehints (filename -> markdown).
      skills = {
        "example-repo.md" = ''
          ---
          name: example-repo
          ---
          The main repo is github.com/example/app. Clone it to get started:
          `git clone https://github.com/example/app` (git auth is brokered).
        '';
      };
    };

    broker = {
      enable = true;
      testProvider = true; # the whoami test transport

      # The agent-facing MCP endpoint, on by default and stated here because the
      # coverage check requires the example to exercise every option namespace.
      mcp.enable = true;
    };

    # Config files mounted byte-for-byte as a flat dir at /etc/agent-sandbox/config.
    deployTools.configFiles = {
      "nix.conf" = ''
        extra-substituters = http://atticd.nix-cache.svc.cluster.local:8080/itops
        extra-trusted-public-keys = itops:EXAMPLEKEY=
      '';
    };

    webhooks = {
      enable = true;
      testWebhook = true;
    };

    # Conversation UI (nginx serving assistant-ui + proxying the agent-host API).
    ui.enable = true;
    # A deployment theme beside the built-in, in Settings → Appearance.
    ui.themes.high-contrast = {
      name = "High contrast";
      variants = [{ appearance = "dark"; tokens = { background = "#000000"; foreground = "#ffffff"; brand = "#ffd700"; }; }];
    };
    # Users who haven't picked a theme get this one.
    ui.defaultTheme = "high-contrast";

    # Bring-your-own-Claude: deploys the controller, the unauthenticated connect
    # Ingress and the agent-host's remote-agent routes.
    byoc.enable = true;

    # Attachments up to 50MB, at most 4 per message. The ui nginx and (className
    # "nginx") the Ingress get the matching body limit.
    uploads = {
      maxFileBytes = 50 * 1024 * 1024;
      maxFilesPerMessage = 4;
    };

    # The agent-host trusts an identity header the ingress sets, so auth config
    # goes in `annotations`.
    ingress = {
      enable = true;
      host = "chat.example.com";
      className = "nginx";
      annotations = {
        "cert-manager.io/cluster-issuer" = "letsencrypt";
        # An external auth service that injects x-auth-user, the header the
        # agent-host trusts.
        "nginx.ingress.kubernetes.io/auth-url" = "https://auth.example.com/verify";
        "nginx.ingress.kubernetes.io/auth-response-headers" = "x-auth-user,x-auth-email";
      };
      tls = true;
      tlsSecretName = "chat-tls";
    };

    # The router confirms each browser session with the same auth service.
    auth.sessionCheckUrl = "https://auth.example.com/verify";
    # The broker refuses approvals the router hasn't signed.
    auth.userAssertionSecret = "agent-user-assertion-secret";

    # Pre-warms overlay-upper PVCs so a fresh conversation finds common tools built.
    warmStore = {
      enable = true;
      goldenExpr = "nixpkgs#awscli2 nixpkgs#nodejs";
    };

    # The sandbox size menu: the only shapes the UI offers and the agent may
    # request, each rendered with requests == limits.
    sandboxSizes = {
      small = { cpu = "1"; memory = "2Gi"; hint = "A single service, small repos."; };
      # Exactly one preset carries `default = true`.
      medium = { cpu = "2"; memory = "4Gi"; hint = "Builds and test suites."; default = true; };
      large = { cpu = "4"; memory = "16Gi"; hint = "Parallel builds, large test runs."; };
      # Drop the GPU preset on a cluster with no GPU nodes.
      gpu-small = { cpu = "4"; memory = "16Gi"; gpu = 1; hint = "Local model inference."; };
    };
    # The extended resource a preset's `gpu` requests. CDI-based device plugins
    # advertise other names (e.g. "nvidia.com/gpu-all").
    sandboxGpuResource = "nvidia.com/gpu";

    # `replicas` is the agent-host floor the controller scales above, and
    # retentionMaxAgeMs = 0 disables auto-reaping.
    replicas = 2;
    statelessReplicas = 2;
    # Spread and a PDB keep these up through drains.
    availability.maxUnavailable = 1;
    idleSuspendMs = 30 * 60 * 1000;
    sandboxUpdatePolicy = "deferred";
    retentionMaxAgeMs = 0;
    # Session-tab durations (hours) a user can hold the sandbox awake for.
    keepAwake = { choices = [ 6 12 24 48 ]; maxHours = 48; };

    # Cron-style tasks that prompt a conversation; the relay key authenticates
    # the scheduler's calls into the agent-host.
    scheduler = {
      enable = true;
      tickSeconds = 30;
      relayKey = "change-me-or-provide-via-secret";
    };

    # Recurring commands the scheduler runs. An operator task is any derivation's
    # executable; it changes the scheduler image, so build and push that image too.
    systemTasks.broker-health = {
      command = lib.getExe (buildPkgs.writeShellApplication {
        name = "broker-health";
        runtimeInputs = [ buildPkgs.curl ];
        text = ''curl -fsS "$BROKER_URL/healthz" > /dev/null'';
      });
      every = "15m";
      timeout = "1m";
    };

    # On by default; shown so the render check exercises it.
    dbMigrate.enable = true;

    # The one-shot backfill Job (see modules/event-backfill.nix) is enabled here,
    # with the PVC retained as it requires, so the render check exercises it.
    eventBackfill.enable = true;
    conversationController.historyMirror.retainForMigration = true;
    # Sandbox self-access (VS Code continuing its own conversation), so the render check covers it.
    conversationController.selfAccess.enable = true;
    # Sandbox isolation is on by default; `enable = false` hands it to your own policies.
    networkPolicy.enable = true;
    networkPolicy.udpPorts = [ 53 10053 ];
    networkPolicy.tcpPorts = [ 53 10053 ];

    # OpenTelemetry metrics with per-model prices per million tokens.
    observability.otel = {
      enable = true;
      environment = "example";
      env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://otel-collector.observability:4317";
      pricing."us.anthropic.claude-sonnet-4-6" = {
        inputPerMillion = 3.0;
        outputPerMillion = 15.0;
        cachedReadPerMillion = 0.3;
        cachedWritePerMillion = 3.75;
      };
    };

    # The webhooks receiver gets its own host with no auth, since providers sign
    # their requests.
    webhooks.ingress = {
      enable = true;
      host = "scooter.example.com";
      className = "nginx";
      annotations."cert-manager.io/cluster-issuer" = "letsencrypt";
      tlsSecretName = "webhooks-tls";
    };
  };

  # --- Contribs: each integration's own options ---
  contribs = {
    # A provider declared only in Nix: no package, no image change.
    billing = {
      enable = true;
      type = "tokenproxy";
      tokenproxy = {
        url = "https://billing.internal.example.com";
        apiPrefixes = [ "/v1/" ];
        credential = { kind = "header"; headerName = "X-Api-Key"; secret = { name = "billing-token"; key = "api-key"; }; };
      };
      # Reads, plus invoice drafts; refunds never. Anything else is denied.
      permissions = {
        capabilities = {
          "invoices.read" = { description = "Read invoices"; match = [ { method = "GET"; path = "/v1/invoices/**"; } ]; };
          "invoices.draft" = { match = [ { method = "POST"; path = "/v1/invoices"; params.status = "draft"; } ]; };
          "refunds.create" = { match = [ { method = "POST"; path = "/v1/refunds/**"; } ]; };
        };
        profiles.reader.rules."invoices.*" = "allow";
        profile = [ "reader" ];
        rules."refunds.*" = "deny";
      };
    };
    # One in the cluster that trusts the network: plain http, no token, no Secret, reads only.
    inventory = {
      enable = true;
      type = "tokenproxy";
      tokenproxy = { url = "http://inventory.tools.svc.cluster.local:8080"; credential.kind = "none"; readOnly = true; };
    };

    # Opt in: `enable` defaults false, so a deployment names what it ships.
    airflow.enable = true;
    atlassian.enable = true;
    aws.enable = true;
    ask-user.enable = true;
    airtable.enable = true;
    brave.enable = true;
    databricks.enable = true;
    datadog.enable = true;
    duckduckgo.enable = true;
    gcp.enable = true;
    github.enable = true;
    gitlab.enable = true;
    google.enable = true;
    grafana.enable = true;
    imagegen.enable = true;
    jenkins.enable = true;
    kagi.enable = true;
    # Static shares: agents publish bundles the broker serves at /s/<uuid>/.
    shares.enable = true;
    slack.enable = true;
    snowflake.enable = true;
    spinnaker.enable = true;
    # Per-user commit identity: a Settings tab, filled in once by an agent if empty.
    commits.enable = true;
    # Per-user SSH key: a broker-backed ssh-agent in each sandbox, a Settings tab.
    ssh.enable = true;
    # Coachmarks: the agent points at a part of the app.
    tour.enable = true;
    # Agents propose personal skills; the user approves each on a card.
    selfconfig.enable = true;
    # Opens a settings tab as a card in a sealed conversation.
    settings.enable = true;
    # Personal API keys: a Settings tab and a webhooks endpoint.
    apikeys.enable = true;
    # Per-user skill sources, installed into each sandbox; a Settings tab.
    skills.enable = true;
    # Per-user MCP servers, started in each sandbox; a Settings tab.
    mcpservers.enable = true;
    # Kanban boards: a folder shown as a board, its conversations as cards.
    kanban.enable = true;
    # Kubernetes: people approve each write, exec and Secret read.
    k8s = {
      enable = true;
      clusters.home.auth.inCluster.clusterRoles = [ "view" "edit" ];
      clusters.prod.auth.kubeconfig.secret.name = "k8s-prod-kubeconfig";
      # "standard" by default; prod's approvals go to an admin.
      permissions.rules = let admin = { effect = "ask"; ttl = "1h"; approvers = [ "admin@example.com" ]; }; in {
        "prod.write*" = admin;
        "prod.secrets.read" = admin;
        "prod.exec" = admin // { via = [ "mcp" ]; };
      };
    };

    # Datadog provider: proxies /datadog/* -> https://api.<site> with the two keys
    # injected from a Secret in the broker namespace.
    datadog = {
      site = "datadoghq.com";
      apiKeySecret = { name = "datadog-keys"; key = "DATADOG_API_KEY"; };
      appKeySecret = { name = "datadog-keys"; key = "DATADOG_APP_KEY"; };
    };

    # Airtable provider: proxies /airtable/* -> https://api.airtable.com with a
    # personal access token injected, bounded by the PAT's own scopes.
    airtable.tokenSecret = { name = "airtable-token"; key = "AIRTABLE_TOKEN"; };

    # Google provider: proxies /google/<host>/* -> https://<host>.googleapis.com
    # with a service-account token, impersonating `subject` (domain-wide delegation).
    google = {
      serviceAccountSecret.name = "google-service-account";
      subject = "agent@example.com";
    };

    # Google Cloud: the forge proxy injects a service-account token into calls to
    # *.googleapis.com, so gcloud and terraform in the sandbox need no credential.
    gcp = {
      serviceAccountSecret.name = "gcp-service-account";
      project = "my-project";
    };

    # AWS permissions broker: approval-gated STS access per account, with the
    # registry rendered into a ConfigMap whose checksum annotation rolls the pod.
    aws.accounts.readonly-sandbox = {
      account_id = "123456789012";
      broker_role_arn = "arn:aws:iam::123456789012:role/agent-token-broker-base";
      enabled = true;
      description = "Sandbox account for safe read-only exploration (S3, logs).";
      approvers = [ "role:approvers" ];
    };
    aws.accounts.prod-api = {
      account_id = "210987654321";
      broker_role_arn = "arn:aws:iam::210987654321:role/agent-token-broker-base";
      enabled = true;
      description = "Production account for the API service.";
    };
    # "guarded" asks for everything; these rules narrow single accounts.
    aws.permissions.rules = {
      # readonly-sandbox: reads at once, the rest refused.
      "readonly-sandbox.*" = "deny";
      "readonly-sandbox.read" = { effect = "allow"; ttl = "8h"; };
      # prod-api: writes need an approver and last half an hour.
      "prod-*.write" = { effect = "ask"; ttl = "30m"; approvers = [ "role:approvers" ]; };
    };

    # Both search providers: not exclusive, one tool each.
    brave.apiKeySecret = { name = "brave-search-key"; key = "BRAVE_SEARCH_API_KEY"; };
    kagi.apiKeySecret = { name = "kagi-search-key"; key = "KAGI_API_KEY"; };
    # duckduckgo is keyless, so shipping it is the whole config.

    # One OAuth app for Jira and Confluence, injected by the forge proxy.
    atlassian = {
      credentialsSecret.name = "atlassian-oauth";
      cloudId = "00000000-0000-0000-0000-000000000000";
      # Builds /browse/{KEY} links for issues the agent creates.
      siteUrl = "https://example.atlassian.net";
      # /webhooks/jira; the webhooks Secret needs JIRA_WEBHOOK_SECRET, else every delivery 401s.
      jira.webhooksEnabled = true;
      # No OAuth app: auth = "token" with jira/confluence.{siteUrl, tokenSecret},
      # and `email` for Cloud API tokens (see docs/tutorial/contribs.md).
    };

    databricks.workspaces = {
      dev = {
        host = "https://example-dev.cloud.databricks.com";
        # Every app the workspace lists at broker startup.
        apps = [ "*" ];
      };
      prod = {
        host = "https://example-prod.cloud.databricks.com";
        apps = [ "https://example-app-1234.aws.databricksapps.com" ];
      };
      # A service principal on prod's host, reached only as agent-broker databricks-prod-sp/….
      prod-sp = {
        host = "https://example-prod.cloud.databricks.com";
        forge = false;
        # Its personal access token, never refreshed; the others are OAuth.
        auth = "pat";
      };
    };
    # Each conversation's first call to a workspace asks its owner for 4h of access.
    databricks.grantHours = 4;
    # Gate on a session cookie a sign-in helper off the cluster keeps fresh in the
    # `spinnaker-session` Secret (key `cookie`); read-only unless allowWrites.
    spinnaker.gateUrl = "https://spinnaker-gate.example.com";

    snowflake = {
      account = "https://example.snowflakecomputing.com";
      role = "ANALYST";
    };

    # Mounts only when url and token both resolve.
    grafana = {
      url = "https://grafana.example.com";
      tokenSecret = { name = "grafana-token"; key = "GRAFANA_TOKEN"; };
    };

    # Token proxies: `name` has no default, so configure or drop.
    slack.botTokenSecret = { name = "slack-bot-token"; key = "SLACK_BOT_TOKEN"; };
    gitlab.tokenSecret = { name = "gitlab-token"; key = "GITLAB_TOKEN"; };
    # Users link their own GitLab account on Settings → GitLab.
    gitlab.userAuth = {
      enable = true;
      clientId = "0123456789abcdef";
      clientSecretSecret = { name = "gitlab-token"; key = "client-secret"; };
    };
    github = {
      appId = "123456";
      installationId = "7890123";
      owners = [ "my-user" "my-org" ];
      privateKeySecret = { name = "github-app-key"; key = "private-key"; };
      # More connections: a GitHub Enterprise Server on a personal access token, and
      # one more github.com org on its own token.
      profiles.work = {
        host = "ghe.example.com";
        tokenSecret = { name = "ghes-pat"; key = "token"; };
        # Users link their GHES account too, with a pasted PAT (no clientId).
        userAuth.enable = true;
      };
      profiles.oss = { host = "github.com"; owners = [ "my-oss-org" ]; tokenSecret = { name = "oss-pat"; key = "token"; }; };
      # Appended to the agent's comments, so they read apart from the user's.
      commentSignature = "— ExampleBot";
      # Users link their own GitHub account on Settings → GitHub.
      userAuth = {
        enable = true;
        clientId = "Iv23liExample";
        clientSecretSecret = { name = "github-app-key"; key = "client-secret"; };
      };
    };

    # Image generation: Bedrock is IRSA (no secret), Gemini an API key; the default
    # "priority" selector tries Bedrock first whenever the agent does not name a backend.
    imagegen = {
      dailyLimit = 50;
      backends.bedrock = {
        enable = true;
        priority = 100;
        roleArn = "arn:aws:iam::123456789012:role/agent-broker-bedrock";
      };
      backends.gemini = {
        enable = true;
        priority = 50;
        apiKeySecret = { name = "imagegen-gemini"; key = "GEMINI_API_KEY"; };
      };
    };

    # Jenkins behind SSO: read-only unless allowWrites, on a session cookie the
    # deployment keeps signed in off-cluster (Secret jenkins-session, key cookie).
    jenkins.url = "https://jenkins.example.com";

    # Airflow's REST API: reads allowed, writes ask (Secret airflow-token, key token).
    airflow.url = "https://airflow.example.com/team";

    # Kanban: new boards' stages, and when stale cards get reminders.
    kanban = {
      stages = [ "Design" "In progress" "Review" "Done" ];
      staleAfter = 60;
    };
  };
}
