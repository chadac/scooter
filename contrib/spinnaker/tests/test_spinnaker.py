"""spinnaker: Gate interception, the Cookie credential, and the read-only Gate policy."""

from __future__ import annotations

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from scooter_broker_lib.forge import DENY_HEADER, find_forge_hosts
from scooter_broker_lib.forge.policy import ForgeRequest
from scooter_broker_lib.transports.http_proxy import HttpProxy
from scooter_broker_lib.types import Identity
from scooter_contrib_spinnaker.broker_provider import GatePolicy, gate_segments, spinnaker

IDENT = Identity(conversation_id="c", namespace="ns", service_account="sa")


@pytest.fixture
def env(monkeypatch, tmp_path):
    cookie = tmp_path / "cookie"
    monkeypatch.setenv("SPINNAKER_GATE_URL", "https://gate.example.com/")
    monkeypatch.setenv("SPINNAKER_SESSION_FILE", str(cookie))
    monkeypatch.delenv("SPINNAKER_ALLOW_WRITES", raising=False)
    return monkeypatch, cookie


def _req(method, path="/pipelines/x"):
    return ForgeRequest(identity=IDENT, provider="spinnaker", via="forge-proxy", method=method,
                        host="gate.example.com", path=path, kind="api")


async def _check(policy, method, path="/pipelines/x"):
    return await policy.check(_req(method, path))


def test_gate_is_intercepted_whole_and_proxied(env):
    p = spinnaker()
    assert p.enabled and p.name == "spinnaker"
    (h,) = find_forge_hosts(p).hosts
    assert (h.host, h.api_prefixes) == ("gate.example.com", ("/",))
    (proxy,) = [t for t in p.transports if isinstance(t, HttpProxy)]
    assert proxy.upstream == "https://gate.example.com"


async def test_the_session_goes_out_as_a_cookie_header(env):
    _, cookie = env
    cookie.write_text("SESSION=abc\n")
    req = httpx.Request("GET", "https://gate.example.com/applications")
    (await spinnaker().credential.get(IDENT)).inject(req)
    assert req.headers["cookie"] == "SESSION=abc"


async def test_a_missing_session_sends_no_cookie(env):
    req = httpx.Request("GET", "https://gate.example.com/applications")
    (await spinnaker().credential.get(IDENT)).inject(req)
    assert "cookie" not in req.headers


@pytest.mark.parametrize("method", ["GET", "HEAD", "OPTIONS"])
async def test_reads_pass(env, method):
    assert (await _check(spinnaker().forge_policy, method)).allowed


@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE"])
async def test_writes_are_refused_by_default(env, method):
    d = await _check(spinnaker().forge_policy, method)
    assert not d.allowed and "read-only" in d.reason


@pytest.mark.parametrize("path", [
    "/pipelines/01H/evaluateExpression",
    "/pipelines/01H/stage1/evaluateExpression",
    "/pipelines/01H/EVALUATEEXPRESSION",
    "/proxies/jenkins/job/build",
    "/auth/logout",
])
async def test_gets_that_act_are_refused(env, path):
    assert not (await _check(spinnaker().forge_policy, "GET", path)).allowed


@pytest.mark.parametrize("path", [
    "/auth%2Flogout",
    "/auth%252Flogout",
    "/auth/%6Cogout",
    "/pipelines/01H/evaluate%45xpression",
    "/%70roxies/x",
    "/pipelines/x%25252525252F",  # still changing after the decode limit
])
async def test_encoded_paths_are_decoded_until_stable(env, path):
    assert not (await _check(spinnaker().forge_policy, "GET", path)).allowed


@pytest.mark.parametrize("path", [
    "/auth;x=1/logout",
    "/pipelines/01H;jsessionid=1/evaluateExpression",
    "/pipelines/01H%3Bx",
    "/applications/../auth/logout",
    "/pipelines\\01H",
])
async def test_matrix_params_and_dot_segments_are_refused(env, path):
    d = await _check(spinnaker().forge_policy, "GET", path)
    assert not d.allowed and "plain path" in d.reason


async def test_allow_writes_lets_writes_through_but_never_logout(env):
    mp, _ = env
    mp.setenv("SPINNAKER_ALLOW_WRITES", "true")
    pol = spinnaker().forge_policy
    assert (await _check(pol, "POST", "/pipelines/app/deploy")).allowed
    assert (await _check(pol, "GET", "/pipelines/01H/evaluateExpression")).allowed
    assert not (await _check(pol, "POST", "/auth/logout")).allowed
    assert not (await _check(pol, "GET", "/auth;a/logout")).allowed


def test_a_gate_under_a_path_matches_below_it():
    assert gate_segments("/gate/Auth/Logout", "/gate") == ["auth", "logout"]
    assert gate_segments("/pipelines/x", "/gate") == ["pipelines", "x"]


async def test_a_gate_under_a_path_refuses_its_logout():
    assert not (await GatePolicy(base="/gate").check(_req("GET", "/gate/auth/logout"))).allowed


def test_disabled_without_a_gate(env):
    mp, _ = env
    mp.setenv("SPINNAKER_GATE_URL", "")
    p = spinnaker()
    assert not p.enabled and p.transports == []


def test_a_post_through_agent_broker_is_refused_with_the_policy_header(env, monkeypatch):
    """End to end through the /spinnaker/* http-proxy: GET reaches Gate, POST never leaves."""
    _, cookie = env
    cookie.write_text("SESSION=abc")
    seen = []

    async def handler(request: httpx.Request) -> httpx.Response:
        seen.append((request.method, request.url.path, request.headers.get("cookie")))
        return httpx.Response(200, json={"id": "01H", "status": "SUCCEEDED"})

    real = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient",
                        lambda *a, **k: real(*a, **{**k, "transport": httpx.MockTransport(handler)}))
    p = spinnaker()
    (proxy,) = [t for t in p.transports if isinstance(t, HttpProxy)]
    app = FastAPI()
    app.include_router(proxy.routes(p, lambda: IDENT), prefix="/spinnaker")
    client = TestClient(app)

    r = client.get("/spinnaker/pipelines/01H")
    assert r.status_code == 200 and r.json()["status"] == "SUCCEEDED"
    r = client.post("/spinnaker/pipelines/app/deploy", json={})
    assert r.status_code == 403 and "read-only" in r.headers[DENY_HEADER]
    assert seen == [("GET", "/pipelines/01H", "SESSION=abc")]
