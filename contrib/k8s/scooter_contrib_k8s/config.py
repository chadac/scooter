"""k8s settings, owned by this contrib, and the cluster registry they carry."""

from __future__ import annotations

import json
from dataclasses import dataclass
from fnmatch import fnmatchcase

from scooter_lib.settings import ScooterBaseSettings

SA_NAMESPACE_FILE = "/var/run/secrets/kubernetes.io/serviceaccount/namespace"


class K8sSettings(ScooterBaseSettings):
    k8s_enabled: bool = False
    # {name: cluster}, rendered by contrib.nix from contribs.k8s.clusters.
    k8s_clusters_json: str = "{}"
    # The broker's own list of contribs whose permissions it loads; k8s must be one.
    permissions: str = "[]"

    @property
    def enforced(self) -> bool:
        return "k8s" in json.loads(self.permissions or "[]")


@dataclass(frozen=True)
class ClusterConfig:
    name: str
    auth: dict
    default_namespace: str = "default"
    #: The user writes, exec and Secret reads run as; None means the broker.
    impersonate: str | None = None
    #: Namespace globs where exec and Secret reads are refused outright.
    protected_namespaces: tuple[str, ...] = ()

    def protects(self, namespace: str) -> bool:
        return bool(namespace) and any(fnmatchcase(namespace, g) for g in self.protected_namespaces)


def own_namespace() -> str:
    """The broker's namespace, from its ServiceAccount mount; "" outside a pod."""
    try:
        with open(SA_NAMESPACE_FILE) as f:
            return f.read().strip()
    except OSError:
        return ""


def parse_clusters(raw: str, *, own_ns: str = "") -> dict[str, ClusterConfig]:
    """The registry, by cluster name; ValueError on a malformed entry.

    An unset `protected_namespaces` on an inCluster cluster is the broker's own
    namespace plus kube-system: Scooter's control plane lives there.
    """
    out: dict[str, ClusterConfig] = {}
    for name, c in json.loads(raw or "{}").items():
        auth = c.get("auth")
        if not isinstance(auth, dict) or not auth.get("type"):
            raise ValueError(f"cluster {name}: auth.type is required")
        protected = c.get("protected_namespaces")
        if protected is None:
            protected = [n for n in (own_ns, "kube-system") if n] if auth["type"] == "inCluster" else []
        if not isinstance(protected, list) or not all(isinstance(g, str) for g in protected):
            raise ValueError(f"cluster {name}: protected_namespaces is a list of globs")
        out[name] = ClusterConfig(
            name=name, auth=auth,
            default_namespace=c.get("default_namespace") or "default",
            impersonate=c.get("impersonate") or None,
            protected_namespaces=tuple(protected),
        )
    return out


settings = K8sSettings()
