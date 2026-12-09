"""`scooter-local refresher`: the host end of the broker's credential refresh.

The broker (scooter_broker_lib.sources.refreshing) POSTs /<secret>/<key> when a token in
scooter.local.credentials is missing, about to expire, or refused. This answers 202 and
runs `scooter-local refresh <secret> <key>` in the background, which may open a browser
sign-in; the broker then watches the mounted Secret for the new value.

One run per key at a time. A key whose last run ended under `--cooldown` seconds ago
answers 429, so a dismissed sign-in is not reopened for every queued request. Only
configured keys are accepted, and nothing but a status code goes back.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote


class Refresher:
    def __init__(self, keys: set[tuple[str, str]], command: list[str], cooldown: float = 30,
                 clock=time.monotonic) -> None:
        self.keys, self.command, self.cooldown, self.clock = keys, command, cooldown, clock
        self.lock = threading.Lock()
        self.running: set[tuple[str, str]] = set()
        self.ended: dict[tuple[str, str], float] = {}

    def request(self, secret: str, key: str) -> int:
        """Start a refresh of secret/key unless one is running or just ran; the HTTP status to answer."""
        k = (secret, key)
        if k not in self.keys:
            return 404
        with self.lock:
            if k in self.running:
                return 202
            if k in self.ended and self.clock() - self.ended[k] < self.cooldown:
                return 429
            self.running.add(k)
        threading.Thread(target=self._run, args=k, daemon=True).start()
        return 202

    def _run(self, secret: str, key: str) -> None:
        try:
            code = subprocess.run([*self.command, secret, key], stdin=subprocess.DEVNULL).returncode
            log(f"{secret}/{key}: refresh {'done' if code == 0 else f'failed ({code})'}")
        except OSError as e:
            log(f"{secret}/{key}: refresh could not start: {e}")
        finally:
            with self.lock:
                self.running.discard((secret, key))
                self.ended[(secret, key)] = self.clock()


def log(msg: str) -> None:
    print(f"[scooter-local refresher] {msg}", file=sys.stderr, flush=True)


def handler(refresher: Refresher) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        def _answer(self, status: int) -> None:
            self.send_response(status)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_POST(self) -> None:  # noqa: N802
            parts = self.path.split("?", 1)[0].strip("/").split("/")
            if len(parts) != 2:
                return self._answer(404)
            secret, key = (unquote(p) for p in parts)
            status = refresher.request(secret, key)
            log(f"POST {secret}/{key} -> {status}")
            self._answer(status)

        def do_GET(self) -> None:  # noqa: N802
            self._answer(200 if self.path == "/healthz" else 404)

        def log_message(self, format: str, *args) -> None:
            pass

    return Handler


def keys_of(credentials: dict) -> set[tuple[str, str]]:
    return {(s, k) for s, ks in credentials.items() for k in ks}


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(prog="scooter-local refresher")
    ap.add_argument("--addr", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=47321)
    ap.add_argument("--credentials", required=True, help="scooter.local.credentials as JSON")
    ap.add_argument("--cooldown", type=float, default=30)
    ap.add_argument("command", nargs="+", help="run with <secret> <key> appended")
    a = ap.parse_args(argv)
    with open(a.credentials) as f:
        refresher = Refresher(keys_of(json.load(f)), a.command, a.cooldown)
    server = ThreadingHTTPServer((a.addr, a.port), handler(refresher))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
