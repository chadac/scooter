"""The HTTP API every replica serves, for the router only."""

from __future__ import annotations

import hashlib
import json
import logging
import re
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Callable

from .approvals import ApiError, Approvals, Approver
from .cards import Cards

logger = logging.getLogger(__name__)
_C = {"component": "api"}

# Set by the router only; client copies are stripped.
USER_HEADER = "X-Scooter-User"
EMAIL_HEADER = "X-Scooter-User-Email"
# The router's service-account token (services/conversation-router/callerauth.go).
CALLER_TOKEN_HEADER = "X-Scooter-Caller-Token"
# Matches services/conversation-router/userassertion.go.
ASSERTION_HEADER = "X-Scooter-User-Assertion"

_MAX_BODY = 64 * 1024
_ANSWER = re.compile(r"^/approval-inbox/([^/]+)/([^/]+)$")
_RAISE = re.compile(r"^/conversations/([^/]+)/approvals/([^/]+)$")
_WITHDRAW = re.compile(r"^/conversations/([^/]+)/approvals/([^/]+)/([^/]+)$")

# Token to service-account username; empty when unauthenticated.
Review = Callable[[str], str]


class CallerAuth:
    """Admits only allowlisted service accounts, caching each review briefly."""

    def __init__(self, review: Review, allowed: set[str], ttl_s: float = 60.0, now=time.monotonic) -> None:
        self._review, self._allowed, self._ttl, self._now = review, allowed, ttl_s, now
        self._cache: dict[str, tuple[float, str]] = {}
        self._lock = threading.Lock()

    def caller(self, token: str | None) -> str | None:
        """The admitted caller's SA username, or None."""
        token = (token or "").strip()
        if not token:
            return None
        key = hashlib.sha256(token.encode()).hexdigest()
        with self._lock:
            hit = self._cache.get(key)
        if hit and hit[0] > self._now():
            username = hit[1]
        else:
            try:
                username = self._review(token)
            except Exception as err:  # noqa: BLE001
                logger.warning("caller token review failed", extra={**_C, "error": str(err)})
                return None
            with self._lock:
                if len(self._cache) > 1024:
                    self._cache.clear()
                self._cache[key] = (self._now() + self._ttl, username)
        return username if username in self._allowed else None


class AdmitAll:
    """Admits every caller: the kube-less dev stack, which has no TokenReview."""

    def caller(self, token: str | None) -> str | None:
        return "dev"


def k8s_review(*audiences: str) -> Review:
    """TokenReview against the apiserver, pinned to `audiences`."""
    from kubernetes import client

    api = client.AuthenticationV1Api()
    wanted = [a for a in audiences if a] or None

    def review(token: str) -> str:
        spec = client.V1TokenReviewSpec(token=token, audiences=wanted)
        status = api.create_token_review(client.V1TokenReview(spec=spec)).status
        return (status.user.username or "") if status and status.authenticated and status.user else ""

    return review


@dataclass
class HttpBroker:
    """The broker's control API, as this controller's service account."""

    url: str
    token_path: str
    timeout_s: float = 10.0

    def post(self, path: str, approver: Approver, result: dict | None = None) -> tuple[int, str]:
        headers = {"Content-Type": "application/json"}
        try:
            with open(self.token_path) as f:
                headers["Authorization"] = f"Bearer {f.read().strip()}"
        except FileNotFoundError:
            pass  # local/dev: no broker auth
        if approver.assertion:
            headers[ASSERTION_HEADER] = approver.assertion
        body = json.dumps({"approver": approver.body(), **({"result": result} if result else {})}).encode()
        req = urllib.request.Request(self.url.rstrip("/") + path, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout_s) as res:
                return res.status, res.read().decode(errors="replace")
        except urllib.error.HTTPError as err:
            return err.code, err.read().decode(errors="replace")


def _bearer(value: str | None) -> str | None:
    scheme, _, token = (value or "").partition(" ")
    return token.strip() if scheme.lower() == "bearer" else None


def make_handler(
    auth: CallerAuth | AdmitAll,
    approvals: Approvals | None,
    cards: Cards | None = None,
    services: CallerAuth | AdmitAll | None = None,
) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args) -> None:  # http.server logs to stderr otherwise
            pass

        def _send(self, status: int, payload: dict) -> None:
            data = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _approver(self) -> Approver | None:
            user = (self.headers.get(USER_HEADER) or "").strip()
            if not user:
                return None
            email = (self.headers.get(EMAIL_HEADER) or "").strip() or None
            assertion = (self.headers.get(ASSERTION_HEADER) or "").strip() or None
            return Approver(id=user, email=email, assertion=assertion)

        def _admit(self, anonymous: str) -> Approver | None:
            """The approver, or None once an error response is sent."""
            if auth.caller(self.headers.get(CALLER_TOKEN_HEADER)) is None:
                self._send(401, {"error": "unauthorized"})
                return None
            approver = self._approver()
            if approver is None:
                self._send(403, {"error": anonymous})
            return approver

        def _admit_service(self) -> bool:
            """True for a platform service via the router; else sends the error."""
            if auth.caller(self.headers.get(CALLER_TOKEN_HEADER)) is None:
                self._send(401, {"error": "unauthorized"})
                return False
            if services is None or services.caller(_bearer(self.headers.get("Authorization"))) is None:
                self._send(403, {"error": "only a platform service may call this"})
                return False
            return True

        def _body(self) -> dict | None:
            """The JSON object body, or None once an error response is sent."""
            length = int(self.headers.get("Content-Length") or 0)
            if length > _MAX_BODY:
                self._send(413, {"error": "body too large"})
                return None
            try:
                body = json.loads(self.rfile.read(length) or b"{}")
            except json.JSONDecodeError:
                body = None
            if not isinstance(body, dict):
                self._send(400, {"error": "a JSON object body is required"})
                return None
            return body

        def _card(self, act: Callable[[Cards], object]) -> None:
            if not self._admit_service():
                return
            if cards is None:
                self._send(503, {"error": "the controller has no database for cards"})
                return
            try:
                act(cards)
            except ApiError as err:
                self._send(err.status, {"error": str(err)})
                return
            except Exception as err:  # noqa: BLE001
                logger.exception("card write failed", extra={**_C, "path": self.path})
                self._send(500, {"error": f"could not queue the card ({err}); please try again"})
                return
            self._send(202, {"ok": True})

        def do_DELETE(self) -> None:  # noqa: N802
            m = _WITHDRAW.match(self.path.split("?", 1)[0])
            if not m:
                self._send(404, {"error": "not found"})
                return
            key, contrib, request_id = (urllib.request.unquote(g) for g in m.groups())
            self._card(lambda c: c.withdraw(key, contrib, request_id))

        def _raise(self, m: re.Match) -> None:
            if (body := self._body()) is None:
                return
            key, contrib = (urllib.request.unquote(g) for g in m.groups())
            self._card(lambda c: c.raise_card(key, contrib, body))

        def do_GET(self) -> None:  # noqa: N802
            path = self.path.split("?", 1)[0]
            if path in ("/healthz", "/readyz"):
                self._send(200, {"ok": True})
                return
            if path != "/approval-inbox":
                self._send(404, {"error": "not found"})
                return
            if (approver := self._admit("sign in to see your approvals")) is None:
                return
            if approvals is None:
                self._send(200, {"requests": [], "unavailable": []})
                return
            self._send(200, approvals.inbox(approver))

        def do_POST(self) -> None:  # noqa: N802
            path = self.path.split("?", 1)[0]
            if raised := _RAISE.match(path):
                self._raise(raised)
                return
            m = _ANSWER.match(path)
            if not m:
                self._send(404, {"error": "not found"})
                return
            if (approver := self._admit("sign in to answer approvals")) is None:
                return
            if approvals is None:
                self._send(404, {"error": "no approvals inbox"})
                return
            if (body := self._body()) is None:
                return
            option = body.get("optionId")
            if not isinstance(option, str) or not option:
                self._send(400, {"error": "optionId required"})
                return
            result = body.get("result")
            contrib, request_id = (urllib.request.unquote(g) for g in m.groups())
            try:
                approvals.answer(approver, contrib, request_id, option, result if isinstance(result, dict) else None)
            except ApiError as err:
                self._send(err.status, {"error": str(err)})
                return
            except Exception as err:  # noqa: BLE001
                logger.exception("approval answer failed", extra={**_C, "contrib": contrib, "request_id": request_id})
                self._send(500, {"error": f"could not record the answer ({err}); please try again"})
                return
            self._send(200, {"answered": True})

    return Handler


def serve(
    port: int,
    auth: CallerAuth | AdmitAll,
    approvals: Approvals | None,
    stop: threading.Event,
    cards: Cards | None = None,
    services: CallerAuth | AdmitAll | None = None,
) -> ThreadingHTTPServer:
    """Serve on a daemon thread until `stop` is set."""
    server = ThreadingHTTPServer(("", port), make_handler(auth, approvals, cards, services))
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, name="api", daemon=True).start()
    threading.Thread(target=lambda: (stop.wait(), server.shutdown()), name="api-stop", daemon=True).start()
    logger.info("api listening", extra={**_C, "port": port})
    return server
