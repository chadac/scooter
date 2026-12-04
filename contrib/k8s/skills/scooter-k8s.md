---
name: scooter-k8s
type: knowledge
version: 1.0.0
triggers:
- kubernetes
- k8s
- kubectl
- helm
- cluster
- pod
- deployment
- namespace
---

# Kubernetes clusters (scooter-k8s)

You reach the deployment's Kubernetes clusters through the `k8s_*` tools, or
with `kubectl` and `helm`. The broker holds the credentials. Your
`~/.kube/config` has one context per cluster, pointing at
`https://<cluster>.k8s.scooter` with a placeholder token that the broker's
proxy replaces. Don't go looking for a real token, and don't edit those
entries. If `~/.kube/config` was already there (a k3d cluster, say), the
deployment's copy is `/etc/scooter/k8s/kubeconfig`: pass it with
`--kubeconfig`.

Start with `k8s_clusters`. It lists each cluster, its default namespace,
whether it's read-only, whether it allows write grants and who approves its
requests. If only one cluster is configured, you can leave `cluster` empty.

## Reads: no approval needed

`k8s_api_resources`, `k8s_list`, `k8s_get`, `k8s_describe`, `k8s_events` and
`k8s_logs` answer straight away. Kinds resolve the way kubectl's do, so
`deploy`, `deployments` and `Deployment` all work. Pass `api_version` only
when a kind name is ambiguous.

Secrets never show their values in these tools, only their key names and
value lengths.

## kubectl and helm

Every read works: `get`, `describe`, `logs` (including `-f`), `top`,
`--watch`, `helm list/status/history/get`, `helm template`. A watch is reconnected after 10 minutes.

- **Writes need a write grant** (below) on that namespace: `apply`, `delete`,
  `scale`, `helm install/upgrade/rollback/uninstall`. Without one you get a
  403 naming `k8s_request_grant`. `--dry-run=server` always works.
- **Secrets are closed.** Listing them is refused. Reading one by name needs
  a Secret grant from `k8s_request_secret_access`. Helm's own release Secrets
  (type `helm.sh/release.v1`) are the exception: they read without a grant.
  They hold each release's values, so don't repeat those back either.
- **Cluster-scoped writes** (Namespaces, CRDs, ClusterRoles) are refused here;
  use `k8s_apply` or `k8s_delete`, which raise a card.
- **`exec`, `attach`, `port-forward` and `cp` don't work.** Use `k8s_exec`.
- A 403 whose message starts with "denied by the Scooter forge policy"
  is the broker, not Kubernetes RBAC. It says what to ask for.

## Writes: a person approves

`k8s_apply`, `k8s_delete`, `k8s_scale`, `k8s_rollout_restart`, `k8s_exec` and
`k8s_secret_reveal` each raise a card in the conversation:

- The call first runs a server-side dry run. If it fails (validation, RBAC,
  admission), you get the error at once and no card is raised.
- On a cluster where `k8s_clusters` shows `writes_as`, writes, exec and
  Secret reads run as that Kubernetes user. A 403 then means that user lacks
  the permission. Tell the user which one; retrying won't help.
- Otherwise the call returns `pending_approval` straight away. **Don't retry
  and don't wait.** Carry on with other work, or end your turn. A message
  tells you the outcome, with the result.
- When a request is approved, exactly what you sent runs, so get it right
  before you ask. If it's denied, nothing ran.
- A conversation can have at most 5 requests waiting at once.
- For one change, use `k8s_apply` with complete manifests. For a run of
  changes, or anything Helm, get a grant and use `kubectl` or `helm`.

### Write grants

If a cluster allows grants and you expect several changes in one namespace,
ask once with `k8s_request_grant(namespace, minutes, reason)`. Once it's
approved, apply, delete, scale and rollout restart calls in that namespace run
immediately and return their result. `k8s_grants` lists your active grants.

People can see your grants in the conversation's Approvals tab, where they can
extend one (or make it indefinite), revive an expired one, or revoke it. A
message tells you when they do. Before asking again for an expired grant,
consider asking the user to revive it there.

A write grant never covers `k8s_exec`, `k8s_secret_reveal` or cluster-scoped
objects (Namespaces, CRDs, ClusterRoles); they need their own card or grant.

### Secret grants

`k8s_request_secret_access(names, minutes, reason, namespace)` asks to read
named Secrets in one namespace. Once it's approved, `kubectl get secret
<name> -o yaml` and `k8s_secret_reveal` for those names answer without a
card. Name only the Secrets you need.

### Exec grants

For a command you run again and again (a scheduled job, say), ask once with
`k8s_request_exec_grant(selector, container, command, minutes, reason)`.
`selector` picks pods by label (`app=db`), so the grant survives pod restarts.
Once it's approved, `k8s_exec` of exactly that argv, in that container of a pod
with those labels, runs without a card. Any other argv, container or pod still
asks. `globs` lists argv positions that may vary (fnmatch patterns, never the
program); leave it out unless an argument really changes per run. The user can
make the grant indefinite in the Approvals tab.

### Secrets and exec

- Secret values you read, by either path, end up in the
  transcript. Ask only for the keys you need, and never repeat the values back
  to the user, in files you commit, or anywhere else.
- `k8s_exec` runs one argv with no TTY or stdin, e.g.
  `["sh", "-c", "ls /data"]`. It's stopped after 120s and its output is capped
  at 64 KiB.
