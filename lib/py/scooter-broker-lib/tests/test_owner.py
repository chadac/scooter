"""Personal credentials go only to a private conversation's owner, and every doubt resolves to nobody."""

from __future__ import annotations

import asyncio

import httpx
import pytest

from scooter_broker_lib.owner import OwnerResolver, agent_host_fetcher
from scooter_broker_lib.types import Identity


def ident(conv: str, owner: str | None = None) -> Identity:
    return Identity(conversation_id=conv, namespace="ns", service_account=f"sa-{conv}", owner=owner)


class Views:
    """A fake agent-host: conversation id -> view, counting fetches."""

    def __init__(self, views: dict[str, dict]):
        self.views = views
        self.calls = 0
        self.fail = False

    async def __call__(self, conv: str):
        self.calls += 1
        if self.fail:
            raise httpx.ConnectError("down")
        return self.views.get(conv)


class Clock:
    def __init__(self) -> None:
        self.t = 0.0

    def __call__(self) -> float:
        return self.t


@pytest.fixture
def views() -> Views:
    return Views({
        "priv": {"owner": "alice", "visibility": "private", "authors": []},
        "shared": {"owner": "alice", "visibility": "shared"},
        "legacy": {"owner": "alice"},
    })


async def test_a_private_conversation_acts_as_its_owner(views):
    assert await OwnerResolver(views).acting_user(ident("priv")) == "alice"


async def test_a_shared_conversation_acts_as_nobody_even_with_an_owner(views):
    r = OwnerResolver(views)
    assert await r.acting_user(ident("shared")) is None
    assert await r.acting_user(ident("shared", owner="alice")) is None


async def test_a_private_conversation_written_only_by_its_owner_acts_as_them(views):
    views.views["mine"] = {"owner": "alice", "visibility": "private", "authors": [{"kind": "user", "author": "alice", "user": "alice"}]}
    assert await OwnerResolver(views).acting_user(ident("mine")) == "alice"


@pytest.mark.parametrize(
    "author",
    [
        {"kind": "user", "author": "bob", "user": "bob"},
        {"kind": "identity", "author": "i-1", "user": None},
        {"kind": "identity", "author": "i-2", "user": "bob"},
        {"kind": "unknown", "author": "", "user": None},
        {"kind": "identity", "author": "i-3"},
    ],
)
async def test_any_other_author_taints_a_private_conversation(views, author):
    views.views["tainted"] = {
        "owner": "alice",
        "visibility": "private",
        "authors": [{"kind": "user", "author": "alice", "user": "alice"}, author],
    }
    assert await OwnerResolver(views).acting_user(ident("tainted")) is None


async def test_an_owners_linked_account_does_not_taint(views):
    views.views["linked"] = {"owner": "alice", "visibility": "private", "authors": [{"kind": "identity", "author": "i-1", "user": "alice"}]}
    assert await OwnerResolver(views).acting_user(ident("linked")) == "alice"


@pytest.mark.parametrize("authors", [None, "x", [1], {"user": "alice"}])
async def test_a_view_without_readable_authors_counts_as_tainted(views, authors):
    view = {"owner": "alice", "visibility": "private"}
    if authors is not None:
        view["authors"] = authors
    views.views["opaque"] = view
    assert await OwnerResolver(views).acting_user(ident("opaque")) is None


async def test_a_view_without_visibility_counts_as_shared(views):
    assert await OwnerResolver(views).acting_user(ident("legacy")) is None


async def test_an_unknown_conversation_acts_as_nobody(views):
    assert await OwnerResolver(views).acting_user(ident("nope")) is None


async def test_a_failed_lookup_acts_as_nobody_and_is_retried(views):
    r = OwnerResolver(views)
    views.fail = True
    assert await r.acting_user(ident("priv")) is None
    views.fail = False
    assert await r.acting_user(ident("priv")) == "alice"


async def test_a_turn_to_shared_is_seen_after_the_ttl(views):
    clock = Clock()
    r = OwnerResolver(views, ttl=10, clock=clock)
    assert await r.acting_user(ident("priv")) == "alice"
    views.views["priv"]["visibility"] = "shared"
    clock.t = 5
    assert await r.acting_user(ident("priv")) == "alice"
    assert views.calls == 1
    clock.t = 11
    assert await r.acting_user(ident("priv")) is None


async def test_concurrent_misses_share_one_fetch(views):
    release = asyncio.Event()
    inner = Views(views.views)

    async def slow(conv: str):
        await release.wait()
        return await inner(conv)

    r = OwnerResolver(slow)
    calls = [asyncio.create_task(r.acting_user(ident("priv"))) for _ in range(3)]
    await asyncio.sleep(0)
    release.set()
    assert await asyncio.gather(*calls) == ["alice"] * 3
    assert inner.calls == 1


async def test_a_cancelled_caller_does_not_fail_a_shared_fetch(views):
    release = asyncio.Event()

    async def slow(conv: str):
        await release.wait()
        return await views(conv)

    r = OwnerResolver(slow)
    first = asyncio.create_task(r.acting_user(ident("priv")))
    second = asyncio.create_task(r.acting_user(ident("priv")))
    await asyncio.sleep(0)
    first.cancel()
    release.set()
    assert await second == "alice"
    assert views.calls == 1


async def test_the_agent_host_fetcher_reads_the_conversation_view():
    def handler(req: httpx.Request) -> httpx.Response:
        if req.url.path == "/conversations/priv":
            return httpx.Response(200, json={"owner": "alice", "visibility": "private", "authors": []})
        return httpx.Response(404, json={"error": "not found"})

    fetch = agent_host_fetcher("http://agent-host/", transport=httpx.MockTransport(handler))
    r = OwnerResolver(fetch)
    assert await r.acting_user(ident("priv")) == "alice"
    assert await r.acting_user(ident("gone")) is None


async def test_the_agent_host_fetcher_keeps_one_client(monkeypatch):
    import scooter_broker_lib.owner as owner_mod

    built: list[httpx.AsyncClient] = []

    class Counting(httpx.AsyncClient):
        def __init__(self, *a, **kw):
            super().__init__(*a, **kw)
            built.append(self)

    tokens = iter(["one", "two"])
    monkeypatch.setattr(owner_mod.httpx, "AsyncClient", Counting)
    monkeypatch.setattr(owner_mod, "router_headers", lambda: {"Authorization": f"Bearer {next(tokens)}"})
    seen: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req.headers["authorization"])
        return httpx.Response(200, json={"owner": "alice", "visibility": "private", "authors": []})

    fetch = agent_host_fetcher("http://agent-host", transport=httpx.MockTransport(handler))
    await fetch("a")
    await fetch("b")
    assert len(built) == 1
    # A rotated router token is read on every lookup.
    assert seen == ["Bearer one", "Bearer two"]


async def test_a_5xx_from_the_agent_host_acts_as_nobody():
    fetch = agent_host_fetcher("http://agent-host", transport=httpx.MockTransport(lambda _: httpx.Response(502)))
    assert await OwnerResolver(fetch).acting_user(ident("priv")) is None


async def test_a_grant_only_for_the_owner_of_a_private_conversation(views):
    r = OwnerResolver(views)
    grant = await r.grant(ident("priv"))
    assert grant is not None and grant.user == "alice" and grant.via == "private-conversation"
    assert await r.grant(ident("shared", owner="alice")) is None
    assert await r.grant(ident("nope")) is None
