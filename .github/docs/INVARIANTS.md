# Invariants

The architectural rules every change to this repo is judged against. Each holds on
**every PR**, whatever files it touches: a rule about who writes `host_pod` can be
broken from a Nix module as easily as from the router, so nothing here is scoped to
a path.

A PR is judged by the copy of this file at its **base** commit, as `ci-gates.yml` is.
A PR cannot delete the rule it breaks; it can only propose the change, and the next PR
is judged by it. `CODEOWNERS` routes this file to the owner.

## How to read a rule

Each rule has the same shape, so a human and the checker read the same thing:

- **Context:** files the evaluator always sees in full beside the diff, because a
  violation of this rule usually shows only against them. Optional, short.
- **Enforced by:** `judgement` (a Claude evaluation of the diff against the rule's
  text by `scripts/invariants-check.mjs`, `just check-invariants`), `script` (a
  deterministic check under `scripts/`, run by `just ci-repo` or the CI plan), or
  `both`. A rule that admits a grep gets a grep; judgement is for the rest.
- **Why.** The failure the rule prevents. A rule nobody can explain gets removed.
- **Violates** / **Does not violate:** examples. They do most of the work of making
  the evaluation consistent, so every rule has both.

A PR with a good reason to break a rule once says so in its body, and the record shows
what was overridden and why:

```
invariants-waive: INV-3 the migration backfills host_pod once; the router is paused
```

Adding a rule is one section here, in this shape, plus a pass and a violation fixture
in `scripts/invariants-fixtures/` (`just check-invariants-fixtures` judges them).
Numbers are stable identifiers (waiver lines name them); a removed rule's number is not reused.

---

## Meta

## INV-0 · A change is judged by the rules of its base

**Context:** `.github/ci-gates.yml`, `scripts/ci-report.mjs`
**Enforced by:** script (`ci-summary` reads these files from the base commit)

`ci-gates.yml`, `ci-report.mjs` and this file are read from the PR's base commit, never
from the PR. A PR cannot loosen, skip or redefine the checks it is judged by; a change
to them takes effect for the PRs that come after it.

**Why.** A gate the change under test can edit is not a gate.

**Violates:** a workflow step that reads `ci-gates.yml` from the PR's head; a checker
that takes its rule list from the diff it is judging; a check whose "skip" is a label
or body line the PR author controls, unless the gate declares that label.
**Does not violate:** a PR that changes `ci-gates.yml` for future PRs; an opt-in
label the gate itself declares (`when_labelled`); the waiver line above, which is
recorded and reported rather than silently honoured.

## Ownership and placement

## INV-1 · Ownership is assigned, never claimed

**Context:** `services/conversation-router/assign.go`,
`services/conversation-controller/conversation_controller/reconcile.py`,
`services/agent-host/src/session/ownershipGuard.ts`
**Enforced by:** judgement

Only the conversation-router (first route) and the conversation-controller
(reassignment) write a conversation's `host_pod` / `host_generation`. An agent-host
*observes* its assignment and acts on it; it never claims, keeps, extends or hands over
one, not even to recover from a reassignment it disagrees with.

**Why.** The row is the single fence for the durable log (INV-2). Two writers to it
means two pods can both believe they own a conversation and both append.

**Violates:** an agent-host `UPDATE conversations SET host_pod = …`; an agent-host
retrying an append under a newer generation it was not assigned; a "self-heal" that
re-adopts a conversation the controller moved away; a new service granted the SQL role
that can write those columns.
**Does not violate:** the agent-host caching the row and refusing to write when the
cache says it is not the owner (`ownershipGuard.ts`); the controller moving a
conversation off a pod that is gone.

## INV-2 · The conversations row is the fence

**Context:** `services/agent-host/src/session/eventStore.ts`,
`services/conversation-controller/conversation_controller/leader.py`
**Enforced by:** judgement

Every write to a conversation's durable log is fenced by `host_pod` +
`host_generation` *inside the statement* (`AppendFence`). Caches on the router and the
agent-host are pre-filters, never the authority; the controller's leader Lease is for
convenience, not correctness.

**Why.** A check-then-write across two statements has a window in which the
controller can reassign; only the row itself can refuse the stale writer atomically.

**Violates:** an append that checks ownership in a separate `SELECT` and then writes
unfenced; a new table of per-conversation state written without the fence; code that
trusts the router's cache or the Lease as the answer to "am I the owner".
**Does not violate:** reads; a cache that declines a write early and lets the fenced
statement be the final word; a write to state that is not per-conversation.

## INV-3 · A subagent shares its parent's workspace and identity

**Context:** `services/conversation-router/subagent.go`,
`services/conversation-router/selfaccess.go`,
`services/conversation-controller/conversation_controller/reconcile.py`
**Enforced by:** judgement

A subagent's `sandbox_ref`, owner, visibility and model come from the parent's row,
never from the request, and it never gets a workspace of its own. Which agent-host pod
runs it is *not* part of the rule: the controller co-locates it with the parent for
convenience, and a change that runs it elsewhere is fine as long as the workspace and
identity still come from the parent.

**Why.** A subagent is the parent's work split up; a second workspace or a different
owner would make it a second conversation with the parent's access.

**Violates:** a spawn request whose body sets the subagent's owner, visibility or
workspace; a subagent provisioned its own `Sandbox`; a subagent that outlives its parent's
ownership of the workspace.
**Does not violate:** scheduling a subagent on another agent-host pod; a subagent on a
different model when the parent's row allows it.

## Identity and trust

## INV-4 · Identity comes from the proven channel, never from the request

**Context:** `services/conversation-router/trustedcaller.go`,
`services/conversation-router/ownedread.go`,
`services/conversation-router/userassertion.go`
**Enforced by:** judgement

The user is who the ingress identity header or a TokenReview-verified caller says. A
body `owner` is honoured only for a trusted in-cluster service, and the trust check
fails closed. The owner and visibility of a derived conversation (a handoff, a
scheduled run, a webhook spawn) come from the source row, not from the request that
creates it.

**Why.** Anything a client can put in a request, a client can forge; the header and
the token are the only facts the platform established itself.

**Violates:** reading `owner`, `user` or `visibility` from a request body on a route
an unverified caller can reach; a new ingress path that does not strip or set the
identity headers; deriving a conversation's owner from a parameter rather than the
source row.
**Does not violate:** a trusted service (TokenReview-verified, allowlisted) asserting
a user on the user's behalf; a user renaming or sharing their own conversation.

## INV-5 · Everything inside a workspace is untrusted

**Context:** `services/conversation-router/selfaccess.go`,
`services/conversation-router/workspacedirect.go`, `modules/network-policy.nix`
**Enforced by:** judgement

A workspace pod reaches only the self-access listener's minimum (`selfRoutes`), and
nothing else of the control plane. It cannot stop, rename or re-own its conversation,
read another's, approve its own tool requests or set the user; identity headers are
stripped from anything it sends. The NetworkPolicy admits workspace pods to that port
alone.

**Why.** The workspace runs whatever the agent and the code it fetched decide to run.
Its only identity is a projected ServiceAccount token, and anything in the pod holds
it.

**Violates:** a new route on the self-access listener that changes ownership,
visibility, permissions or another conversation; serving self-access from the main
listener; a NetworkPolicy change that lets workspace pods reach the router's main port,
the broker's admin surface or Postgres; honouring an identity header from a workspace.
**Does not violate:** a workspace reading its own conversation's history or posting to
its own thread through the self-access routes; a web service in the workspace the user
reaches through the platform's proxy.

## INV-6 · Services authenticate each other with ServiceAccount tokens verified by TokenReview, and fail closed

**Context:** `services/conversation-router/callerauth.go`,
`services/conversation-router/svcauth/svcauth.go`,
`services/agent-host/src/agent/brokerClient.ts`
**Enforced by:** judgement

A service calling another presents its projected ServiceAccount token; the callee
verifies it with TokenReview and matches the subject against its allowlist. A
*missing* token is the dev case, and is accepted only where the dev mode is explicitly
on. An *unreadable* token, a TokenReview error or an unknown subject is a denial,
never a downgrade to anonymous.

**Why.** A fallback that treats "could not verify" as "unauthenticated but allowed"
turns every transient API-server error into an open door.

**Violates:** `if err != nil { proceed as anonymous }`; a new inter-service route
without the verifier; a shared static secret between services in place of
TokenReview; widening an allowlist to a namespace or a wildcard.
**Does not violate:** the documented dev mode with no token at all; a user-facing
route that authenticates the user by INV-4's channel instead.

## Credentials

## INV-7 · The broker is the only holder of credentials

**Context:** `services/agent-host/src/agent/brokerMcpProxy.ts`,
`services/agent-host/src/acp/tunnelTargets.ts`,
`services/agent-host/src/acp/remoteAgentRegistry.ts`
**Enforced by:** judgement

A workspace or an agent container holds a placeholder (`scooter-forge-proxy` and its
kin) that a broker proxy replaces at egress. It never holds a token, a key, a cookie or
a password it could leak, in a file, an environment variable, a kubeconfig or a
response body.

**Why.** The workspace is untrusted (INV-5). A credential that reaches it is a credential
the agent, or anything the agent ran, can read and exfiltrate.

**Violates:** writing a provider token into the workspace's environment, `~/.netrc`,
`~/.kube/config` or a mounted Secret; a broker route that returns a credential to the
agent; an agent-host tool that fetches a secret and passes its value on to the
workspace; a new egress path that bypasses the proxy.
**Does not violate:** the placeholder itself; a short-lived credential minted by the
broker for one request and swapped in at egress; the user's own secrets revealed to
the user through the UI under INV-8's redaction.

## INV-16 · The broker runs no agent-supplied code

**Context:** `services/broker/broker/core/auth.py`,
`lib/py/scooter-broker-lib/scooter_broker_lib/forge/hosts.py`
**Enforced by:** judgement

Every broker tool and proxy does one fixed thing with typed parameters. None takes a
shell command, a script, an expression to evaluate, a Python or JS snippet, or an
arbitrary URL to fetch with the broker's credentials. Execution happens in the workspace,
or in a cluster pod through `k8s_exec`, where no credential exists to read.

**Why.** The broker is the one process that holds the real tokens (INV-7). A generic
"run this" tool in it turns the placeholder into the token.

**Violates:** a broker tool that runs `subprocess` or `eval` on agent input; a proxy
that forwards to any host the agent names rather than an allowlisted one; a plugin or
MCP server loaded into the broker process from agent-writable content; a "fetch URL"
tool that sends the broker's credentials.
**Does not violate:** `k8s_exec`, which runs in the target pod with that pod's
identity; the forge proxy, which swaps a header for an allowlisted host and nothing
more; a tool whose parameters select among fixed operations.

## INV-8 · Secrets never reach logs, history or the UI

**Context:** `services/agent-host/src/agent/sensitiveTools.ts`,
`services/agent-host/src/acp/sdkErrorLog.ts`
**Enforced by:** judgement

A revealed secret and the output of an exec are redacted from the transcript before
it is stored or rendered; SDK and provider failure logs carry no request or response
payload. A secret the user asked to see is shown once, to the user, and is not kept.

**Why.** History is durable and shared; a log line is read by everyone with cluster
access. A secret in either has leaked, however briefly it was meant to live.

**Violates:** logging a request body, header set or tool result on error; storing a
`k8s_secret_reveal` result in the event log; rendering a tool's raw output in the UI
when the tool is marked sensitive; a new sensitive tool not added to the redaction
list.
**Does not violate:** logging a secret's *name*, length or hash; a redacted
placeholder in the transcript.

## Modularity

## INV-9 · A disabled contrib is inert

**Context:** `examples/check.nix`, `contrib/all-modules.nix`
**Enforced by:** both (`just check-manifests` asserts presence and absence against
`examples/kubenix-config.nix`; the rest is judgement)

Nothing of a contrib is rendered, imported, shipped, scheduled or offered unless the
contrib is enabled: no Deployment, no option default that changes the platform, no
skill, no tool, no UI row, no cron. Configuring a disabled contrib fails the render.

**Why.** A deployment that enabled nothing must behave exactly like the platform
alone; otherwise a contrib is a core change under another name.

**Violates:** a contrib's skill or tool offered when `contribs.<name>.enable` is
false; a contrib's option with a side effect when unset; a scheduled task, a webhook
route or a migration that runs for a disabled contrib; a silently ignored setting on a
disabled contrib.
**Does not violate:** a contrib's option *declared* (visible in docs) while disabled;
a disabled contrib's code present in the image, provided nothing imports it at
runtime.

## INV-10 · Dependencies point from contrib to platform, never back

**Context:** `services/agent-host/src/agent/skills.ts`, `scripts/ci-scope.mjs`
**Enforced by:** judgement

Core code names no contrib and no single provider's tool. Provider-specific text,
behaviour and knowledge live in the provider's contrib (its skill, its addendum, its
hooks); the platform offers the extension point and knows nothing of who fills it.

**Why.** A core that knows a contrib's name cannot be shipped without it, tested
without it, or kept honest by INV-9.

**Violates:** `if (contrib === "jira")` in a service; a platform skill that documents
a contrib's tool; a core default that assumes one provider; a core test that needs a
contrib enabled.
**Does not violate:** a contrib importing platform libraries; a contrib depending on
another contrib through the declared mechanism; core code that enumerates *all*
enabled contribs generically.

## INV-17 · A PR is a contrib PR or a core PR, never both, and a core PR stands on its own

**Context:** `scripts/ci-scope.mjs`
**Enforced by:** both (the file split is a script, `just check-pr-split`; the
motivation is judgement)

A PR's changed files are all in contrib trees (`contrib/<name>/**`, the e2e specs a
contrib owns, `nixos-tests/contrib-<name>.nix`) plus the files that *register* a
contrib (`contrib/all-modules.nix`, `examples/**`, `.github/deployment/**`,
`docs/**`), or none of them are. A core change is motivated in platform terms: it
adds nothing whose only user is one contrib or one deployment's use case. A contrib
that needs a core change makes two PRs, the core one first, justified without naming
the contrib. A `flake.lock` bump is the exception: it lands with every fix it
forces, contrib or core.

**Why.** A mixed PR hides a core change behind a feature, so the core change is
reviewed as "what the contrib needs" rather than as platform behaviour, and INV-10
erodes one justified exception at a time.

**Violates:** a PR touching `contrib/jira/**` and `services/agent-host/**`; a PR
touching a contrib's tree and the contrib framework (`contrib/submodule.nix`,
`contrib/permissions.nix`, `contrib/lib.nix`); a core hook, option or endpoint whose
only caller is a single contrib; a core PR whose description motivates the change by
"so that contrib X can …".
**Does not violate:** a core extension point used by several contribs or by none yet,
described as platform behaviour; a contrib PR that also registers the contrib in the
example config, the deployment config and the docs; a lockfile bump.

## INV-11 · Every operator-facing knob is a module option with a description

**Context:** `modules/platform.nix`
**Enforced by:** judgement

No behaviour an operator might want to change hangs off an environment variable, a
flag, a hardcoded constant or a label without a module option behind it. The option's
`description` is where its meaning, default and consequences are documented; the user
docs point at the generated option pages rather than repeating them.

**Why.** The options are the deployment's whole interface. A knob outside them is
undiscoverable, undocumented and untested by the example render.

**Violates:** a service reading a new `SCOOTER_*` variable that no module option sets;
a timeout, limit or URL hardcoded in a service that an operator would reasonably tune;
an option with an empty or one-word description.
**Does not violate:** an internal variable the module sets from an option; a constant
that is part of a protocol rather than a preference; a dev-only variable documented
as such.

## Data

## INV-12 · Schema changes ship as migrations, and a service never starts against a schema it does not expect

**Context:** `modules/schema-gate.nix`, `services/agent-host/src/db/schemaGate.ts`
**Enforced by:** judgement

A schema change is a migration file under the database's `migrations/`, and the
service's expected version (`EXPECTED_AGENT_HOST_SCHEMA_VERSION` and its kin) moves
with it. A pod starts only once the gate sees that version applied. A column or table
is removed only after no release reads it.

**Why.** Pods of two releases overlap during a rollout and after a rollback; a service
running against a schema it was not built for corrupts data quietly.

**Violates:** `ALTER TABLE` from application code; a migration without the matching
bump to the expected version; dropping a column in the same release that stops
reading it; a service that reads Postgres without the `wait-for-schema`
initContainer.
**Does not violate:** an additive migration the older release ignores; a data
backfill in a migration; a new contrib database declared through the contrib's `db`.

## INV-13 · One wire format, one test vector

**Context:** `scripts/check-conv-token-vector.sh`
**Enforced by:** script (`just check-conv-token-vector`)

Two implementations of a token or message format (a signer and a verifier in different
languages) verify the same committed test vector, byte for byte. The vector is
committed once per service and the copies must be identical.

**Why.** Each Nix derivation builds from its own source tree, so the only proof that a
signer and a verifier agree is that both pass against the same bytes.

**Violates:** a new cross-language format without a shared vector; editing one copy of
a vector; a verifier test that mints its own token instead of reading the vector.
**Does not violate:** a format with a single implementation; regenerating both copies
together.

## Failure

## INV-14 · Authorization fails closed; only availability fails open

**Context:** `services/broker/broker/core/authz.py`,
`services/conversation-router/trustedcaller.go`,
`services/agent-host/src/session/ownershipGuard.ts`
**Enforced by:** judgement

A permission gate, a trust check, a role lookup or a TokenReview that cannot answer
*denies*. A cache that only speeds a decision may answer optimistically only when a
downstream authority re-checks the same question (INV-2). Degrading gracefully is for
features, never for who may do what.

**Why.** An authorization path that passes on error is a path an attacker passes by
causing the error.

**Violates:** `except Exception: return True` in a permission check; treating a
missing role, an unknown user or an unreadable policy as "allowed"; a feature flag
that disables an authorization check for all users; defaulting a new permission to
allow.
**Does not violate:** a UI that hides a control when it cannot load the policy; an
optimistic cache whose answer is re-checked by the fenced write; a read-only degraded
mode that denies writes.

## INV-15 · Tests are the spec

**Enforced by:** judgement

A behaviour change lands with the test that would have caught its absence, at the
seam the change is at (contract, cluster, e2e). A fix for a flake lands with the
experiment that reproduced it. A test is deleted only with the behaviour it specified.

**Why.** Nearly every PR here is written by an agent, and the tests are the only
statement of intent that survives the conversation that wrote the code.

**Violates:** a behaviour change with no test change; a test weakened to pass (a
widened assertion, a skipped case, a longer timeout) with no behaviour reason; a flake
fix with no reproduction on record.
**Does not violate:** a refactor that keeps every test green unchanged; a docs,
comment or dependency change; a test moved to a better seam.
