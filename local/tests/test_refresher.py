"""`scooter-local refresher`: which requests start a refresh, and what each answers."""

import importlib.util
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

spec = importlib.util.spec_from_file_location("refresher", os.environ["REFRESHER"])
refresher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(refresher)

KEYS = {("snow-tokens", "session"), ("databricks-tokens", "dev")}


class Clock:
    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now


def wait_until(cond, timeout: float = 5) -> None:
    end = time.monotonic() + timeout
    while not cond():
        if time.monotonic() > end:
            raise AssertionError("timed out")
        time.sleep(0.01)


class RefresherTest(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = Path(tempfile.mkdtemp())
        self.gate = self.dir / "gate"
        self.runs = self.dir / "runs"
        # Appends its arguments, then blocks until the test opens the gate.
        script = f'echo "$*" >> {self.runs}; while [ ! -e {self.gate} ]; do sleep 0.01; done'
        self.clock = Clock()
        self.r = refresher.Refresher(KEYS, ["bash", "-c", script, "refresh"], cooldown=30, clock=self.clock)

    def runs_seen(self) -> list[str]:
        return self.runs.read_text().splitlines() if self.runs.exists() else []

    def finish(self) -> None:
        self.gate.touch()
        wait_until(lambda: not self.r.running)
        self.gate.unlink()

    def test_unknown_keys_are_refused(self) -> None:
        self.assertEqual(self.r.request("other", "token"), 404)
        self.assertEqual(self.r.request("snow-tokens", "dev"), 404)
        self.assertEqual(self.runs_seen(), [])

    def test_a_running_refresh_is_joined_then_cooled_down(self) -> None:
        self.assertEqual(self.r.request("snow-tokens", "session"), 202)
        self.assertEqual(self.r.request("snow-tokens", "session"), 202)
        wait_until(lambda: self.runs_seen())
        # Another key runs alongside.
        self.assertEqual(self.r.request("databricks-tokens", "dev"), 202)
        self.finish()
        self.assertEqual(sorted(self.runs_seen()), ["databricks-tokens dev", "snow-tokens session"])
        self.clock.now += 29
        self.assertEqual(self.r.request("snow-tokens", "session"), 429)
        self.clock.now += 2
        self.assertEqual(self.r.request("snow-tokens", "session"), 202)
        self.finish()
        self.assertEqual(self.runs_seen().count("snow-tokens session"), 2)


class HttpTest(unittest.TestCase):
    def setUp(self) -> None:
        self.calls: list[tuple[str, str]] = []
        outer = self

        class Fake:
            def request(self, secret, key):
                outer.calls.append((secret, key))
                return 202 if (secret, key) in KEYS else 404

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), refresher.handler(Fake()))
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_port}"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def status(self, method: str, path: str) -> int:
        try:
            with urllib.request.urlopen(urllib.request.Request(self.base + path, method=method, data=b"" if method == "POST" else None)) as r:
                return r.status
        except urllib.error.HTTPError as e:
            with e:
                return e.code

    def test_routes(self) -> None:
        self.assertEqual(self.status("POST", "/snow-tokens/session"), 202)
        self.assertEqual(self.status("POST", "/databricks%2Dtokens/dev"), 202)
        self.assertEqual(self.status("POST", "/snow-tokens"), 404)
        self.assertEqual(self.status("POST", "/a/b/c"), 404)
        self.assertEqual(self.status("GET", "/healthz"), 200)
        self.assertEqual(self.calls, [("snow-tokens", "session"), ("databricks-tokens", "dev")])

    def test_keys_of(self) -> None:
        self.assertEqual(refresher.keys_of({"a": {"x": {}, "y": {}}, "b": {"z": {}}}), {("a", "x"), ("a", "y"), ("b", "z")})


if __name__ == "__main__":
    sys.exit(unittest.main())
