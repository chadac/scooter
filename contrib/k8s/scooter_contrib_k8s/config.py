"""k8s settings, owned by this contrib, and the cluster registry they carry."""

from __future__ import annotations

import json
from dataclasses import dataclass

from scooter_lib.settings import ScooterBaseSettings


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


def parse_clusters(raw: str) -> dict[str, ClusterConfig]:
    """The registry, by cluster name; ValueError on a malformed entry."""
    out: dict[str, ClusterConfig] = {}
    for name, c in json.loads(raw or "{}").items():
        auth = c.get("auth")
        if not isinstance(auth, dict) or not auth.get("type"):
            raise ValueError(f"cluster {name}: auth.type is required")
        out[name] = ClusterConfig(
            name=name, auth=auth,
            default_namespace=c.get("default_namespace") or "default",
            impersonate=c.get("impersonate") or None,
        )
    return out


settings = K8sSettings()
