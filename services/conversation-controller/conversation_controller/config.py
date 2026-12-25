"""Controller configuration: a plain value dataclass that `Config.from_env()` reads from the environment."""

from __future__ import annotations

import logging
import os
from collections.abc import MutableMapping
from dataclasses import dataclass


# TODO(remove next release): pre-rename env var names, old -> new.
_RENAMED_ENV = {
    "REAP_ORPHANED_SANDBOXES": "REAP_ORPHANED_WORKSPACES",
    "SANDBOX_RETENTION_SECONDS": "WORKSPACE_RETENTION_SECONDS",
}


def adopt_legacy_env(environ: MutableMapping[str, str]) -> list[str]:
    """Copy each set old env var to its unset new name; return the old names used."""
    used = [old for old, new in _RENAMED_ENV.items() if old in environ and new not in environ]
    for old in used:
        environ[_RENAMED_ENV[old]] = environ[old]
    if used:
        logging.getLogger(__name__).warning(
            "env vars set under their old SANDBOX_* names, which stop working next release: %s",
            ", ".join(f"{o} -> {_RENAMED_ENV[o]}" for o in used))
    return used


@dataclass
class Config:
    """Runtime configuration for the controller.

    :param namespace: the k8s namespace the controller and the Conversations live in.
    :param pod_cap: max Conversations assigned to one agent-host pod before it is full.
    :param reconcile_interval: seconds between reconcile passes, which must stay well under lease_seconds.
    :param lease_seconds: leader-election Lease duration the holder must renew within.
    :param lease_name: name of the leader-election Lease shared across replicas.
    :param identity: this replica's lease holder identity, the downward-API pod name.
    """

    namespace: str = "scooter"
    pod_cap: int = 100
    reconcile_interval: float = 5.0
    lease_seconds: int = 15
    lease_name: str = "conversation-controller-leader"
    identity: str = "unknown"
    # Orphaned-Sandbox reaper: Sandboxes with no owning Conversation are destroyed once older
    # than the grace window.
    reap_orphans: bool = True
    orphan_grace_seconds: float = 600.0
    # Delete overlay-store PVCs suspended this long; 0 disables.
    overlay_retention_seconds: float = 7 * 86400.0
    # Delete an idle, suspended, unstarred root workspace after this long; 0 disables.
    workspace_retention_seconds: float = 28 * 86400.0
    # Agent-host autoscaling: the controller scales the agent-host Deployment to fit demand, so
    # no HPA may also write its replicas.
    autoscale: bool = True
    min_replicas: int = 2
    max_replicas: int = 10
    scale_down_cooldown_seconds: float = 300.0
    metrics_port: int = 9090
    # The HTTP API every replica serves; 0 disables it.
    api_port: int = 8080
    # Callers the API admits, and their tokens' audience.
    api_callers: frozenset[str] = frozenset()
    caller_token_audience: str = ""
    # Services that may raise and withdraw cards, and their tokens' audiences.
    service_callers: frozenset[str] = frozenset()
    service_token_audiences: tuple[str, ...] = ("agent-host", "scooter-router")
    # Off, service routes admit anyone, as on the agent-host.
    auth_enforce: bool = True
    broker_url: str = ""
    broker_token_path: str = "/var/run/secrets/broker/token"
    approval_contribs_json: str = ""
    # Kube-less dev/e2e stack: the API alone, admitting every caller.
    dev_mode: bool = False

    @classmethod
    def from_env(cls) -> "Config":
        """Build a Config from environment variables (the in-cluster path)."""
        adopt_legacy_env(os.environ)
        return cls(
            namespace=os.environ.get("NAMESPACE", "scooter"),
            pod_cap=int(os.environ.get("CONVERSATION_POD_CAP", "100")),
            reconcile_interval=float(os.environ.get("RECONCILE_INTERVAL_SECONDS", "5")),
            lease_seconds=int(os.environ.get("LEASE_DURATION_SECONDS", "15")),
            lease_name=os.environ.get("LEASE_NAME", "conversation-controller-leader"),
            identity
=os.environ.get("POD_NAME") or os.environ.get("HOSTNAME", "unknown"),
            reap_orphans=os.environ.get("REAP_ORPHANED_WORKSPACES", "1") != "0",
            orphan_grace_seconds=float(os.environ.get("ORPHAN_GRACE_SECONDS", "600")),
            overlay_retention_seconds=float(os.environ.get("OVERLAY_RETENTION_SECONDS", str(7 * 86400))),
            workspace_retention_seconds=float(os.environ.get("WORKSPACE_RETENTION_SECONDS", str(28 * 86400))),
            autoscale=os.environ.get("AUTOSCALE_AGENT_HOST", "1") != "0",
            min_replicas=int(os.environ.get("AGENT_HOST_MIN_REPLICAS", "2")),
            max_replicas=int(os.environ.get("AGENT_HOST_MAX_REPLICAS", "10")),
            scale_down_cooldown_seconds=float(os.environ.get("SCALE_DOWN_COOLDOWN_SECONDS", "300")),
            metrics_port=int(os.environ.get("METRICS_PORT", "9090")),
            api_port=int(os.environ.get("API_PORT", "8080")),
            api_callers=frozenset(s.strip() for s in os.environ.get("API_CALLER_SERVICE_ACCOUNTS", "").split(",") if s.strip()),
            caller_token_audience=os.environ.get("CALLER_TOKEN_AUDIENCE", ""),
            service_callers=frozenset(_csv(os.environ.get("CONVERSATION_SERVICE_ACCOUNTS", ""))),
            auth_enforce=os.environ.get("AUTH_ENFORCE") == "true",
            service_token_audiences=tuple(_csv(os.environ.get("SERVICE_TOKEN_AUDIENCES", "agent-host,scooter-router"))),
            broker_url=os.environ.get("BROKER_URL", ""),
            broker_token_path=os.environ.get("BROKER_TOKEN_PATH", "/var/run/secrets/broker/token"),
            approval_contribs_json=os.environ.get("APPROVAL_CONTRIBS_JSON", ""),
            dev_mode=os.environ.get("CONTROLLER_DEV_MODE", "") not in ("", "0"),
        )


def _csv(raw: str) -> list[str]:
    return [s.strip() for s in raw.split(",") if s.strip()]
