"""The approvals construct: decide once, gate the approve verb, expire, and raise cards."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta

import httpx
import pytest
from fastapi import FastAPI, HTTPException

from scooter_broker_lib.approvals import (
    Approvals,
    Approver,
    Card,
    CardGate,
    ConditionsUnmet,
    Decision,
    HostCards,
    TooManyPending,
    set_card_gate,
)
from scooter_broker_lib.owner import OwnerResolver
from scooter_broker_lib.store import StoreConfig
from scooter_broker_lib.testing import create_schema, sqlite_config
from scooter_schema.broker import Base
from scooter_broker_lib.types import Identity

CONV = "c-1"


@dataclass
class Thing:
    title: str


class RecordingCards:
    def __init__(self) -> None:
        self.raised: list[dict] = []
        self.withdrawn: list[str] = []

    async def raise_(self, conversation_id, contrib, card):
        self.raised.append({"conversation_id": conversation_id, "contrib": contrib, **card})

    async def withdraw(self, conversation_id, contrib, request_id):
        self.withdrawn.append(request_id)


async def _approvals(**kw) -> tuple[Approvals[Thing], RecordingCards]:
    cards = RecordingCards()
    a = Approvals(contrib="echo", kind="echo.thing", payload=Thing,
                  render=lambda r: Card(f"Do {r.payload.title}?", {"title": r.payload.title}), **kw)
    a.configure(sqlite_config(), cards)
    await create_schema(a, Base)

    @a.on("approve")
    async def _(req, who):
        return Decision(f"approved {req.payload.title}", {"by": who.id})

    @a.on("deny")
    async def _(req, who):
        return Decision("denied")

    return a, cards


def _client(a: Approvals, *, approver: bool = True) -> httpx.AsyncClient:
    async def authed() -> Identity:
        return Identity(conversation_id="", namespace="t", service_account="sa", is_approver=approver)

    class _P:
        name = "echo"

    app = FastAPI()
    app.include_router(a.routes(_P(), authed=authed), prefix="/echo")
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://broker")


def _as(who: str) -> dict:
    return {"approver": {"id": who, "email": f"{who}@x"}}


async def test_request_raises_a_card_and_lists_as_pending():
    a, cards = await _approvals()
    req = await a.request(CONV, Thing("x"), owner="alice")
    assert cards.raised == [{"conversation_id": CONV, "contrib": "echo", "request_id": req.id,
                             "message": "Do x?", "kind": "echo.thing", "data": {"title": "x"}}]
    async with _client(a) as c:
        r = await c.get("/echo/approvals/pending", params={"conversation_id": CONV})
    assert [x["request_id"] for x in r.json()["requests"]] == [req.id]


async def test_owner_approves_once_and_the_agent_is_told():
    a, _ = await _approvals()
    req = await a.request(CONV, Thing("x"), owner="alice")
    async with _client(a) as c:
        assert (await c.post(f"/echo/approvals/{req.id}/can-approve", json=_as("alice"))).json() == {"can_approve": True, "pending": True, "reason": None}
        r = await c.post(f"/echo/approvals/{req.id}/approve", json=_as("alice"))
        assert r.json() == {"by": "alice", "status": "approve", "agent_message": "approved x"}
        # A second click races the first, which stands.
        assert (await c.post(f"/echo/approvals/{req.id}/deny", json=_as("alice"))).status_code == 409
        pending = await c.get("/echo/approvals/pending", params={"conversation_id": CONV})
    assert pending.json() == {"requests": []}
    assert (await a.get(req.id)).decided_by == "alice"


async def test_only_may_approve_can_press_the_gated_verb_but_anyone_can_deny():
    a, _ = await _approvals()
    req = await a.request(CONV, Thing("x"), owner="alice")
    async with _client(a) as c:
        assert (await c.post(f"/echo/approvals/{req.id}/can-approve", json=_as("bob"))).json() == {"can_approve": False, "pending": True, "reason": "not_eligible"}
        assert (await c.post(f"/echo/approvals/{req.id}/approve", json=_as("bob"))).status_code == 403
        assert (await a.get(req.id)).status == "pending"
        assert (await c.post(f"/echo/approvals/{req.id}/deny", json=_as("bob"))).json()["agent_message"] == "denied"


async def test_routes_take_approver_callers_only():
    a, _ = await _approvals()
    async with _client(a, approver=False) as c:
        assert (await c.get("/echo/approvals/pending", params={"conversation_id": CONV})).status_code == 403


async def test_an_answer_needs_an_approver_and_a_known_verb():
    a, _ = await _approvals()
    req = await a.request(CONV, Thing("x"), owner="alice")
    async with _client(a) as c:
        assert (await c.post(f"/echo/approvals/{req.id}/approve", json={})).status_code == 400
        assert (await c.post(f"/echo/approvals/{req.id}/maybe", json=_as("alice"))).status_code == 400
        assert (await c.post("/echo/approvals/nope/approve", json=_as("alice"))).status_code == 404


async def test_an_expired_request_leaves_pending_and_tells_the_agent_when_answered():
    a, _ = await _approvals(expires_after=timedelta(0))
    req = await a.request(CONV, Thing("x"), owner="alice")
    assert await a.pending(conversation_id=CONV) == []
    async with _client(a) as c:
        assert (await c.post(f"/echo/approvals/{req.id}/can-approve", json=_as("alice"))).json() == {"can_approve": False, "pending": False, "reason": "not_pending"}
        r = await c.post(f"/echo/approvals/{req.id}/approve", json=_as("alice"))
    assert r.json()["status"] == "expired" and "expired" in r.json()["agent_message"]
    assert (await a.get(req.id)).status == "expired"


async def test_an_unknown_request_is_not_pending_rather_than_refused():
    a, _ = await _approvals()
    async with _client(a) as c:
        r = await c.post("/echo/approvals/nope/can-approve", json=_as("alice"))
    assert r.json() == {"can_approve": False, "pending": False, "reason": "not_pending"}


async def test_max_pending_counts_open_requests_per_conversation():
    a, _ = await _approvals(max_pending=1)
    await a.request(CONV, Thing("x"), owner="alice")
    with pytest.raises(TooManyPending):
        await a.request(CONV, Thing("y"), owner="alice")
    await a.request("c-2", Thing("y"), owner="alice")


async def test_a_failing_handler_marks_the_request_failed_and_says_so():
    a, _ = await _approvals()

    @a.on("approve")
    async def _(req, who):
        raise RuntimeError("router down")

    req = await a.request(CONV, Thing("x"), owner="alice")
    out = await a.answer(req.id, "approve", Approver("alice"))
    assert out["status"] == "failed" and out["agent_message"].endswith("failed: router down")
    assert (await a.get(req.id)).status == "failed"


async def test_withdraw_retires_the_request_and_its_card():
    a, cards = await _approvals()
    req = await a.request(CONV, Thing("x"), owner="alice")
    await a.withdraw(req)
    await a.withdraw(req)
    assert cards.withdrawn == [req.id]
    assert (await a.get(req.id)).status == "withdrawn"
    assert await a.pending(owner="alice") == []


async def test_host_cards_retry_a_5xx_then_post_the_card():
    calls: list[httpx.Request] = []

    def handle(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return httpx.Response(503 if len(calls) == 1 else 202)

    cards = HostCards("http://host", transport=httpx.MockTransport(handle))
    await cards.raise_(CONV, "echo", {"request_id": "r1", "message": "m"})
    assert [c.url.path for c in calls] == [f"/conversations/{CONV}/approvals/echo"] * 2


async def test_contribs_sharing_the_table_see_only_their_own_requests(tmp_path):
    config = StoreConfig(dsn=f"sqlite+aiosqlite:///{tmp_path}/broker.db")
    mine, theirs = (
        Approvals(contrib=c, kind=f"{c}.thing", payload=Thing, render=lambda r: Card("?"))
        for c in ("echo", "other")
    )
    for a in (mine, theirs):
        a.configure(config)
        a.on("approve")(lambda req, who: _decided())
    await create_schema(mine, Base)
    req = await mine.request(CONV, Thing("x"), owner="alice")

    assert await theirs.pending(conversation_id=CONV) == []
    assert await theirs.get(req.id) is None
    with pytest.raises(HTTPException) as e:
        await theirs.answer(req.id, "approve", Approver("alice"))
    assert e.value.status_code == 404
    assert [r.id for r in await mine.pending(conversation_id=CONV)] == [req.id]


async def _decided() -> Decision:
    return Decision("approved")


def _sealed_gate(sealed: bool) -> CardGate:
    async def fetch(_cid: str):
        return {"owner": "alice", "visibility": "private", "authors": [{"user": "alice"}], "sealed": sealed}
    return CardGate.build({"echo.thing": ["sealed"]}, OwnerResolver(fetch))


@pytest.fixture
def gate():
    yield set_card_gate
    set_card_gate(CardGate())


async def test_a_kind_that_requires_sealed_is_refused_in_an_unsealed_conversation(gate):
    gate(_sealed_gate(False))
    a, cards = await _approvals()
    with pytest.raises(ConditionsUnmet, match="seal_conversation"):
        await a.request(CONV, Thing("x"), owner="alice")
    assert cards.raised == [] and await a.pending(conversation_id=CONV) == []


async def test_a_kind_that_requires_sealed_is_raised_in_a_sealed_conversation(gate):
    gate(_sealed_gate(True))
    a, cards = await _approvals()
    await a.request(CONV, Thing("x"), owner="alice")
    assert len(cards.raised) == 1


async def test_pending_drops_cards_whose_conditions_no_longer_hold(gate):
    gate(_sealed_gate(True))
    a, _ = await _approvals()
    await a.request(CONV, Thing("x"), owner="alice")
    gate(_sealed_gate(False))
    async with _client(a) as c:
        r = await c.get("/echo/approvals/pending", params={"conversation_id": CONV})
    assert r.json()["requests"] == []


def test_an_unknown_condition_fails_at_startup():
    with pytest.raises(ValueError, match="owner-only"):
        CardGate.build({"echo.thing": ["owner-only"]}, None)


async def test_a_card_result_reaches_the_verb_handler():
    a, _ = await _approvals()
    seen = []

    @a.on("done")
    async def _(req, who):
        seen.append(req.result)
        return Decision("ok")

    req = await a.request(CONV, Thing("x"), owner="alice")
    async with _client(a) as c:
        r = await c.post(f"/echo/approvals/{req.id}/done", json={**_as("alice"), "result": {"changed": ["key"]}})
    assert r.status_code == 200 and seen == [{"changed": ["key"]}]


async def test_a_result_must_be_a_small_object():
    a, _ = await _approvals()
    req = await a.request(CONV, Thing("x"), owner="alice")
    async with _client(a) as c:
        bad = await c.post(f"/echo/approvals/{req.id}/approve", json={**_as("alice"), "result": ["x"]})
        big = await c.post(f"/echo/approvals/{req.id}/approve", json={**_as("alice"), "result": {"x": "y" * 20000}})
    assert (bad.status_code, big.status_code) == (400, 413)


async def test_inbox_lists_requests_the_approver_owns_or_may_decide():
    a, _ = await _approvals(may_approve=lambda r, who: who.id in {r.owner, "boss"})
    alices = await a.request(CONV, Thing("x"), owner="alice", summary="  Fixing   the\nbuild. ")
    bobs = await a.request("c-2", Thing("y"), owner="bob")
    async with _client(a) as c:
        boss = (await c.post("/echo/approvals/inbox", json=_as("boss"))).json()["requests"]
        alice = (await c.post("/echo/approvals/inbox", json=_as("alice"))).json()["requests"]
        carol = (await c.post("/echo/approvals/inbox", json=_as("carol"))).json()["requests"]
    assert [(r["request_id"], r["mine"], r["can_decide"]) for r in boss] == [(alices.id, False, True), (bobs.id, False, True)]
    assert boss[0] | {"created_at": 0, "expires_at": 0} == {
        "request_id": alices.id, "message": "Do x?", "kind": "echo.thing", "data": {"title": "x"},
        "contrib": "echo", "conversation_id": CONV, "owner": "alice", "created_at": 0, "expires_at": 0,
        "summary": "Fixing the build.", "mine": False, "can_decide": True,
    }
    assert [(r["request_id"], r["mine"]) for r in alice] == [(alices.id, True)]
    assert carol == []


async def test_inbox_shows_owners_requests_they_cannot_decide():
    a, _ = await _approvals(may_approve=lambda r, who: who.id == "boss")
    req = await a.request(CONV, Thing("x"), owner="alice")
    rows = await a.inbox(Approver("alice"))
    assert [(r["request_id"], r["mine"], r["can_decide"]) for r in rows] == [(req.id, True, False)]


async def test_inbox_leaves_out_decided_and_expired_requests():
    a, _ = await _approvals(expires_after=timedelta(milliseconds=-1))
    await a.request(CONV, Thing("old"), owner="alice")
    b, _ = await _approvals()
    req = await b.request(CONV, Thing("x"), owner="alice")
    await b.answer(req.id, "deny", Approver("alice"))
    assert await a.inbox(Approver("alice")) == []
    assert await b.inbox(Approver("alice")) == []


async def test_a_long_summary_is_cut_to_the_limit():
    a, _ = await _approvals()
    req = await a.request(CONV, Thing("x"), owner="alice", summary="word " * 200)
    assert len(req.summary) == 300 and req.summary.endswith("…")


async def test_inbox_drops_requests_whose_conditions_no_longer_hold(gate):
    gate(_sealed_gate(True))
    a, _ = await _approvals()
    await a.request(CONV, Thing("x"), owner="alice")
    gate(_sealed_gate(False))
    assert await a.inbox(Approver("alice")) == []


async def test_a_card_carries_its_summary_once_set():
    a, cards = await _approvals()
    await a.request(CONV, Thing("x"), owner="alice", summary="Fixing the build.")
    assert cards.raised[0]["summary"] == "Fixing the build."


async def test_the_summary_route_fills_a_missing_summary_only():
    a, _ = await _approvals()
    bare = await a.request(CONV, Thing("x"), owner="alice")
    written = await a.request(CONV, Thing("y"), owner="alice", summary="The agent's own.")
    async with _client(a) as c:
        r = await c.post(f"/echo/approvals/{bare.id}/summary", json={"summary": " Deploying\nthe  docs. "})
        assert r.json() == {"updated": True}
        assert (await c.post(f"/echo/approvals/{written.id}/summary", json={"summary": "other"})).json() == {"updated": False}
        assert (await c.post(f"/echo/approvals/{bare.id}/summary", json={"summary": "again"})).json() == {"updated": False}
        assert (await c.post(f"/echo/approvals/{bare.id}/summary", json={})).status_code == 400
    assert (await a.get(bare.id)).summary == "Deploying the docs."
    assert (await a.get(written.id)).summary == "The agent's own."


async def test_a_decided_request_keeps_no_late_summary():
    a, _ = await _approvals()
    req = await a.request(CONV, Thing("x"), owner="alice")
    await a.answer(req.id, "deny", Approver("alice"))
    assert not await a.describe(req.id, "late")
    assert (await a.get(req.id)).summary is None


async def test_the_summary_route_takes_approver_callers_only():
    a, _ = await _approvals()
    req = await a.request(CONV, Thing("x"), owner="alice")
    async with _client(a, approver=False) as c:
        assert (await c.post(f"/echo/approvals/{req.id}/summary", json={"summary": "x"})).status_code == 403
