"""The forge proxy retries a request once after a 401 when the provider's credential can be refreshed."""

from __future__ import annotations

import ssl

import httpx
import pytest

from broker.forge.ca import LeafIssuer, generate_ca
from broker.forge.proxy import ForgeProxy, build_routes
from scooter_broker_lib.forge import ForgeHost, ForgeHosts
from scooter_broker_lib.types import Credential, Identity, Provider

IDENT = Identity(conversation_id="c1", namespace="ns", service_account="system:serviceaccount:ns:sandbox-c1")
HOST = "api.example.com"


class Source:
    """A refreshable credential whose refresh swaps in `new`, or fails when it is None."""

    def __init__(self, new: str | None) -> None:
        self.token, self.new, self.refreshes = "old", new, []

    async def get(self, identity, request=None) -> Credential:
        return Credential(kind="bearer", value=self.token)

    async def refresh(self, stale: str) -> bool:
        self.refreshes.append(stale)
        if self.new is None:
            return False
        self.token = self.new
        return True


class _Unread(httpx.AsyncByteStream):
    def __init__(self, data: bytes) -> None:
        self.data = data

    async def __aiter__(self):
        yield self.data


@pytest.fixture(scope="module")
def ca():
    return generate_ca([HOST])


bodies: list[bytes] = []


@pytest.fixture
async def make(ca):
    started: list[ForgeProxy] = []

    async def make(source: Source) -> tuple[ForgeProxy, list[str]]:
        seen: list[str] = []
        bodies.clear()

        async def handler(request: httpx.Request) -> httpx.Response:
            bodies.append(await request.aread())
            tok = request.headers.get("authorization", "")
            seen.append(tok)
            body = b"ok" if tok == "Bearer new" else b"expired"
            return httpx.Response(200 if body == b"ok" else 401,
                                  headers={"content-length": str(len(body))}, stream=_Unread(body))

        provider = Provider(name="api", credential=source,
                            transports=[ForgeHosts(hosts=[ForgeHost(HOST, api_prefixes=("/",))])])

        async def authenticate(token: str) -> Identity:
            return IDENT

        proxy = ForgeProxy(build_routes([provider]), LeafIssuer(ca), authenticate,
                           upstream=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
        await proxy.start("127.0.0.1", 0)
        started.append(proxy)
        return proxy, seen

    yield make
    for p in started:
        await p.close()


def _client(proxy: ForgeProxy, ca) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        proxy=httpx.Proxy(f"http://127.0.0.1:{proxy.port}", headers={"Proxy-Authorization": "Bearer sa"}),
        verify=ssl.create_default_context(cadata=ca.cert_pem.decode()),
    )


async def test_a_refused_get_is_retried_with_the_new_token(make, ca):
    src = Source("new")
    proxy, seen = await make(src)
    async with _client(proxy, ca) as c:
        r = await c.get(f"https://{HOST}/v1/things")
    assert (r.status_code, r.content) == (200, b"ok")
    assert seen == ["Bearer old", "Bearer new"] and src.refreshes == ["old"]


async def test_a_failed_refresh_relays_the_original_401(make, ca):
    src = Source(None)
    proxy, seen = await make(src)
    async with _client(proxy, ca) as c:
        r = await c.get(f"https://{HOST}/v1/things")
        assert (r.status_code, r.content) == (401, b"expired")
        # The connection is still usable afterwards.
        assert (await c.get(f"https://{HOST}/v1/other")).status_code == 401
    assert seen == ["Bearer old"] * 2 and src.refreshes == ["old", "old"]


async def test_a_streamed_body_is_not_replayed(make, ca):
    src = Source("new")
    proxy, seen = await make(src)
    async with _client(proxy, ca) as c:
        r = await c.post(f"https://{HOST}/v1/upload", content=b"payload")
    assert r.status_code == 401 and seen == ["Bearer old"] and src.refreshes == []


async def test_a_signed_comment_is_retried_signed(make, ca, monkeypatch):
    monkeypatch.setenv("SCOOTER_COMMENT_SIGNATURE", "-- bot")
    src = Source("new")
    proxy, seen = await make(src)
    async with _client(proxy, ca) as c:
        r = await c.post(f"https://{HOST}/repos/o/r/issues/1/comments", json={"body": "hi"})
    assert (r.status_code, r.content) == (200, b"ok")
    assert seen == ["Bearer old", "Bearer new"]
    assert len(bodies) == 2 and bodies[0] == bodies[1] and b"-- bot" in bodies[1]


class SignInSource(Source):
    """A source whose upstream redirects a refused credential to sign in rather than answering 401."""

    def refused(self, response: httpx.Response) -> bool:
        return response.status_code in (401, 302)


async def test_a_redirect_the_source_counts_as_refused_is_retried(ca):
    seen: list[str] = []

    async def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.headers.get("authorization", ""))
        if request.headers.get("authorization") != "Bearer new":
            return httpx.Response(302, headers={"location": "https://sso.example.com/authorize", "content-length": "0"},
                                  stream=_Unread(b""))
        return httpx.Response(200, headers={"content-length": "2"}, stream=_Unread(b"ok"))

    src = SignInSource("new")
    provider = Provider(name="api", credential=src,
                        transports=[ForgeHosts(hosts=[ForgeHost(HOST, api_prefixes=("/",))])])

    async def authenticate(token: str) -> Identity:
        return IDENT

    proxy = ForgeProxy(build_routes([provider]), LeafIssuer(ca), authenticate,
                       upstream=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    await proxy.start("127.0.0.1", 0)
    try:
        async with _client(proxy, ca) as c:
            r = await c.get(f"https://{HOST}/api/v1/dags")
        assert (r.status_code, r.content) == (200, b"ok")
        assert seen == ["Bearer old", "Bearer new"] and src.refreshes == ["old"]
    finally:
        await proxy.close()
