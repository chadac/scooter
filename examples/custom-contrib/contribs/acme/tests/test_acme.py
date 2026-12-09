"""acme: interception, the token, and the read-only policy, against the pinned Scooter."""

from __future__ import annotations

import httpx
import pytest

from scooter_broker_lib.forge import find_forge_hosts
from scooter_broker_lib.forge.policy import ForgeRequest
from scooter_broker_lib.transports.http_proxy import HttpProxy
from scooter_broker_lib.types import Identity
from scooter_contrib_acme.broker_provider import acme

IDENT = Identity(conversation_id="c", namespace="ns", service_account="sa")


@pytest.fixture
def token(monkeypatch, tmp_path):
    path = tmp_path / "token"
    monkeypatch.setenv("ACME_URL", "https://api.acme.example/")
    monkeypatch.setenv("ACME_TOKEN_FILE", str(path))
    return path


async def _allowed(method: str) -> bool:
    req = ForgeRequest(identity=IDENT, provider="acme", via="forge-proxy", method=method,
                       host="api.acme.example", path="/v1/issues/1", kind="api")
    return (await acme().forge_policy.check(req)).allowed


def test_the_host_is_intercepted_and_proxied(token):
    p = acme()
    assert p.enabled
    (h,) = find_forge_hosts(p).hosts
    assert h.host == "api.acme.example"
    (proxy,) = [t for t in p.transports if isinstance(t, HttpProxy)]
    assert proxy.upstream == "https://api.acme.example"


async def test_the_token_is_reread_per_request(token):
    req = httpx.Request("GET", "https://api.acme.example/v1/issues")
    token.write_text("one\n")
    (await acme().credential.get(IDENT)).inject(req)
    assert req.headers["authorization"] == "Bearer one"
    token.write_text("two\n")
    (await acme().credential.get(IDENT)).inject(req)
    assert req.headers["authorization"] == "Bearer two"


@pytest.mark.parametrize("method,ok", [("GET", True), ("HEAD", True), ("POST", False), ("DELETE", False)])
async def test_reads_only(token, method, ok):
    assert await _allowed(method) is ok


def test_disabled_without_a_url(token, monkeypatch):
    monkeypatch.setenv("ACME_URL", "")
    assert not acme().enabled
