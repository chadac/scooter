"""A stdlib-only Prometheus /metrics endpoint exposing the autoscale signals as gauges.

Gauges:
  scooter_conversations_total            top-level conversations (demand)
  scooter_agent_host_ready_pods          ready agent-host pods
  scooter_conversations_per_pod          demand / ready_pods
  scooter_agent_host_replicas_desired    the controller's current target
  scooter_controller_db_unreadable_seconds  how long every conversations query has failed

/healthz answers 503 once the database has been unreadable past the configured limit, so
the liveness probe restarts a controller that has silently stopped reconciling.
"""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from .logging_config import format_error

logger = logging.getLogger(__name__)
_C = {"component": "metrics"}

# The latest snapshot, written by the reconcile loop and read by handler threads under the GIL.
_snapshot: dict[str, float] = {
    "scooter_conversations_total": 0.0,
    "scooter_agent_host_ready_pods": 0.0,
    "scooter_conversations_per_pod": 0.0,
    "scooter_agent_host_replicas_desired": 0.0,
}


def update(demand: int, ready_pods: int, per_pod: float, target: int) -> None:
    """Update the served gauges from an autoscale pass."""
    _snapshot["scooter_conversations_total"] = float(demand)
    _snapshot["scooter_agent_host_ready_pods"] = float(ready_pods)
    _snapshot["scooter_conversations_per_pod"] = float(per_pod)
    _snapshot["scooter_agent_host_replicas_desired"] = float(target)


def _render(db_unreadable_s: float) -> bytes:
    lines: list[str] = []
    gauges = {**_snapshot, "scooter_controller_db_unreadable_seconds": db_unreadable_s}
    for name, value in gauges.items():
        lines.append(f"# TYPE {name} gauge")
        lines.append(f"{name} {value}")
    return ("\n".join(lines) + "\n").encode()


class _Server(ThreadingHTTPServer):
    db_unreadable_seconds: Callable[[], float]
    db_unreadable_limit_s: float


class _Handler(BaseHTTPRequestHandler):
    server: _Server

    def do_GET(self) -> None:  # noqa: N802 (stdlib signature)
        unreadable_s = self.server.db_unreadable_seconds()
        if self.path == "/healthz":
            if 0 < self.server.db_unreadable_limit_s < unreadable_s:
                self.send_response(503)
                self.end_headers()
                self.wfile.write(f"conversations rows unreadable for {unreadable_s:.0f}s\n".encode())
                return
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"ok\n")
            return
        if self.path != "/metrics":
            self.send_response(404)
            self.end_headers()
            return
        body = _render(unreadable_s)
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; version=0.0.4")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        pass  # silence per-request stderr logging


def serve(
    port: int,
    stop: threading.Event,
    db_unreadable_seconds: Callable[[], float],
    db_unreadable_limit_s: float,
) -> _Server | None:
    """Start the /metrics server in a daemon thread, logging and swallowing a bind failure.

    :param db_unreadable_seconds: how long the conversations rows have been unreadable.
    :param db_unreadable_limit_s: past this, /healthz fails; 0 disables the check.
    """

    try:
        httpd = _Server(("0.0.0.0", port), _Handler)
    except OSError as e:
        logger.warning(
            "metrics server failed to bind",
            extra={**_C, "port": port, "error": format_error(e), "metrics_enabled": False},
        )
        return None
    httpd.db_unreadable_seconds = db_unreadable_seconds
    httpd.db_unreadable_limit_s = db_unreadable_limit_s

    def _run() -> None:
        httpd.timeout = 1.0
        while not stop.is_set():
            httpd.handle_request()
        httpd.server_close()

    threading.Thread(target=_run, name="metrics", daemon=True).start()
    logger.info("metrics serving", extra={**_C, "port": port, "path": "/metrics"})
    return httpd
