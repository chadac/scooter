"""RefreshingTokenSource asks the host for a new token, and HttpProxy retries a refused request once."""

from __future__ import annotations

import asyncio
import base64
import json
import time

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from scooter_broker_lib.sources import refreshing
from scooter_broker_lib.sources.refreshing import RefreshingTokenSource, jwt_exp
from scooter_broker_lib.transports.http_proxy import HttpProxy
from scooter_broker_lib.types import Identity, Provider, RefreshableSource

IDENT = Identity("c1", "ns", "system:serviceaccount:ns:sandbox-c1")
REFRESH = "http://host.example.com:47321"
ENDPOINT = f"{REFRESH}/snow-tokens/session"


def _jwt(exp: float) -> str:
    enc = lambda d: base64.urlsafe_b64encode(json.dumps(d).encode()).rstrip(b"=").decode()  # noqa: E731
    return f"{enc({'alg': 'none'})}.{enc({'exp': exp})}.sig"


@pytest.fixture
def clock(monkeypatch):
    t = {"now": 1000.0}

    async def sleep(s: float) -> None:
        t["now"] += s

    monkeypatch.setattr(refreshing, "_now", lambda: t["now"])
    monkeypatch.setattr(refreshing, "_sleep", sleep)
    return t


class Host:
    """The host's refresh endpoint: records each POST and writes `new` (if any) to the token file."""

    def __init__(self, path, new: str | None = None, status: int = 202) -> None:
        self.path, self.new, self.status, self.calls = path, new, status, []

    def __call__(self, req: httpx.Request) -> httpx.Response:
        self.calls.append(str(req.url))
        if self.new is not None and self.status < 300:
            self.path.write_text(self.new)
        return httpx.Response(self.status)

    def factory(self, **kw) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(self), **kw)


def _source(path, host: Host, **kw) -> RefreshingTokenSource:
    return RefreshingTokenSource(path, secret="snow-tokens", key="session", refresh_url=REFRESH,
                                 client_factory=host.factory, **kw)


def test_jwt_exp():
    assert jwt_exp(_jwt(123)) == 123
    assert jwt_exp("dapi-pat") is None and jwt_exp("a.b.c") is None


@pytest.mark.parametrize("initial", [None, "expiring"])
async def test_a_missing_or_expiring_token_is_refreshed_before_the_request(tmp_path, clock, initial):
    p = tmp_path / "token"
    if initial:
        p.write_text(_jwt(time.time() + 30))
    fresh = _jwt(time.time() + 3600)
    host = Host(p, fresh)
    assert (await _source(p, host).get(IDENT)).value == fresh
    assert host.calls == [ENDPOINT]


@pytest.mark.parametrize("token", ["opaque-pat", "valid-jwt"])
async def test_a_usable_token_is_not_refreshed(tmp_path, clock, token):
    p = tmp_path / "token"
    tok = _jwt(time.time() + 3600) if token == "valid-jwt" else token
    p.write_text(tok)
    host = Host(p, "other")
    assert (await _source(p, host).get(IDENT)).value == tok and host.calls == []


async def test_without_a_refresh_url_it_is_a_file_token(tmp_path, clock):
    src = RefreshingTokenSource(tmp_path / "token", secret="s", key="k")
    assert src.endpoint == "" and (await src.get(IDENT)).kind == "none"
    assert await src.refresh("") is False


async def test_the_endpoint_quotes_secret_and_key(tmp_path):
    src = RefreshingTokenSource(tmp_path / "t", secret="a b", key="c/d", refresh_url=REFRESH + "/")
    assert src.endpoint == f"{REFRESH}/a%20b/c%2Fd"


async def test_no_new_token_falls_back_then_backs_off(tmp_path, clock):
    p = tmp_path / "token"
    old = _jwt(time.time() + 10)
    p.write_text(old)
    host = Host(p)
    src = _source(p, host, refresh_timeout=10)
    assert (await src.get(IDENT)).value == old
    t = clock["now"]
    assert (await src.get(IDENT)).value == old and clock["now"] == t, "the backoff answers without waiting"
    assert len(host.calls) == 1
    clock["now"] += 61
    await src.get(IDENT)
    assert len(host.calls) == 2


@pytest.mark.parametrize("status", [404, 500])
async def test_a_refused_request_fails_without_waiting(tmp_path, clock, status):
    p = tmp_path / "token"
    host = Host(p, "new", status=status)
    t = clock["now"]
    assert await _source(p, host).refresh("") is False
    assert clock["now"] == t and not p.exists()


async def test_an_unreachable_host_fails_fast(tmp_path, clock):
    def refuse(req):
        raise httpx.ConnectError("refused")

    src = RefreshingTokenSource(tmp_path / "token", secret="s", key="k", refresh_url=REFRESH,
                                client_factory=lambda **kw: httpx.AsyncClient(transport=httpx.MockTransport(refuse), **kw))
    assert await src.refresh("") is False


async def test_concurrent_requests_share_one_refresh(tmp_path):
    p = tmp_path / "token"
    p.write_text("old")
    calls = []

    async def handler(req):
        calls.append(req.url)
        await asyncio.sleep(0.05)
        p.write_text("new")
        return httpx.Response(202)

    src = RefreshingTokenSource(p, secret="s", key="k", refresh_url=REFRESH, poll_interval=0.01,
                                client_factory=lambda **kw: httpx.AsyncClient(transport=httpx.MockTransport(handler), **kw))
    assert await asyncio.gather(src.refresh("old"), src.refresh("old"), src.refresh("old")) == [True] * 3
    assert len(calls) == 1


def test_from_settings_reads_the_broker_option(monkeypatch, tmp_path):
    monkeypatch.setenv("CREDENTIAL_REFRESH_URL", REFRESH)
    monkeypatch.setenv("CREDENTIAL_REFRESH_TIMEOUT", "42")
    src = RefreshingTokenSource.from_settings(tmp_path / "t", "snow-tokens", "session", kind="header")
    assert (src.endpoint, src.refresh_timeout, src.kind) == (ENDPOINT, 42, "header")
    assert isinstance(src, RefreshableSource)


# --- HttpProxy: retry once after a 401 -------------------------------------------


def _proxy(monkeypatch, path, upstream_ok: set[str], host: Host) -> tuple[TestClient, list[str]]:
    """An HttpProxy whose upstream accepts only the tokens in `upstream_ok`; returns the client and the tokens it saw."""
    seen: list[str] = []
    real_send = httpx.AsyncClient.send

    async def send(self, request, **kw):
        if request.url.host == "host.example.com":
            return await real_send(self, request, **kw)
        tok = request.headers.get("authorization", "").removeprefix("Bearer ")
        seen.append(tok)
        assert request.content == b'{"q": 1}', "the body is resent"
        return httpx.Response(200 if tok in upstream_ok else 401, json={"token": tok}, request=request)

    monkeypatch.setattr(httpx.AsyncClient, "send", send)
    src = _source(path, host)
    provider = Provider(name="snow", credential=src, transports=[HttpProxy(upstream="https://snow.example.com")])

    async def authed() -> Identity:
        return IDENT

    app = FastAPI()
    app.include_router(provider.transports[0].routes(provider, authed=authed), prefix="/snow")
    return TestClient(app), seen


def test_a_refused_token_is_refreshed_and_the_request_retried_once(monkeypatch, tmp_path, clock):
    p = tmp_path / "token"
    p.write_text("old")
    host = Host(p, "new")
    client, seen = _proxy(monkeypatch, p, {"new"}, host)
    r = client.post("/snow/v1/query", content=b'{"q": 1}')
    assert r.status_code == 200 and r.json() == {"token": "new"}
    assert seen == ["old", "new"] and host.calls == [ENDPOINT]


def test_a_failed_refresh_relays_the_401(monkeypatch, tmp_path, clock):
    p = tmp_path / "token"
    p.write_text("old")
    host = Host(p)
    client, seen = _proxy(monkeypatch, p, set(), host)
    r = client.post("/snow/v1/query", content=b'{"q": 1}')
    assert r.status_code == 401 and seen == ["old"] and host.calls == [ENDPOINT]


def test_a_second_401_is_not_retried_again(monkeypatch, tmp_path, clock):
    p = tmp_path / "token"
    p.write_text("old")
    host = Host(p, "also-bad")
    client, seen = _proxy(monkeypatch, p, set(), host)
    assert client.post("/snow/v1/query", content=b'{"q": 1}').status_code == 401
    assert seen == ["old", "also-bad"] and len(host.calls) == 1
