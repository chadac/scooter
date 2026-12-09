"""MethodAllowList and decoded_path: the request policy tokenproxy and read-only contribs build on."""

from __future__ import annotations

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from scooter_broker_lib.forge import (
    DENY_HEADER,
    READ_ONLY_METHODS,
    ForgeRequest,
    MethodAllowList,
    api_forge_request,
    decoded_path,
)
from scooter_broker_lib.transports.http_proxy import HttpProxy
from scooter_broker_lib.types import Identity, Provider

IDENT = Identity(conversation_id="c1", namespace="ns", service_account="system:serviceaccount:ns:sandbox-c1")


def req(method: str, path: str = "/api/items") -> ForgeRequest:
    return ForgeRequest(
        identity=IDENT, provider="repo", via="http-proxy", method=method,
        host="repo.example.com", path=path, kind="api",
    )


@pytest.mark.parametrize(("raw", "want"), [
    ("/job/a%20b/api/json", "/job/a b/api/json"),
    ("/api/items", "/api/items"),
    ("/api/%2e%2e/admin", None),
    ("/api/../admin", None),
    ("/api/./items", None),
    ("/api%2fadmin", None),
    ("/api%5Cadmin", None),
    ("/api/%ff", None),
    ("/job/a%2520b", "/job/a b"),
    ("/api/%252e%252e/admin", None),
    ("/api/%25252F", None),
    ("/api/x%25252525252520", None),
    ("/api/items;jsessionid=1", None),
    ("/api\\items", None),
])
def test_decoded_path(raw, want):
    assert decoded_path(raw) == want


@pytest.mark.parametrize("method", sorted(READ_ONLY_METHODS))
async def test_read_only_allows_reads(method):
    assert (await MethodAllowList.read_only().check(req(method))).allowed


@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE", "PROPFIND"])
async def test_read_only_denies_everything_else_naming_the_service(method):
    d = await MethodAllowList.read_only(label="artifacts").check(req(method))
    assert not d.allowed
    assert d.reason == f"{method} not allowed: artifacts is limited to GET, HEAD, OPTIONS"


async def test_methods_are_case_insensitive():
    policy = MethodAllowList(frozenset({"get", "propfind"}))
    assert (await policy.check(req("PROPFIND"))).allowed
    assert (await policy.check(req("get"))).allowed
    assert "repo is limited to GET, PROPFIND" in (await policy.check(req("PUT"))).reason


async def test_allow_pairs_match_the_method_and_decoded_path_prefix():
    policy = MethodAllowList.read_only(allow=[("post", "/api/search")])
    assert (await policy.check(req("POST", "/api/search/items"))).allowed
    assert (await policy.check(req("POST", "/api/%73earch"))).allowed
    assert not (await policy.check(req("PUT", "/api/search"))).allowed
    assert not (await policy.check(req("POST", "/api/items"))).allowed


@pytest.mark.parametrize("path", ["/api/search/../admin", "/api/search/%2e%2e/admin", "/api/search%2f..%2fadmin"])
async def test_an_ambiguous_path_never_matches_an_allow_pair(path):
    policy = MethodAllowList.read_only(allow=[("POST", "/api/search")])
    assert not (await policy.check(req("POST", path))).allowed


def test_a_provider_with_a_policy_and_no_forge_hosts_still_gets_a_request():
    url = httpx.URL("http://inventory.tools.svc.cluster.local:8080/items")
    bare = Provider(name="inventory", transports=[])
    assert api_forge_request(bare, IDENT, via="mcp", method="GET", url=url) is None
    policed = Provider(name="inventory", transports=[], forge_policy=MethodAllowList.read_only())
    fr = api_forge_request(policed, IDENT, via="mcp", method="delete", url=url)
    assert fr is not None
    assert (fr.method, fr.host, fr.path, fr.kind) == ("DELETE", "inventory.tools.svc.cluster.local", "/items", "api")


def _proxy(monkeypatch, sent: list[httpx.Request]) -> TestClient:
    async def send(self, request, **kw):
        sent.append(request)
        return httpx.Response(200, json={"ok": True})

    monkeypatch.setattr(httpx.AsyncClient, "send", send)
    provider = Provider(
        name="inventory",
        transports=[HttpProxy(upstream="http://inventory.tools.svc.cluster.local:8080")],
        forge_policy=MethodAllowList.read_only(label="inventory"),
    )

    async def authed() -> Identity:
        return IDENT

    app = FastAPI()
    app.include_router(provider.transports[0].routes(provider, authed=authed), prefix="/inventory")
    return TestClient(app)


def test_http_proxy_refuses_a_write_on_a_plain_http_provider(monkeypatch):
    sent: list[httpx.Request] = []
    client = _proxy(monkeypatch, sent)
    r = client.post("/inventory/items", json={"name": "x"})
    assert r.status_code == 403
    assert r.headers[DENY_HEADER] == "POST not allowed: inventory is limited to GET, HEAD, OPTIONS"
    assert r.json() == {"message": "denied by the Scooter forge policy: " + r.headers[DENY_HEADER]}
    assert sent == []
    assert client.get("/inventory/items").status_code == 200
    assert [s.method for s in sent] == ["GET"]
