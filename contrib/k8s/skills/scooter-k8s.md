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

Start with `k8s_clusters`. For each cluster it lists the default namespace,
the Kubernetes user writes run as, and what each capability takes: `allow`,
`ask` (a person approves) or `deny`. If only one cluster is configured, you
can leave `cluster` empty.

## What needs a person

The deployment's rules decide, per cluster. The capabilities are:

| Capability | Covers | Usually |
|---|---|---|
| `<cluster>.read` | every read but Secret values, and any `--dry-run=server` write | allow |
| `<cluster>.secrets.helm` | Helm's own release Secrets in a namespace | allow |
| `<cluster>.secrets.helm.all` | listing Helm's release Secrets across namespaces | allow |
| `<cluster>.secrets.read` | reading one Secret's values | ask |
| `<cluster>.write` | creating, changing or deleting objects in a namespace | ask |
| `<cluster>.write.cluster` | cluster-scoped objects: Namespaces, CRDs, ClusterRoles | ask |
| `<cluster>.exec` | `k8s_exec`, scoped by pod labels, container and argv | ask |
| `<cluster>.deployments.restart` | patching a Deployment, StatefulSet or DaemonSet | as `write` |
| `<cluster>.scale` | a workload's `scale` subresource | as `write` |
| `<cluster>.configmaps.write` | creating, changing or deleting ConfigMaps | as `write` |
| `<cluster>.pods.delete` | deleting Pods | as `write` |

`write` decides a request it shares with a narrow capability, and its
approvals cover them, unless the deployment's rules raise the narrow one
(often to `allow`). A deployment can also add its own capabilities, named
`<cluster>.<id>` like these; `k8s_clusters` shows them all and their rules.

When a call needs approval, it fails with a message starting `ask:<id>`, and
a card is raised in the conversation. **Stop, tell the user you're waiting,
and end your turn.** Once it's approved, a message tells you; then make the
same call again. Nothing ran before that.

The card offers:

- **Allow once:** covers your retry of exactly the same call (same manifests,
  same argv). Change anything and it asks again.
- **Allow for a while:** covers that scope (the namespace, the Secret's name,
  the pod's labels and argv) for up to the rule's time limit.
- **Deny:** don't retry.

### Asking ahead

For a run of changes, ask once with `permissions_request(provider="k8s",
capability, scope, minutes, reason)`. The scope keys are the capability's
own. Each value is a glob, or a list of globs, any of which may match:

- `home.write`: `{"namespace": "payments"}`
- `home.secrets.read`: `{"namespace": "payments", "name": ["db-*"], "keys":
  ["password"]}`. `keys` globs the key names `k8s_secret_reveal` reads; only
  `"*"` covers a read of every key, as kubectl's is.
- `home.exec`: `{"namespace": "payments", "labels": "app=db",
  "container": "postgres", "argv": ["psql", "-c", "*"]}`. `labels` matches
  pods carrying every listed `k=v`. `argv` must have the same length, each
  element a glob.

`minutes` can't exceed the rule's limit (`k8s_clusters` shows it).
`permissions_grants` lists what's approved now. People see the same list in
the conversation's Approvals tab, where they can extend, revoke or revive
each one.

## Reads: no approval needed

`k8s_api_resources`, `k8s_list`, `k8s_get`, `k8s_describe`, `k8s_events` and
`k8s_logs` answer straight away. Kinds resolve the way kubectl's do, so
`deploy`, `deployments` and `Deployment` all work. Pass `api_version` only
when a kind name is ambiguous.

Secrets never show their values in these tools, only their key names and
value lengths.

## kubectl and helm

Every read works: `get`, `describe`, `logs` (including `-f`), `top`,
`--watch`, `helm list/status/history/get`, `helm template`. A watch is
reconnected after 10 minutes.

- **Writes** (`apply`, `delete`, `scale`, `helm install/upgrade/rollback/uninstall`)
  follow the rules above, and so may fail with `ask:<id>` like a tool.
  `--dry-run=server` always works.
- **Secrets can't be listed.** Reading one by name follows
  `<cluster>.secrets.read`. Helm's own release Secrets (type
  `helm.sh/release.v1`) read like anything else. They hold each release's
  values, so don't repeat those back either.
- **`exec`, `attach`, `port-forward` and `cp` don't work.** Use `k8s_exec`.
- A 403 whose message starts with "denied by the Scooter forge policy"
  is the broker, not Kubernetes RBAC. It says what to ask for.
- A rule may allow a capability only through the `k8s_*` tools; then kubectl
  gets a 403 saying so.

## The write tools

`k8s_apply`, `k8s_delete`, `k8s_scale`, `k8s_rollout_restart`, `k8s_exec` and
`k8s_secret_reveal`:

- Writes first run a server-side dry run. If it fails (validation, RBAC,
  admission), you get the error at once and nobody is asked. The card shows
  the dry run's diff.
- On a cluster where `k8s_clusters` shows `writes_as`, writes, exec and
  Secret reads run as that Kubernetes user. A 403 then means that user lacks
  the permission. Tell the user which one; retrying won't help.
- For one change, use `k8s_apply` with complete manifests (at most 20
  objects, one card). For anything Helm, use `helm`.

### Secrets and exec

- `k8s_secret_reveal` values and `k8s_exec` output reach you, but the
  conversation's history keeps only a reference (and exec's exit code and byte
  counts), so a later reader or a revived conversation won't see them. Rerun
  the call if you need them again. Ask only for the keys you need, and never
  repeat the values back to the user, in files you commit, or anywhere else:
  what you write is kept. `kubectl get secret` output is ordinary shell output
  and is kept in full, so prefer `k8s_secret_reveal`.
- Namespaces `k8s_clusters` lists as `protected_namespaces` (on the cluster
  Scooter runs in, its own namespace and `kube-system` by default) refuse exec
  and Secret reads outright; no approval opens them.
- `k8s_exec` runs one argv with no TTY or stdin, e.g.
  `["sh", "-c", "ls /data"]`. It's stopped after 120s and its output is capped
  at 64 KiB.
