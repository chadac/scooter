"""The k8s operations behind the tools.

A write first checks itself against the cluster with a server-side dry run, then goes
out for real through KubeGateway, where contribs.k8s.permissions decides. When that
needs a person, the call fails naming the card, whose detail is the dry run's diff;
an "Allow once" covers the agent's retry of the same call.
"""

from __future__ import annotations

import base64
import binascii
import json
import logging
import shlex
from dataclasses import dataclass
from typing import Any

import yaml

from . import objects
from .config import ClusterConfig
from .forge import protected_message
from .hooks import ALL_KEYS, digest
from .kube import K8sError, Kube, Resource, asking

logger = logging.getLogger(__name__)

MAX_MANIFESTS = 20
MAX_MANIFEST_BYTES = 256 * 1024
MAX_PREVIEW = 6000
MAX_OUTPUT = 64 * 1024
MAX_EXEC_SECONDS = 120
# The agent-host persists this envelope without its value.
SENSITIVE_KEY = "scooter_sensitive"


class Refused(Exception):
    """The call can't go ahead; the message says why, for the agent."""


@dataclass
class Cluster:
    config: ClusterConfig
    kube: Kube


def clip(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[:limit] + f"\n… ({len(text) - limit} more characters)"


def sensitive(reference: str, value: Any, summary: dict | None = None) -> dict:
    """A result the agent-host persists as `reference` and `summary` only, never `value`."""
    return {SENSITIVE_KEY: {"reference": reference, "summary": summary or {}, "value": value}}


def _check_keys(secret: dict, keys: list[str]) -> None:
    meta = secret.get("metadata") or {}
    missing = sorted(set(keys) - set(secret.get("data") or {}))
    if missing:
        raise Refused(f"Secret {meta.get('namespace')}/{meta.get('name')} has no key {', '.join(missing)}")


def _reveal(data: dict, keys: list[str]) -> dict:
    out = {}
    for k in keys or sorted(data):
        try:
            out[k] = base64.b64decode(data[k], validate=True).decode()
        except (binascii.Error, UnicodeDecodeError, ValueError):
            out[k] = {"base64": data[k]}
    return out


def _target(kind: str, namespace: str, name: str) -> str:
    return f"{kind} {namespace}/{name}" if namespace else f"{kind} {name}"


class K8sService:
    def __init__(self, clusters: dict[str, Cluster]) -> None:
        self.clusters = clusters

    # --- lookups --------------------------------------------------------------------

    def cluster(self, name: str) -> Cluster:
        if not name and len(self.clusters) == 1:
            return next(iter(self.clusters.values()))
        if name not in self.clusters:
            known = ", ".join(sorted(self.clusters)) or "none"
            raise Refused(f"no cluster {name!r}; configured: {known}" if name else f"name a cluster: {known}")
        return self.clusters[name]

    def namespace(self, c: Cluster, namespace: str) -> str:
        return namespace or c.config.default_namespace

    async def lookup(self, c: Cluster, kind: str, name: str, namespace: str, api_version: str):
        res = await c.kube.resource(kind, api_version)
        ns = self.namespace(c, namespace) if res.namespaced else ""
        obj = await c.kube.get(res, name, ns or None, redacted=True)
        return res, ns, obj

    def _audit(self, cid: str, c: Cluster, verb: str, objs: list[str], **extra) -> None:
        logger.info("k8s change", extra={"cluster": c.config.name, "verb": verb, "objects": objs,
                                         "conversation_id": cid, **extra})

    # --- writes ---------------------------------------------------------------------

    async def apply(self, cid: str, cluster: str, manifests: str) -> str:
        c = self.cluster(cluster)
        if len(manifests.encode()) > MAX_MANIFEST_BYTES:
            raise Refused(f"manifests exceed {MAX_MANIFEST_BYTES} bytes")
        try:
            docs = [d for d in yaml.safe_load_all(manifests) if d]
        except yaml.YAMLError as e:
            raise Refused(f"manifests are not valid YAML: {e}") from None
        if not docs:
            raise Refused("no objects in manifests")
        if len(docs) > MAX_MANIFESTS:
            raise Refused(f"at most {MAX_MANIFESTS} objects per apply")
        planned, previews = [], []
        for d in docs:
            if not isinstance(d, dict) or not d.get("apiVersion") or not d.get("kind") or not (d.get("metadata") or {}).get("name"):
                raise Refused("each object needs apiVersion, kind and metadata.name")
            res = await c.kube.resource(d["kind"], d["apiVersion"])
            meta = d["metadata"]
            if res.namespaced:
                meta["namespace"] = meta.get("namespace") or c.config.default_namespace
            else:
                meta.pop("namespace", None)
            try:
                live = await c.kube.get(res, meta["name"], meta.get("namespace"), redacted=True)
            except K8sError as e:
                if e.status != 404:
                    raise
                live = None
            dry = await c.kube.apply(res, d, dry_run=True)
            change = objects.diff(live, dry, kind=res.kind)
            state = "created" if live is None else ("changed" if change else "unchanged")
            previews.append(f"{objects.describe(d)}: {state}" + (f"\n{change}" if change else ""))
            planned.append((res, d))
        n = len(planned)
        with asking(f"k8s_apply of {n} object{'s' if n != 1 else ''} on cluster {c.config.name}",
                    clip("\n\n".join(previews), MAX_PREVIEW)):
            done = await c.kube.apply_all(planned, dry_run=False)
        self._audit(cid, c, "apply", [objects.describe(d) for _, d in planned])
        return "\n".join(f"{objects.describe(out)}: applied (resourceVersion "
                         f"{(out.get('metadata') or {}).get('resourceVersion')})" for out in done)

    async def delete(self, cid: str, cluster: str, kind: str, name: str, namespace: str, api_version: str) -> str:
        c = self.cluster(cluster)
        res, ns, obj = await self.lookup(c, kind, name, namespace, api_version)
        await c.kube.delete(res, name, ns or None, dry_run=True)
        notes = ["Objects it owns are deleted with it (propagation Background)."]
        owners = (obj.get("metadata") or {}).get("ownerReferences") or []
        if owners:
            names = ", ".join(f"{o.get('kind')} {o.get('name')}" for o in owners)
            notes.append(f"It is owned by {names}, which may recreate it.")
        target = _target(res.kind, ns, name)
        with asking(f"k8s_delete of {target} on cluster {c.config.name}", " ".join(notes)):
            await c.kube.delete(res, name, ns or None, dry_run=False)
        self._audit(cid, c, "delete", [target])
        return f"{target}: deleted"

    async def scale(self, cid: str, cluster: str, kind: str, name: str, replicas: int, namespace: str,
                    api_version: str) -> str:
        if replicas < 0:
            raise Refused("replicas must be 0 or more")
        c = self.cluster(cluster)
        res, ns, obj = await self.lookup(c, kind, name, namespace, api_version)
        if "replicas" not in (obj.get("spec") or {}):
            raise Refused(f"{res.kind} {name} has no spec.replicas to scale")
        patch = {"spec": {"replicas": replicas}}
        await c.kube.patch(res, name, ns or None, patch, dry_run=True)
        target = _target(res.kind, ns, name)
        with asking(f"k8s_scale of {target} to {replicas} on cluster {c.config.name}",
                    f"Replicas: {obj['spec']['replicas']} → {replicas}."):
            await c.kube.patch(res, name, ns or None, patch, dry_run=False)
        self._audit(cid, c, "scale", [target], replicas=replicas)
        return f"{target}: scaled to {replicas} replicas"

    async def restart(self, cid: str, cluster: str, kind: str, name: str, namespace: str, api_version: str) -> str:
        c = self.cluster(cluster)
        res, ns, obj = await self.lookup(c, kind, name, namespace, api_version)
        if "template" not in (obj.get("spec") or {}):
            raise Refused(f"{res.kind} {name} has no pod template to restart")
        await c.kube.restart(res, name, ns or None, dry_run=True)
        target = _target(res.kind, ns, name)
        with asking(f"k8s_rollout_restart of {target} on cluster {c.config.name}",
                    "Every pod is replaced, following its rollout strategy."):
            await c.kube.restart(res, name, ns or None, dry_run=False)
        self._audit(cid, c, "restart", [target])
        return f"{target}: rollout restarted"

    def protect(self, c: Cluster, ns: str) -> None:
        """Refuse before anyone is asked: no approval opens a protected namespace."""
        if c.config.protects(ns):
            raise Refused(protected_message(c.config.name, ns))

    async def exec(self, cid: str, cluster: str, pod: str, command: list[str], namespace: str,
                   container: str) -> dict[str, Any]:
        if not command or not all(isinstance(a, str) for a in command):
            raise Refused("command is a non-empty list of strings, the argv to run")
        c = self.cluster(cluster)
        ns = self.namespace(c, namespace)
        self.protect(c, ns)
        await c.kube.get(await c.kube.resource("Pod", "v1"), pod, ns)
        box = f", container {container}" if container else ""
        detail = (f"Argv: {json.dumps(command)}\nSHA-256: {digest(command)}\n"
                  "Its output, up to 64 KiB, goes to the agent; the conversation's history keeps "
                  "only the exit code and byte counts.")
        with asking(f"k8s_exec of `{shlex.join(command)}` in pod {ns}/{pod}{box} on cluster {c.config.name}", detail):
            r = await c.kube.exec(pod, ns, command, container=container, timeout=MAX_EXEC_SECONDS, limit=MAX_OUTPUT)
        self._audit(cid, c, "exec", [_target("Pod", ns, pod)], container=container, argv_sha256=digest(command))
        return sensitive(
            f"k8s_exec in pod {ns}/{pod}{box} on cluster {c.config.name}; output withheld from history",
            {"stdout": r.stdout, "stderr": r.stderr},
            {"exit_code": r.exit_code, "argv_sha256": digest(command),
             "stdout_bytes": len(r.stdout.encode()), "stderr_bytes": len(r.stderr.encode())},
        )

    async def reveal(self, cid: str, cluster: str, name: str, keys: list[str], namespace: str) -> dict:
        c = self.cluster(cluster)
        ns = self.namespace(c, namespace)
        self.protect(c, ns)
        res = await c.kube.resource("Secret", "v1")
        try:
            # Only key names are read here, so a typo fails before anyone is asked.
            _check_keys(await c.kube.get(res, name, ns, redacted=True), keys)
        except K8sError as e:
            # The broker may not read Secrets; the real read checks keys then.
            if e.status != 403:
                raise
        what = ", ".join(keys) if keys else "every key"
        # The approval covers these keys, not the whole Secret.
        with asking(f"k8s_secret_reveal of Secret {ns}/{name} ({what}) on cluster {c.config.name}",
                    "The values go to the agent; the conversation's history keeps only a reference.",
                    scope={"keys": sorted(set(keys)) or ALL_KEYS}):
            secret = await c.kube.get(res, name, ns)
        _check_keys(secret, keys)
        self._audit(cid, c, "reveal", [_target("Secret", ns, name)], keys=keys)
        values = _reveal(secret.get("data") or {}, keys)
        return sensitive(f"Secret {ns}/{name} keys [{', '.join(values)}] revealed on cluster {c.config.name}", values)
