# Changelog

Each release's section becomes its GitHub Release notes. Images keep their
content tags and also gain `vX.Y.Z`; the flake is published to
[FlakeHub](https://flakehub.com/flake/chadac-me/scooter).

## v1.7.0

### Upgrading

- **Workspace confinement is required.** Workspaces now run in a user
  namespace by default, and evaluation fails unless
  `scooter.workspace.runtimeClass` is set (for example `"crun"`, on
  Kubernetes 1.33 or later). To keep the old unconfined posture, set
  `scooter.workspace.userNamespace = false` and
  `scooter.workspace.allowUnconfined = true`. (#1575) A manifest overlay can no
  longer loosen a workspace's confinement: the render re-asserts those fields
  (#1576), and a pod spec that adds privileged settings, capabilities,
  `hostPath` or `hostPort` is refused (#1583).
- **The default namespace is now `scooter`**, not `agent-sandbox`. A deployment
  that never set `scooter.namespace` moves, PVCs included. To stay put, set
  `scooter.namespace = "agent-sandbox"`. (#1619)
- **"sandbox" is renamed to "workspace"** everywhere operators and agents see it
  (#1609, #1611, #1612, #1615, #1617, #1619, #1620, #1645):
  - Nix options: `scooter.sandbox*` becomes `scooter.workspace.*`, for example
    `sandboxImage` becomes `workspace.image`, and `contribs.<name>.sandbox`
    becomes `contribs.<name>.workspace`. The old names still work for this
    release, with an eval warning. (#1612)
  - Images: `agent-sandbox-os` is now `agent-workspace-os` and
    `agent-sandbox-ui` is now `agent-ui`. Mirrors and pull-through caches need
    the new GHCR repositories. `.#sandbox-os-image` and the old
    `scooter.images.*` keys forward for one release. (#1615, #1619)
  - Env vars: `SANDBOX_*` becomes `WORKSPACE_*`. Services still read an old
    name for one release, with a logged warning. (#1619)
  - Mounts: `/etc/agent-sandbox/*` moves to `/etc/scooter/*`, and the
    deployment's `.scooter` directory to `/etc/scooter/deployment`. Workspaces
    keep links at the old paths for one release. (#1617)
  - Agent tools have no aliases: `mcp__sandbox__*` becomes `mcp__workspace__*`,
    and `stop_sandbox`, `restart_sandbox`, `wait_for_sandbox` and
    `show/set_sandbox_resources` become `*_workspace*`. Hooks or skills that
    name the old tools need updating. (#1611)
- **`scooter.auth.userAssertionSecret` is required** with the default
  `auth.enforce = true`. Without it the broker can't prove who approved a
  request, so evaluation fails. (#1579)
- **agent-host authenticates its callers.** The router and
  conversation-controller present a ServiceAccount token, and agent-host now
  refuses requests without one (`scooter.auth.callerAuth`, default `enforce`).
  (#1574, #1584, #1668) The scheduler's `/tasks` API checks agent-host's token
  the same way, and a NetworkPolicy narrows who can reach it. Scheduled-task
  tools may return 401 for a minute while agent-host pods roll. (#1655)
- **The broker refuses to start on a stale permissions file**, so a new deny
  rule is never half-enforced during a rollout. (#1598)
- **Fail-closed permissions**: an `ask` rule whose approvers are only roles
  with no members, and no admin to fill them, is an eval error. A k8s secret
  reveal approval covers only the keys on its card. (#1579)
- **Removed**: the webhooks service's unused `POST /conversations/link` and its
  `RELAY_API_KEY` setting (#1666), and the Approvals sidebar page, whose links
  now open Needs attention (#1648).
- **Migrations**: new tables for user hooks (#1627), bus subscriptions and
  notifications (#1564, #1701), Slack event dedupe (#1689), ACP agents' memory
  files (#1656) and the onboarding tour (#1586, #1591, #1594). New columns record sealed
  conversations (#1566), approval and AWS request summaries (#1606, #1610) and
  MCP server descriptions (#1629).

### Features

- **A notification bus**: jobs, subagents, GitHub, GitLab, Jira, kanban and
  files publish events, and agents `subscribe`, `wait_for_notification` and
  `list_notifications` instead of polling. (#1564, #1569, #1673, #1701)
- **Needs attention**: one page lists the conversations waiting on you, their
  approvals answerable in place, and others' requests you may decide. It
  replaces the Approvals page. Agents can write a task summary for approvers
  who can't see the conversation, and requests raised without one are
  summarized for them. (#1606, #1610, #1613, #1614, #1628, #1648, #1663, #1717)
- **Phones and tablets**: a GitHub-app style layout with a tab bar, Home, Chats
  and Boards, and Scooter installs as an app. (#1679) Navigation moved from the
  header into the sidebar (#1607), and Settings is grouped into headed
  sections, with Users and Roles as separate tabs (#1618, #1623).
- **Onboarding tour**: `/getting-started` opens a private Getting started
  conversation where the agent shows users around, pointing at parts of the
  app with coachmarks. Contribs add their own steps, and `contribs.tour.teams`
  and `contribs.tour.intro` fit it to a deployment. (#1578, #1585, #1586,
  #1589, #1590, #1591, #1592, #1594, #1596)
- **Sealed conversations**: `seal_conversation` makes a conversation private
  for good, once its owner approves. Permission rules can `require` a private,
  untainted or sealed conversation. (#1560, #1566)
- **Agents propose, the user approves**: personal skills and skill sources
  (#1630), MCP servers (#1629) and settings, which open as a card in a sealed
  chat (#1568). Each card shows exactly what Approve installs.
- **Users' own hooks** run after the deployment's, and can never override them.
  (#1627)
- **Wiki**: a new `otterwiki` contrib runs a self-hosted wiki. Agents read and
  write it as the conversation owner with `wiki_*` tools, permission rules
  decide who may write, and `/workspace/wiki` syncs to it. Design docs go to
  `Designs/<YYYY-MM>/`. (#1624, #1625, #1633, #1639, #1690)
- **Extra ACP agents**: `scooter.agent.acpAgents` runs any CLI that serves ACP
  as a provider, picked by model. The new `hermes` contrib adds Hermes Agent
  with a tool allowlist. (#1656, #1712)
- **New contribs**: Snowflake SQL (read-only by default, #1545), Airflow (writes
  ask by default, #1547), and recipe cards with a servings stepper (#1631).
- **Kanban**: move a card to another board (#1684), the sidebar search narrows
  a board's cards (#1640, #1707), and API keys can list boards and file cards
  (#1680), but never pass an approval gate (#1683).
- **Workspace presets** can set CPU and memory requests below their limits.
  (#1674)
- **OOM kills are named**: an agent whose command, background job or whole
  workspace is killed for memory is told so, with the limit and how to scale
  up. (#1657, #1659, #1661)
- **Files**: download a file, or a folder as a zip (#1558), and render UI
  mockups in markdown docs (#1605).
- **Themes**: workspace web services follow the viewer's Scooter theme. (#1549)
- **Questions sit in the thread**: `AskUserQuestion` cards appear at the end of
  the chat, with an "Open question" chip when scrolled away, and
  `ask_checklist` asks for ticks from a long list. (#1559, #1588)
- **Attached images** are saved to `/workspace/uploads` so agents can run tools
  on them. (#1641)
- **Permissions**: cluster-wide Helm release lists have their own k8s
  capability, `secrets.helm.all` (#1548), and contribs can register tokenproxy
  credential sources by name (#1546).
- **Databricks** signs in again when a workspace token expires, and accepts a
  personal access token (`auth = "pat"`). (#1529)
- **PR links** show their state without webhooks. (#1562, #1567)
- `version.json` reports the release for API clients (#1601), and list rows say
  which conversations are one-shots (#1600).
- **Contrib SDK**: contribs can place in-chat cards in the thread and require
  a private, untainted or sealed conversation for them (#1571), name UI anchors
  agents can point at (#1577), and nest a settings tab inside a built-in one
  (#1626).
- **`flakeModules.ci-deploy`**: a deployment's own image-publishing pipeline
  for GitHub Actions and GitLab CI. (#1724)

### Security

- **The broker parses requests the way upstreams do.** It refuses method
  overrides (`X-HTTP-Method-Override`, `_method` and the rest), drops rewrite
  headers and fails GraphQL closed (#1572). Permission globs match
  case-insensitively, and ambiguous repeated params or paths are refused
  (#1573).
- **k8s secret reveals and exec output** stay out of the conversation's
  history. (#1604)
- `/users/by-email` answers only platform services and admins. (#1667)
- Jira webhooks document their secret, log why a delivery is refused, and warn
  when no secret is set. (#1563)

### Bug fixes

- **Messages are no longer lost or run twice.** Queued prompts survive crashes,
  suspends, rollouts and hand-offs (#1556, #1691, #1708), a failed durable write
  re-queues its prompt (#1650), and a prompt runs once, on the model it named
  (#1688, #1692).
- **One host per conversation**: runs, phase writes, the controller's zombie and
  drift repair, and workspace commands are fenced on the host generation they
  started under, so a conversation that moves between pods doesn't get two
  writers. (#1555, #1687, #1693, #1696, #1723)
- **Shared workspaces**: five races between a conversation and its subagents
  are closed. (#1697) Warm-store releases tie to the PVC version they judged,
  and a resumed workspace never starts with its release pending. (#1702,
  #1703)
- **Approvals** answered on a pod that doesn't host the conversation stay
  pending instead of being lost. (#1643)
- **Slack** retries and concurrent first mentions are deduped across webhook
  replicas, and a message that lands while its conversation is being created is
  still delivered. (#1689, #1699, #1719)
- **Scheduled system tasks** no longer start twice when two replicas fire at
  once. (#1698)
- **goose on Bedrock**: a session whose history Bedrock rejects is rebuilt
  instead of staying stuck. (#1603)
- **Claude-path agents** talk to the user in text, not in thinking blocks.
  (#1599, #1646)
- **Titles**: a later `<title>` marker renames the conversation instead of
  showing as text. (#1616)
- **Exec**: a restarting workspace container is waited out instead of failing
  every command (#1647), and a k8s exec that never started says why (#1582).
- **The first prompt** on a cold workspace no longer waits ~25s for skills.
  (#1595)
- **An open question closes** when the agent container is lost, so it isn't
  asked twice. (#1686)
- **PgBouncer** drains with SIGINT, so a pooler roll doesn't drop queries.
  (#1553)
- **A still-streaming message** stays in the replay snapshot, so it renders and
  "Sending…" clears. (#1554)
- **UI**: typing in a long conversation no longer re-renders every message
  (#1593), and phone and folder menus no longer close the picker they open
  (#1552, #1726).
- **GitLab** finds an MR's Jira tickets without depending on the jira contrib,
  in batched queries. (#1709, #1718, #1720, #1722)
- **Dependencies**: nixpkgs is updated. (#1597, #1672)

### Docs, tests and CI

- `INVARIANTS.md` states the rules every PR is judged against, with an advisory
  check per rule. (#1671, #1715, #1716, #1721)
- Test and local k3d clusters run workspaces confined, as production does.
  (#1580)
- CI tests only the touched contribs on a contrib-only change, and contribs
  declare their dependencies in `dependsOn`. (#1608, #1635)
- The release, docs and flake-lock workflows are generated from `nix/ci`.
  (#1725)
- Flake fixes follow a reproduce-first lifecycle, with repro scripts, built-in
  knobs and sharded runs. (#1550, #1561, #1565, #1570, #1694, #1695)
- CI keeps the patched goose cached (#1636, #1711) and leaves more disk for k3d
  (#1669). Other CI and test fixes: #1538, #1621, #1634, #1638, #1644, #1658,
  #1660, #1685, #1700, #1704, #1710, #1713.

## v1.6.0

### Upgrading

- **Make someone admin.** The Admin Area is hidden, and `GET /users` returns
  403, until `scooter.roles.admin.members` lists someone. Only an admin can add
  members in the UI, so the first admin must come from Nix. (#1522)
- **AWS permissions are configured differently.** `contribs.aws.permissions`
  replaces `approval_rules`, `ruleSets` and `auto_approve_read_only` (#1530),
  and capabilities are named per account (`<alias>.read`), so `forAccounts` and
  `accounts.<a>.profile` are retired too (#1536). The render fails on the old
  options and names the rules that replace them. An account alias may no
  longer contain `.`. With FGA off, AWS approver lists are now enforced (#1522).
- **k8s grants are now permission rules.** `clusters.<c>.readOnly`, `approvers`
  and `grants` are retired in favour of `contribs.k8s.permissions`; the render
  says which rules replace them. The `k8s_request_*` and `k8s_grants` tools,
  the k8s grant store and its database are gone, so open k8s grants don't carry
  over. Agents ask with `permissions_request` instead. The Kubernetes audit log
  no longer records who approved; the broker's approval rows still do. (#1533)
- **Migrations**: new tables for role members (#1522) and permission grants
  (#1531), and new columns for web-service activity (#1494) and who wrote a
  scheduled task's prompt (#1479).
- **Resource defaults changed** for control-plane services, from measured
  usage: CPU requests drop on mostly idle services, and conversation-controller,
  agent-broker, byoc-controller and openfga get more. (#1484, #1487)

### Features

- **Provider permissions**: each contrib ships a catalog of capabilities and
  allow/ask/deny profiles, and the broker checks every credentialed request
  against them, on the http-proxy, the forge proxy and MCP tools. Nothing
  changes until a deployment picks a profile. (#1528) Approvals can be scoped
  (a namespace, a Secret, one exact request), offer Allow once, and are listed
  in the Approvals tab (#1531). A rule's `priority` lets a narrow capability
  outrank a broad one (#1535). AWS (#1530, #1532, #1536) and k8s (#1533, #1537)
  use it, and k8s ships narrow restart, scale, ConfigMap and pod-delete
  capabilities.
- **User roles**: `scooter.roles.<name>` declares groups of users that
  approvers and other settings name as `role:<name>`. Admins add members in the
  new Admin Area → Roles. (#1522)
- **GitHub profiles**: more GitHub connections beside the main one, such as a
  GitHub Enterprise Server or another account on github.com (#1526). Users can
  link their own account on each profile (#1527).
- **GitHub comment signature**: with `contribs.github.commentSignature` set,
  comments an agent posts as its user end with that signature, and webhooks
  don't feed the agent its own comments back. (#1500, #1516)
- **Merge-queue CI failures reach the PR's conversation** as soon as the run
  fails. `contribs.github.prNotifications = "all"` also reports every CI
  result and every enqueue. (#1486)
- **PR and MR state on links**: linked PRs show open, draft, merged or closed
  as a git icon in the Linked panel and on kanban cards, kept current by
  webhooks. (#1492, #1493)
- **New contribs**: read-only Jenkins (#1518) and Spinnaker (#1507), both on a
  session cookie.
- **Atlassian API tokens**: `contribs.atlassian.auth = "token"` adds Jira and
  Confluence with a Cloud API token or a Data Center PAT, without an OAuth
  app. (#1509)
- **Databricks** reaches Databricks Apps and serving endpoints, and a workspace
  can be path-only. (#1513)
- **Read-only tokenproxies**: `tokenproxy.readOnly` or `tokenproxy.methods`
  refuses other HTTP methods. (#1510)
- **Token refresh**: the broker can ask the host for a new token when one is
  missing, expiring or refused, then retry once. scooter-local implements the
  host side. (#1515)
- **Stop and restart wait for users**: `stop_sandbox` and `restart_sandbox`
  refuse while someone is using one of the sandbox's web services. (#1494)
- **Going private asks the owner**: `make_conversation_private` raises an
  approval card for the owner instead of acting. (#1480)
- **Warm Paper Dark**, a second built-in theme. (#1514)
- **The 🛴 mark** in the header shows the running version and a link to
  GitHub. (#1523)
- **scooter-local**: `scooter.local.dns.hosts` pins names in the cluster's
  DNS, so `host.k3d.internal` survives a k3s restart. (#1501)
- MCP tools may call their provider's other API hosts (#1525) and absolute URLs
  on their upstream's origin (#1502).

### Bug fixes

- **goose's shell and file tools run in the sandbox again.** Since goose 1.60.2
  (v1.5.1), goose ran them itself, in the agent-host pod. (#1482)
- **goose on Bedrock** no longer gets stuck after the model calls a tool by an
  invalid name. A session that is already stuck still needs a Compact. (#1541)
- **Attachment-only messages** (images or files with no text) no longer send
  Bedrock a blank text block, which broke every later turn in the
  conversation. (#1496)
- **Shell commands**: timed-out and stopped commands are killed in the sandbox
  instead of running on (#1495), and BYOC conversations honour the timeout
  (#1489).
- **New conversations** no longer vanish right after their first send. (#1485)
- **A changed default model** shows without a hard refresh. (#1488)
- **Setup** that stalls on a pod says why and stops retrying. (#1511)
- **Langfuse** groups goose traces by conversation id. (#1483)
- **Scheduled-task prompts** count as the owner's only when the owner wrote
  them. (#1479)
- **GitHub Enterprise Server**: `github_pr_summary` and `github_resolve_thread`
  post GraphQL to `/api/graphql`. (#1517)
- **Forge proxy**: responses aren't gzipped unless the client asks, and a host
  added after the sandbox started tells the agent to restart it instead of
  failing TLS. (#1503)
- **http-proxy** forwards every value of a repeated query parameter. (#1539)
- **scooter-local**: the Nix builder image is pinned, and `local.build` works
  for agent-host under `claude-code`. (#1505)
- **Dependencies**: nixpkgs is updated. (#1491)

### Docs and tests

- An example of a contrib kept in a deployment's own flake, and
  `deploymentModules` in the options reference. (#1504)
- `flake-check` can test vitest tests. (#1540)

## v1.5.1

### Upgrading

- `scooter.sandboxPod.extraEnv` and the sandbox manifest overlay can no longer
  set `GIT_AUTHOR_*` or `GIT_COMMITTER_*`; the render fails if they do. Remove
  them before upgrading, since they override each user's commit identity.
  (#1451)
- The in-cluster Postgres restarts on upgrade, for a few seconds, to load
  `auto_explain`. (#1461)

### Features

- **One-shot conversations**: `POST /conversations` takes
  `"cleanup": "conversation"` (or `scooter_lib`'s `oneshot=True`), so a
  conversation started for one job deletes itself and its storage when its run
  finishes. Deleting a conversation now also drops its event log. (#1454)
- **MCP server catalog**: Settings → MCP servers → Add browses a curated
  catalog and the MCP registry, with one-click add. (#1447)
- **Switch models from the picker**: picking a model in an existing
  conversation takes effect at once, without sending a message. (#1455)
- **API keys file conversations into folders**: `GET /folders` and filing on
  the agent API, so a conversation started by scooter-cli can be a kanban card.
  (#1442)
- **Sidebar and board**: the sidebar's folders sit in one collapsible Folders
  section (#1450), and the kanban card panel can be resized by dragging its
  edge (#1444).
- **Postgres diagnostics**: the in-cluster Postgres logs statements slower than
  `scooter.postgres.slowStatementMs` (default 1000 ms) with their plans, and
  long lock waits, without bind values (#1461, #1470).

### Bug fixes

- **marimo**: the notebook server is pinned to nixpkgs' marimo and allows the
  conversation's origins, so kernels connect again (#1463), and the Agent panel
  reaches the conversation again (#1469).
- **Approvals tab**: the grants panel was always empty because every grants
  call returned 422. (#1446)
- **Stop**: Stop and the setup watchdog now end a run held by hooks waiting on
  an unschedulable sandbox. (#1439)
- **Composer**: Send stays available while drafting mid-run, and Stop shows only
  when the draft is empty (#1448). A run starting or scrolling no longer moves
  the cursor (#1464).
- **Commit identity**: sandbox pods can't carry `GIT_AUTHOR_*`/`GIT_COMMITTER_*`
  that override the user's identity (#1451); tests pin per-user identity
  (#1452).
- **agent-host**: tool output with NUL characters or lone surrogates no longer
  loses the turn (#1468); a revive re-reads the conversation before writing
  (#1467); exec connects that time out are retried after 5s, not 130s (#1453);
  cached web-service routes are served while they refresh (#1457).
- **Sandbox**: `uvx` is available alongside `uv`. (#1445)
- **remote-agent**: the token-entry page only answers a browser on the same
  machine, and a submit needs the nonce from the page it served. (#1471)
- **alb-oidc**: sandbox hosts behind oauth2-proxy can verify sessions when the
  main host uses ALB OIDC. (#1443)
- **Dependencies**: nixpkgs and kubenix are updated, and goose is 1.60.2, which
  drops the compaction countdown itself, so Scooter no longer patches goose.
  (#1476)

### Performance

- Less Postgres load: the orphan reaper runs once a minute (#1458), the router
  caches sandbox labels (#1459), and the broker shares owner lookups (#1460).

### Docs and tests

- The kanban skill tells agents to ask with `AskUserQuestion` so the card shows
  in For you. (#1456)
- Fixed a nightly flake in the settings-appearance e2e test. (#1465)

## v1.5.0

### Features

- **`kubectl` and `helm` in the sandbox**: each `contribs.k8s` cluster is a
  forge-proxy host, so the agent runs `kubectl` and `helm` as they are while
  the broker holds the credentials. Reads go through; writes need a grant and
  Secret reads a Secret grant (#1389, #1390, #1395). `helm list` and `status`
  work without a grant (#1397), and the `k8s_*` tools now follow the same
  policy as `kubectl` (#1427).
- **Grants in the Approvals tab**: active and expired permission grants (k8s
  namespaces, AWS roles, Databricks workspaces) are listed with a countdown,
  and can be ended early. (#1398)
- **Databricks contrib**: `contribs.databricks.workspaces` lets sandboxes use
  the Databricks SDK and CLI as they are, with the broker adding each
  workspace's token (#1418). With `grantHours` set, workspace access is
  approved per workspace as a stored grant. (#1422)
- **API proxies declared in Nix**: `contribs.<name>.type = "tokenproxy"` puts
  an API behind the broker with a token from a Secret, with no Python to write
  (#1437). It also covers plain-`http://` services and APIs that need no
  credential. (#1435)
- **Personal API keys**: the `apikeys` contrib adds Settings → API keys, so
  local agents such as `scooter-cli` reach Scooter with a key instead of a
  browser cookie. (#1440)
- **Session and Approvals tabs on kanban cards**: a card's panel shows its
  sandbox and answers its approvals without opening the chat (#1436, #1438).
- **Diagrams in the files viewer**: Mermaid and Graphviz render, both in
  markdown fences and as `.mmd`/`.dot` files. (#1394)
- **GitHub with a token**: `contribs.github.tokenSecret` uses a token (a PAT,
  say) in place of a GitHub App, and `commitAs` sets the commit author. (#1433)
- **Contribs from outside the repo** can have a sandbox half (#1393), and each
  contrib ships its own command stubs, only when it's enabled. (#1425)
- **scooter-local**:
  - `scooter.images.<name>.local.build` builds an image from your checkout and
    imports it into the cluster, for branches with no published images. (#1434)
  - Secrets filled from host files or commands and kept in sync. (#1430)
  - `dns.forward` sends a domain to its own nameservers, for VPN split DNS.
    (#1419)
  - `SCOOTER_LOCAL_CA_BUNDLE` for TLS-intercepting proxies. (#1417)
  - Docs on VM sizing and on reaching the host's Ollama. (#1399, #1424)
- **Configurable GPU resource name**: `scooter.sandboxGpuResource` for CDI
  device plugins that don't advertise `nvidia.com/gpu`. (#1414)
- **Broker library**: `FileTokenSource` re-reads a token from a mounted file
  (#1400), and `register_provider` takes an explicit `name`. (#1406)

### Bug fixes

- **Adding a forge host no longer breaks running sandboxes**: each new host
  gets its own CA, so sandboxes keep trusting the existing one. (#1404)
- **goose agents no longer stop early** because of goose's compaction
  countdown. (#1396)
- **Linked PRs show on cards and in the sidebar under scooter-local**, which
  now enables webhooks. (#1408)
- **GPU sandboxes on NixOS hosts** see the driver files a CDI plugin mounts.
  (#1428)
- **Image generation**: Gemini images save as JPEG (#1415), and saving works
  with router auth enforced. (#1431)
- **Claude SDK traces name the conversation owner** in Langfuse. (#1388)
- **Faster agent-host restarts**: resuming reads run markers instead of whole
  event logs. (#1387)
- Plus fixes to revoked AWS approval cards (#1391), GitHub Enterprise link
  parsing (#1402), empty credentials (#1405), a stopped k3d load balancer
  (#1416), stub rebuilds after a self-modify (#1426) and a BSD `find` script
  (#1407).

## v1.4.3

### Features

- **EKS clusters**: `contribs.k8s.clusters.<name>.auth.eks` lets the broker
  reach EKS clusters with AWS IAM, optionally through an assumed role. (#1385)
- **GitHub Copilot as a model provider**: goose's `github_copilot` provider
  is documented and tested, with its own `copilot` model-catalog tag and a
  `copilot` provider in the local preset. (#1360)
- **Conversations as ACP agents**: agent-host serves each conversation as an
  Agent Client Protocol agent over a WebSocket (#1376). The marimo contrib
  uses it to put the conversation in the notebook's Agent panel (#1375), and
  `marimo-open` starts a notebook's kernel for marimo-pair with no browser
  open. (#1383)
- **Agents add prompt gates**: `kanban_set_gate` adds, changes and deletes
  prompt gates on the agent's board. Approval gates stay the user's. (#1377)
- **Gemini image backend**: `contribs.imagegen.backends.gemini` generates and
  edits images through the Gemini API. (#1378)
- **Default theme**: `scooter.ui.defaultTheme` picks the theme users land on.
  (#1364)
- **Goose traces name the conversation owner** in their OTel attributes.
  (#1359)
- **scooter-local**: stamps a fixed identity, checks Docker's size and the
  port before starting, and enables kanban. (#1369)

### Bug fixes

- **Review comments on the files viewer are queued while the sandbox is
  asleep** and sent once it wakes, instead of failing. (#1374)
- **Subagents**: a preempted turn no longer counts as finished, and
  `send_to_subagent` returns at once. (#1384)
- **New conversations**: an unsent one shows in the sidebar and header
  (#1382), and one started in a folder is filed before its first run.
  (#1362)
- **agent-host no longer resumes a run it is still executing** as dangling,
  which added a stray reply. (#1372)
- **An interrupted Claude turn ends as cancelled**, not a stream error.
  (#1373)
- **A failed web-service WebSocket upgrade is answered with a 502.** (#1381)
- **contrib-api serves the anonymous single user** when auth isn't enforced,
  so Boards and shares work under scooter-local. (#1366)

## v1.4.2

### Features

- **Run Scooter on one machine**: `nix run .#local -- up` brings up a k3d
  cluster, deploys Scooter from the published images and prints
  `http://localhost:8080`. It needs only Nix and Docker. (#1335)
- **Atlassian contrib**: `contribs.atlassian` puts one Atlassian OAuth app
  behind the forge proxy for Jira and Confluence, so agents use plain `curl`
  without holding a token (#1351, #1353). It adds Confluence tools, page
  auto-linking and a Confluence chip. (#1354)
- **Kanban prompt gates**: a gate can ask the card's agent to do something
  and answer whether it passed, with a note on the card. Prompt gates replace
  command gates, and existing command gates are migrated. (#1347)
- **Custom conversation retention**: a folder's retention menu takes any
  lifetime in hours, days or weeks, and its Default item shows the actual
  default. (#1338)
- **Merge blockers named**: `github_pr_summary` and `gitlab_mr_summary` say
  what holds a merge, which rules require it and who can clear it. The agent
  can resolve threads that have been answered. (#1349, #1350)
- **Docs**: a sample opens in a full-viewport view, and `samples/#<demo>`
  links straight to it. (#1356)

### Bug fixes

- **Slack writes work again**: the read-only forge policy applies only to
  `files.slack.com` and no longer blocks `slack.com/api`. (#1348)
- **Forge proxy**: paths with `.` or `..` segments, including encoded ones,
  never match a scoped API prefix or repo, so they get no token. (#1352)
- **Long conversations keep updating** after older history is paged in.
  (#1355)
- **The ui nginx drains gracefully on pod stop** instead of cutting open
  streams. (#1357)
- **The conversation controller waits a full window** before it scales
  agent-host down. (#1295)
- **The broker grants FGA tuples with `on_duplicate=ignore`**, which stops an
  OpenFGA error on every start. (#1345)
- **e2e**: cold-sandbox waits for the warm-up run to end before suspending.
  (#1344)

## v1.4.1

### Features

- **Kanban "For you".** The board header's For you narrows the lanes to what
  waits on the user: approval gates agents asked for, agents waiting on an
  answer, and linked PRs/MRs on cards short of the last stage. (#1314)
- **Kanban fits phones better**: the board header (#1313) and the card panel's
  tabs and nav (#1316) each fit on one row.
- **Code blocks in the thread are syntax-highlighted**, colouring as they
  stream. (#1329)
- **Shell and tool cards start folded**, with the command named in the header,
  and Ctrl-F still finds text inside them. (#1330)
- **Web services run as the agent, with its environment**, so the web terminal,
  Jupyter, marimo and VS Code reach the forge proxy, the SSH agent and cloud
  credentials, and keep their state across pod rebuilds. (#1331)

### Bug fixes

- **Releases hold app pods until their migrations are applied**, so readers no
  longer hit missing tables during a rollout. (#1326)
- **Stateless Deployments have PodDisruptionBudgets and topology spread**, so a
  node drain no longer evicts every agent-host replica at once. (#1320)
- **Cold starts**: tool calls wait out a cold start on one shared pod wait
  instead of failing after 90s (#1322), and a run isn't retried once its
  sandbox's pod wait has failed (#1323).
- **Sandbox exec retries a 5xx upgrade**, and logs a 404 (pod gone) at info.
  (#1318)
- **The broker stays healthy**: TokenReview runs off the event loop with a
  timeout (#1327), and http-proxy upstream timeouts and transport errors return
  504 and 502 instead of a bare 500 (#1319).
- **Each Slack thread gets its own link**, not one per channel. (#1332)
- **Quieter logs**: goose's `$/cancel_request` is dropped before the ACP SDK
  (#1324), a requested goose stop logs at info (#1321), an unset GCP key logs at
  info (#1317), and a link agent-host rejects is now logged (#1333).
- **The warm-store controller drops the legacy pool-state PVC sweep.** (#1315)

## v1.4.0

### Features

- **Kanban stage gates.** A board's stages can require the user's approval or a
  passing command (e.g. the tests) before an agent moves its card on. When the
  user moves a card past a command gate, the board offers to have the agent run
  it. (#1297, #1303)
- **Board skills.** Under Edit board, a board's skills (conventions, release
  steps) are given to every conversation filed on it. (#1282)
- **Kanban is easier to use**: click anywhere on a card to open its chat
  (#1296), and the board fits phone screens (#1280).
- **Review a web app beside the chat.** The new web-review contrib frames the
  conversation next to the app under review, and notes pinned on the app wake
  the agent. (#1262)
- **JupyterLab with the chat in its sidebar**, an opt-in contrib driven through
  jupyter-mcp-server, so the agent's edits reach the open tab live. (#1309)
- **Sessions.** Sandbox services can start child conversations: each VS Code
  chat gets its own (#1268, #1270), and the web can start sessions and switch
  chats beside marimo (#1292). The "<app> + chat" page is shared as
  `webServices.<name>.chatPage` (#1308), and `/chat/<id>` has a compact density
  for narrow panes (#1311).
- **Videos play inline in the chat**, through a new `show_video` tool. (#1258)
- **Custom themes** from `scooter.ui.themes`, saved per account. (#1307)
- **Attachments reach the agent.** Uploads in GitHub, GitLab and Jira bodies
  and comments are forwarded as refs the agent can fetch (#1281, #1284), and
  Slack lists any file it couldn't forward (#1274).
- **GitLab MR pipeline results and state changes** reach the linked
  conversation. (#1265)
- **Conversations reopen faster.** The event stream resumes from the client's
  cursor instead of replaying the whole log (#1260, #1261), and conversations
  are cached in IndexedDB and painted while they sync (#1264).
- **See why a private conversation is tainted, and clear it.** (#1275)
- **Agents can grow their `/workspace` volume** with `expand_workspace`, online
  and without a restart. (#1290)
- **Open tabs are told when a new UI build is deployed.** (#1283)
- **Agents reply to and resolve files-viewer review threads** with
  `scooter-files`. (#1287)
- **A compact Session tab**: one-line sandbox status and resources, one-row
  services, and an Add service form that asks Scooter to build it. (#1299,
  #1304)
- **A Samples page** in the docs, with the scooter-demos videos. (#1300)

### Bug fixes

- **Webhooks answer forges before delivering**, ignore Scooter's own GitLab
  notes (#1263), and keep serving deliveries until the ingress drops the pod
  (#1291).
- **A pending choice card stays answerable after its pod moves.** (#1305)
- **BYOC sessions are offered the sandbox's MCP servers.** (#1310)
- **The taint check** no longer taints a conversation for going private, only
  for steering by someone other than the owner (#1272), and counts the user's
  linked forge accounts as theirs (#1273).
- **An agent writing `<title>` in prose no longer silences its replies.**
  (#1277)
- **The idle sweep can't suspend a conversation mid-turn**, and expected resume
  refusals are quiet. (#1289)
- **VS Code chat opens on the Scooter agent**, not Local. (#1266)
- **The Session tab's resources, size picker, restart and stop are back.**
  (#1294)
- **Settings → Hooks works**: `/user-hooks` and `/sandbox-sizes` are proxied to
  the agent-host. (#1306)
- **PRs and issues created with `gh` are linked with their title.** (#1285)
- **The Subagents panel's Stop ends and removes the child.** (#1278)
- **A chat no longer steals focus** from another frame or window. (#1267)
- **Sidebar**: titles truncate (#1279), the scroll position survives switching
  conversations (#1286), and the hover + is gone (#1302).
- **web-review screenshots no longer hang** on lazy-loaded videos. (#1301)
- **Flaky e2e tests fixed.** (#1271, #1288)

## v1.3.0

### Features

- **Kubernetes tools.** The new `contrib/k8s` gives agents `k8s_*` tools for
  one or more clusters. Reads answer at once; writes, exec and Secret reads wait
  for a human's approval in the conversation. The broker holds the credentials,
  so the sandbox gets no kubeconfig. (#1210)
- **Kubernetes writes can run as an impersonated user**, with the conversation
  and approver as audit extras, so the broker's ServiceAccount can stay on
  `view`. (#1225)
- **Math in chat.** The opt-in `contrib/math` renders TeX with KaTeX: `$$…$$`
  and `\(…\)` inline, `$$` blocks, `\[…\]` and `math` fences as display math. A
  single `$` stays literal. It is built on a new `ui.markdownSyntax` seam that
  lets a contrib add remark plugins. (#1220, #1223)
- **Linked PRs, MRs and issues show their number.** GitHub links read
  `#12 <title>`, GitLab MRs `!12`. Contribs draw their own links through a new
  `ui.linkView`. (#1236, #1244)
- **Conversations start without waiting for the sandbox.** The first prompt,
  uploads and the conversation itself no longer wait for a cold sandbox pod.
  (#1230, #1232, #1243)
- **Kanban boards load faster and update live.** Each lane loads its 50 most
  recently active cards in one read, and more as it scrolls; changes are pushed
  to open boards instead of polled. A board's cards are read in one join, and
  each request shares one database session. (#1208, #1221, #1251)
- **Edit board saves in one go.** Stages and tags are edited as a draft and
  saved in one request; leaving with unsaved edits asks first. (#1213, #1214)
- **Contribs can push changes to a user's open tabs**, instead of polling.
  (#1212)
- **Broker providers can read conversations and their folders** from the
  `agent_host` database directly. (#1224)
- **`scooter.agent.command` runs a custom ACP agent** in place of goose, and
  `E2E_AGENT_BIN` swaps the fake backend's agent in e2e tests. (#1235, #1231)
- **Faster agent-host and database reads.** A conversation is hydrated with
  single-row reads, hot paths stop reading whole event logs, unchanged users
  aren't rewritten on every request, `resource_links` is indexed by
  conversation, and `db-migrate` checks a copied table by its keys. (#1226,
  #1238, #1240, #1242, #1241)
- **Kanban setup is documented**, with a troubleshooting table. (#1237)
- **CI:** a PR labelled `e2e-target` runs only its new e2e-full tests (#1228);
  the merge queue fails fast on the first red required job (#1216); more jobs
  run on the faster onprem runners (#1219, #1222, #1227).

### Bug fixes

- **Interrupted turns resume.** A turn cut off by a lost agent container gets a
  follow-up prompt to continue (#1215), a brief BYOC socket drop no longer fails
  in-flight runs (#1218), and the startup resume scan backs off while Postgres
  is unavailable instead of skipping conversations (#1211).
- **Approval cards whose request is gone are dropped** instead of showing admin
  wording. (#1209)
- **Every CI re-run's result reaches the agent**, including a re-run that turns
  green. (#1229)
- **Refused or failed broker tool calls are reported as MCP errors**, not
  successes. (#1234)
- **Postgres is sized to its 1Gi limit**, and PgBouncer runs on the Postgres
  node so pooled queries don't cross sites twice. (#1239, #1249)
- **A kanban board reopens its card's chat on reload** from `?thread=`. (#1250)
- **The header's sandbox status pill is gone**; the Sandbox tab shows the same
  state. (#1247)
- **The VS Code web service no longer crash-loops**: code-server runs on
  nixpkgs' node. (#1253)
- **uv in the sandbox no longer copies a project into the Nix store.** uv-nix is
  bumped to 0.13.7-nix.4. (#1252)
- **agent-host shuts down cleanly**, ending open SSE streams instead of cutting
  them. (#1256)
- **The fast stack reports a fake sandbox as ready** instead of "starting"
  forever. (#1233)
- **Flaky tests fixed:** kanban e2e boards are cleaned up (#1246), the second
  e2e dev server has its own Vite cache (#1248), and scheduler tests wait on
  run state instead of sleeping (#1255).

## v1.2.0

### Features

- **Kanban boards.** `/boards` shows a board's conversations as cards in
  columns, with the open card's chat beside the board. (#1150)
- **Boards and their stages are locked folders.** Kanban makes each board a
  locked folder and each stage a locked folder inside it, so a card's stage is
  the folder its conversation is filed in, and the sidebar shows the stages.
  (#1152, #1158)
- **Cards can be blocked by other cards.** A blocked card's agent can work in
  its stage, but can't move the card on until every blocker reaches the board's
  last stage. (#1171)
- **Tags on cards**, defined per board with a name, color and order in the
  board's edit mode. (#1170)
- **A New conversation tile at the top of each stage** opens a draft filed in
  that stage. (#1169)
- **Agents can add cards to a board and list its cards.** `handoff_spawn` takes
  a folder to file the new conversation in. (#1172)
- **A Details tab for the open card** shows and edits its stage, note,
  priority, tags, description and blockers. (#1178)
- **Contrib views.** A contrib can add its own view of conversations beside the
  chat, picked from a switcher in the header. (#1147)
- **Markdown and conversation links in the contrib SDK.** (#1179)
- **`echo`, a minimal contrib view at `/echo`**, as a reference for each
  contrib surface. (#1151)
- **Nested folders, static folders and folder lifetimes.** Folders nest up to
  3 deep; Starred and contrib-declared folders can't be renamed, moved or
  deleted; a folder can keep its idle conversations forever, 1 day, 1 week or
  30 days. (#1148)
- **The right panel updates live.** Session, Shares and linked resources come
  over one state stream per conversation instead of each tab polling. (#1133)
- **Long-idle sandboxes give back their volumes.** A sandbox suspended for 7
  days (`sandboxRetentionSeconds`) has its volumes deleted; the conversation
  and its history stay. (#1149)
- **The agent hears when its PR starts to conflict.** (#1180)
- **The agent is told why a command never started** when its sandbox pod isn't
  Ready: a volume that won't attach, an unbound PVC, a stuck image pull.
  (#1153)
- **HTML files preview in the files viewer**, in a sandboxed frame. (#1156)
- **Relayed approvers need a router user assertion.** An approver service
  account can no longer name any user as the approver. Off unless
  `scooter.auth.userAssertionSecret` is set. (#1168)
- **Hidden per-conversation variables for contribs**, kept in the webhooks
  database where neither the agent nor the UI reads them. (#1181)
- **Shared approvals for contribs.** `scooter_broker_lib.approvals` gives an
  approval contrib its request table, routes, expiry and card raising, and
  `scooter.approvals.<name>` is derived. (#1194)
- **Handoff and commit approvals use it**, so their cards work until decided or
  expired, however long ago the run ended. (#1203)
- **PgBouncer in front of the in-cluster Postgres**
  (`scooter.postgres.pooler`), on by default, so rolling deploys stay under
  `max_connections`. (#1199)

### Bug fixes

- **Sandbox updates wait for the pod to restart.** After a rollout, a running
  sandbox is no longer restarted mid-session to adopt the new template; set
  `sandboxUpdatePolicy = "immediate"` for the old behavior. (#1184)
- **The overlay Nix store is garbage-collected**, so sandbox volumes stop
  filling up, and each pass spends its budget only on paths in the upper layer.
  (#1188, #1204)
- **Sandboxes run Nix 2.35**, so flake evals stop copying the source tree into
  the store each time. (#1189)
- **`uv` is in the image and pinned to its nixpkgs**, so the first PyPI MCP
  server no longer builds it or downloads nixpkgs. (#1185, #1186)
- **Approval cards work after their run ends.** (#1193)
- **No stray Allow/Deny buttons on tool cards in the chat.** (#1196)
- **The sidebar "!" clears when a question is answered**, even after a failed
  database write. (#1197)
- **Postgres stops running out of connections.** `max_connections` is raised,
  agent-host shares one pool and the Python pools are smaller. (#1195, #1198)
- **The agent hears why a sandbox pod isn't Ready**, and `restart_sandbox` says
  more than "the wait gave up". (#1182)
- **A suspended conversation's sandbox isn't resumed by a cleanup timer.**
  (#1145)
- **Waiting for a sandbox restart finds its pod.** (#1142)
- **Writing a file into a new directory works**, and ACP error logs are
  redacted. (#1146)
- **A conversation's first sandbox no longer gets a "sandbox was deleted"
  note.** (#1155)
- **An errored BYOC run no longer gets handed off again.** (#1187)
- **A superseded AWS request withdraws its approval card.** (#1143)
- **Kanban:** the agent's status updates reach its card (#1157), it is asked
  for a status every run and after the user moves its card (#1162), and boards
  can be created without extra config (#1154).
- **Handoffs reach the owner's private conversations only from ones the owner
  wrote entirely**, and start on the default model. (#1159, #1167)
- **Folders:** a folder's count stays visible after reordering (#1144), and a
  drop lands where it was dropped (#1163).
- **The header's conversation actions fold into a menu on phones.** (#1190)
- **Share files are served with a CSP sandbox** (#1164), and zip and
  multi-file shares are disabled until they work behind the login proxy
  (#1173).
- **BYOC:** a device keeps its session id across a controller restart (#1141),
  the ingress serves only the container's routes (#1165), and Settings lists
  and revokes devices again (#1166).
- **`flake.lock` bumps regenerate the darwin stubs too.** (#1191)
- **An orphaned ephemeral Postgres is stopped on the next start.** (#1183)
- **CI:** a failing nixosTest leg fails the `nixos` gate (#1205), and flaky
  tests are fixed (#1160, #1161, #1202).

## v1.1.0

### Features

- **MCP servers from Settings.** Users can list npm, PyPI and nixpkgs MCP
  servers in Settings; each of their sandboxes starts them and offers their
  tools to the agent. (#1121)
- **The Session tab lists the conversation's MCP servers**, with whether each
  is running and the tool prefix it reaches the agent under. (#1132)
- **Skill providers.** A deployment or contrib can hand conversations skills at
  runtime, from a script run in the sandbox before each agent run. (#1119)
- **Sandbox skills and skill sources.** The new `contrib/skills` adds the
  `scooter-skills` CLI: the agent can write its own skills under
  `~/.scooter/skills/`, or install them from sources. (#1118)
- **Handoffs.** The agent can hand a task to a new conversation, search and
  read past shared conversations, and move files between sandboxes. (#1123)
- **The agent can recall its user's private conversations too**, when it is
  working in one of that user's private conversations. (#1124)
- **A narrow route for services to start conversations.** The broker can open a
  conversation for the source conversation's owner without the power to act as
  any user. (#1122)
- **Docker and k3d in the sandbox.** `contrib/docker` runs a nested dockerd, so
  the agent can build images, run containers and bring up a local Kubernetes
  cluster. (#1126)
- **Sidebar folders.** Conversations can be filed in folders, and Starred is a
  built-in folder every user has. (#1125)
- **Folder icons and new conversations in a folder.** A folder can show a
  Lucide icon, a new conversation can start inside a folder, and the headers
  are tidier. (#1136)
- **Folders can be reordered**, by drag or with Move up / Move down in a
  folder's menu. Starred always stays first. (#1138)
- **The agent hears when its AWS approval card is answered**, so it no longer
  has to poll, and wakes up if it had ended its turn. (#1115)
- **Personal credentials stay out of tainted private conversations.** A private
  conversation that holds text someone else wrote (a webhook event, a message
  from while it was shared, a subagent's parent prompt) no longer gets the
  owner's forge token or SSH key. (#1114)
- **CI's k3d bring-up is faster**: `nixpkgs#` is pinned, and the deps build
  overlaps with starting the cluster. (#1120)
- **The nightly CI run is dispatched by a Scooter scheduled task**, since
  GitHub's cron fired hours late or not at all. (#1131)

### Bug fixes

- **Deleted conversations stay deleted.** A metadata backfill could put one
  back from a replica's stale file store. (#1110)
- **Fake-agent replies to `~call`, `~model` and `~images` get a title**, so they
  no longer trigger a second reply that made tests flaky. (#1111)
- **Links, approval cards and the resource map are served to services only.**
  With auth enforced, those routes now need a service token. (#1112)
- **A prompt to a suspended conversation is saved before its sandbox revives**,
  so it shows on reload and isn't lost if the host exits during a cold start.
  (#1113)
- **A message sent while a run is starting no longer cancels it**; it waits for
  the run's prompt to be sent first. (#1128)
- **Small PyPI MCP servers use far less memory.** uv-nix 0.13.7-nix.2 builds
  only the libraries a venv can use; `mcp-server-fetch` drops from 3.2 GB to
  about 690 MB. (#1135)
- **Conversations start without waiting for the sandbox.** The agent session
  starts at once, and the sandbox's MCP servers join on a later run when the
  pod was still starting. (#1137)

## v1.0.3

### Features

- **Slack threads hear when the agent is waiting.** When a conversation started
  from Slack asks a question or needs an approval, the question and its options
  are posted to the thread with an "Answer in Scooter" link. (#1095)
- **Pending questions can be answered from Slack.** A question one click can
  answer (a single, single-pick question or a plain approval) gets a button per
  answer in the thread. Only the conversation's owner can answer. (#1098)
- **The right panel has two tabs.** "Sandbox" becomes "Session", which stacks
  Services, Subagents and each contrib panel as collapsible sections, next to
  Approvals. (#1102)
- **CI's fast checks run as three parallel jobs**, so they take less time per
  PR. (#1096)
- **CI no longer re-runs on `main`.** The merge queue already tested the commit;
  the `main` badge now shows that run's verdict. (#1100)
- **CI's Nix matrix jobs share the work with on-prem runners**, alternating
  entries with ubuntu-latest. (#1104)

### Bug fixes

- **CI results reach PRs opened from a fork.** CI-failed and green-again
  notices now reach the conversation behind a fork PR. (#1099)
- **A conversation's fenced pod stops all of its runs.** When a pod loses the
  right to write a conversation, every bridge it had wired to it stops, not just
  the current one. (#1091)
- **Idle subagents no longer take down their parent's sandbox.** The
  controller stopped reading a suspended subagent's shared sandbox as a zombie,
  and a parent whose subagents are all suspended can now idle-suspend. (#1097)
- **`scooter-rebuild switch` keeps the sandbox's container config.** The
  terminal, sshd, the overlay store and the warm-store units survive a rebuild.
  (#1101)
- **The agent hears when its PR drops out of the merge queue**, with GitHub's
  reason and what to do next. (#1103)
- **A slow sandbox start no longer leaves an invisible run.** Setup has its own
  5-minute budget, and a run ended during setup never sends its prompt. (#1089)
- **`view_scheduled_task` shows the whole prompt**, so a long prompt can be
  edited without losing its hidden part. (#1105)
- **CI comments appear on fork PRs.** They are now posted by chadac-bot. (#1106)
- **A new sandbox is Ready only once its PATH works**, so an early command no
  longer fails with `command not found`. (#1087)
- **Pending questions reach the Slack thread.** The broker routed the
  question notice to Slack's API and it 404'd, and webhooks calls to the
  agent-host had no token, so answer buttons refused every click. (#1108)
- **Older Slack conversations get their questions too.** A conversation with
  no stored Slack link now finds its thread from the webhooks mapping. (#1109)

## v1.0.2

### Features

- **The agent can check and narrow its own conversation.** New
  `conversation_status` and `make_conversation_private` tools. Going private
  is one-way; only the owner can share a conversation again. (#1058)
- **Bedrock image models are configurable in Nix.** The model list and region
  are options on `contribs.imagegen.backends.bedrock`. The default moves from
  the deprecated Titan v2 to Stable Image Core in us-west-2. (#1090)
- **Release PRs are tested in the merge queue.** A PR that changes only
  `VERSION` and `CHANGELOG.md` runs no checks of its own, so it can be queued
  once approved. In the queue it runs everything, including e2e-full and the
  heavy nixosTests, and must pass all of it. (#1092)

### Bug fixes

- **GitLab notes reach their conversation.** Notes on an MR or issue that was
  linked by URL were dropped when they had no @mention. (#1088)
- **Tool-result images show on collapsed tool cards**, such as a screenshot
  from `view_image`. (#1086)

## v1.0.1

### Features

- **Sandbox-declared MCP servers reach the agent.** A server declared under
  `mcpServers.<name>` in the sandbox config is now offered to the agent.
  (#1078)

### Bug fixes

- **The flake now publishes to FlakeHub.** v1.0.0 never got there: FlakeHub
  evaluates every system, and the aarch64-darwin outputs failed. The darwin
  nix-stubs lock and code-server release are added, outputs that only exist on
  Linux (the sandbox image, manifests, claude-code) are left out on darwin, and
  CI runs the same all-systems evaluation on every PR. (#1084)
- **`github_comment` posts where the agent means.** In a conversation linked to
  several PRs or issues, it takes a `target` and refuses to guess without one,
  instead of always posting on the oldest link. (#1085)

## v1.0.0

The first tagged release. Scooter has been running in production-shaped
deployments for a while; from here on, each release lists what changed since
the one before it.

What's in it:

- **Conversations** with agents that run outside their sandbox (goose, or
  bring-your-own Claude), with suspend/resume, history restore and
  multi-replica agent-hosts.
- **Sandboxes** that are full NixOS systems the agent can reconfigure, with
  web services (VS Code, marimo, a terminal, a files viewer) proxied to the
  user behind auth.
- **The broker**, which holds every credential and gates outside access
  through an auditable permission system, including a forge proxy for GitHub,
  GitLab and Google Cloud.
- **Integrations** as opt-in contribs: GitHub, GitLab, Slack, Jira, AWS, GCP,
  Grafana, web search, image generation and more.
- **Webhooks and a scheduler** that route forge, chat and issue-tracker events
  to the right conversation and run recurring tasks.
- **Declarative configuration** through the `scooter.*` module options,
  rendered to Kubernetes manifests with kubenix.
