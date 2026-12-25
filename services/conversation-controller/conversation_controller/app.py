"""Entrypoint: the elect-then-reconcile loop, which only reconciles while holding the leader Lease."""

from __future__ import annotations

import logging
import signal
import threading

import time

from . import api, apistore, metrics
from .approvals import Approvals, parse_contribs
from .cards import Cards
from .config import Config
from .k8s import ControllerK8s
from .leader import LeaderElector
from .logging_config import configure_logging
from .loop import reconcile_once, reap_orphans, reap_overlays, reap_workspaces, autoscale_once, AutoscaleState
from . import rows as conversation_rows

logger = logging.getLogger(__name__)
_C = {"component": "app"}

# Reaper ages are minutes to days; per-tick passes waste queries.
_REAP_INTERVAL_S = 60.0


def _now_ms() -> int:
    return int(time.time() * 1000)


def _store() -> apistore.ApiStore | None:
    """The API's database; None without one."""
    dsn = conversation_rows.dsn_from_env()
    if not dsn:
        return None
    identities = apistore.identities_dsn_from_env()
    return apistore.ApiStore(apistore.Connection(dsn), apistore.Connection(identities) if identities else None)


def _approvals(cfg: Config, store: apistore.ApiStore | None) -> Approvals | None:
    """The Needs attention API; None without a broker or database."""
    if not cfg.broker_url or store is None:
        return None
    broker = api.HttpBroker(cfg.broker_url, cfg.broker_token_path)
    return Approvals(parse_contribs(cfg.approval_contribs_json), broker, store, _now_ms)


def _serve(cfg: Config, auth, services, stop: threading.Event) -> None:
    store = _store()
    cards = Cards(store, _now_ms) if store is not None else None
    api.serve(cfg.api_port, auth, _approvals(cfg, store), stop, cards, services)


def run_dev(cfg: Config, stop: threading.Event) -> None:
    """Serve the API with no cluster: no lease, reconcile or caller review."""
    logger.warning("CONTROLLER_DEV_MODE: API only, every caller admitted", extra=_C)
    _serve(cfg, api.AdmitAll(), api.AdmitAll(), stop)
    stop.wait()


def run(cfg: Config, stop: threading.Event) -> None:
    k8s = ControllerK8s(cfg.namespace)
    rows = conversation_rows.from_env()
    if rows is None:
        raise SystemExit("conversation-controller: AGENT_HOST_DB_* (or AGENT_HOST_DB_DSN) is required")
    elector = LeaderElector(cfg.namespace, cfg.lease_name, cfg.identity, cfg.lease_seconds)
    autoscale_state = AutoscaleState()
    # /metrics on every replica so a scrape target is always up.
    metrics.serve(cfg.metrics_port, stop)
    if cfg.api_port:
        auth = api.CallerAuth(api.k8s_review(cfg.caller_token_audience), set(cfg.api_callers))
        services = (
            api.CallerAuth(api.k8s_review(*cfg.service_token_audiences), set(cfg.service_callers))
            if cfg.auth_enforce
            else api.AdmitAll()
        )
        _serve(cfg, auth, services, stop)
    was_leader = False
    last_orphan_reap = float("-inf")
    last_overlay_reap = float("-inf")
    last_workspace_reap = float("-inf")
    while not stop.is_set():
        try:
            leader = elector.try_acquire_or_renew()
            if leader:
                if not was_leader:
                    logger.info("became leader", extra={**_C, "identity": cfg.identity})
                    # A new leader has seen no demand yet, so it may not scale down at once.
                    autoscale_state = AutoscaleState()
                reconcile_once(k8s, cfg.pod_cap, rows=rows)
                # Guarded separately so a reaper failure does not abort assignment.
                if cfg.reap_orphans and time.monotonic() - last_orphan_reap >= _REAP_INTERVAL_S:
                    last_orphan_reap = time.monotonic()
                    try:
                        reap_orphans(k8s, cfg.orphan_grace_seconds, rows)
                    except Exception:  # noqa: BLE001
                        logger.exception(
                            "orphan-reaper pass failed",
                            extra={**_C, "will_retry_next_tick": True},
                        )
                if cfg.overlay_retention_seconds > 0 and time.monotonic() - last_overlay_reap >= _REAP_INTERVAL_S:
                    last_overlay_reap = time.monotonic()
                    try:
                        reap_overlays(k8s, cfg.overlay_retention_seconds)
                    except Exception:  # noqa: BLE001
                        logger.exception("overlay-reaper pass failed", extra={**_C, "will_retry_next_tick": True})
                if cfg.workspace_retention_seconds > 0 and time.monotonic() - last_workspace_reap >= _REAP_INTERVAL_S:
                    last_workspace_reap = time.monotonic()
                    try:
                        reap_workspaces(k8s, rows, cfg.workspace_retention_seconds, int(time.time() * 1000))
                    except Exception:  # noqa: BLE001
                        logger.exception("workspace-reaper pass failed", extra={**_C, "will_retry_next_tick": True})
                # Guarded so a scale failure does not abort the tick.
                if cfg.autoscale:
                    try:
                        m = autoscale_once(k8s, cfg, autoscale_state, time.monotonic(), rows)
                        metrics.update(m["demand"], m["ready_pods"], m["per_pod"], m["target"])
                    except Exception:  # noqa: BLE001
                        logger.exception(
                            "autoscale pass failed",
                            extra={**_C, "will_retry_next_tick": True},
                        )
            elif was_leader:
                logger.info("lost leadership", extra={**_C, "identity": cfg.identity})
            was_leader = leader
        except Exception:  # a transient k8s error must not kill the loop

            logger.exception("reconcile tick failed", extra=_C)
        stop.wait(cfg.reconcile_interval)


def main() -> None:
    configure_logging("conversation-controller")
    cfg = Config.from_env()
    stop = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    logger.info(
        "controller starting",
        extra={**_C, "namespace": cfg.namespace, "pod_cap": cfg.pod_cap, "identity": cfg.identity},
    )
    (run_dev if cfg.dev_mode else run)(cfg, stop)
    logger.info("controller stopped", extra=_C)


if __name__ == "__main__":
    main()
