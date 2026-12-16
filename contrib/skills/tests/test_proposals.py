"""An agent only proposes personal skill sources; the user's Approve writes them."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from scooter_broker_lib.mcp import ToolContext, gate_for
from scooter_broker_lib.owner import OwnerResolver
from scooter_broker_lib.testing import create_schema, sqlite_config
from scooter_broker_lib.types import Identity, Provider
from scooter_contrib_skills import mcp_tools
from scooter_contrib_skills.approvals import source_approvals
from scooter_contrib_skills.store import SkillSourceStore, _Base
from scooter_schema.broker import Base

VIEWS = {
    "alice-private": {"owner": "alice", "visibility": "private", "authors": []},
    "alice-shared": {"owner": "alice", "visibility": "shared"},
}

TOOLS = ("user_skill_sources_list", "user_skill_source_propose", "user_skill_source_remove")
REPO = "anthropics/skills"


async def fetch(conv: str):
    return VIEWS.get(conv)


@dataclass
class FakeCards:
    raised: list[dict] = field(default_factory=list)
    withdrawn: list[str] = field(default_factory=list)

    async def raise_(self, conversation_id: str, contrib: str, card: dict) -> None:
        self.raised.append({**card, "conversation_id": conversation_id})

    async def withdraw(self, conversation_id: str, contrib: str, request_id: str) -> None:
        self.withdrawn.append(request_id)


@pytest.fixture
def cards():
    return FakeCards()


@pytest.fixture
async def store():
    s = SkillSourceStore(sqlite_config())
    await create_schema(s, _Base)
    return s


@pytest.fixture
async def changes(store, cards):
    c = source_approvals(store)
    c.configure(sqlite_config(), cards)
    await create_schema(c, Base)
    mcp_tools.configure(store, OwnerResolver(fetch, ttl=0), c)
    yield c
    mcp_tools.configure(None, None)


@pytest.fixture
def app(changes):
    caller: dict[str, Identity] = {}

    async def authed() -> Identity:
        return caller["identity"]

    a = FastAPI()
    a.include_router(changes.routes(Provider(name="skills", transports=[changes]), authed), prefix="/skills")
    a.state.caller = caller
    return a


async def decide(app, request_id: str, verb: str = "approve", user: str = "alice") -> dict:
    app.state.caller["identity"] = Identity(
        conversation_id="", namespace="ns", service_account="agent-host", is_approver=True
    )
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://broker") as c:
        r = await c.post(f"/skills/approvals/{request_id}/{verb}", json={"approver": {"id": user}})
    return r.json()


@dataclass
class _Links:
    async def list(self) -> list[dict[str, Any]]:
        return []


def ctx(conversation: str) -> ToolContext:
    return ToolContext(
        identity=Identity(conversation_id=conversation, namespace="agent-sandbox", service_account="sandbox"),
        provider=Provider(name="skills", transports=[]),
        upstream=None,  # type: ignore[arg-type]
        links=_Links(),
    )


async def propose(conv="alice-private", kind="github", spec=REPO, skills=(), summary="Anthropic's skills."):
    return await mcp_tools.user_skill_source_propose(
        kind=kind, spec=spec, skills=list(skills), summary=summary, ctx=ctx(conv),
    )


async def test_tools_are_listed_only_in_the_owners_private_conversation(changes):
    for tool in TOOLS:
        gate = gate_for(tool)
        assert gate is not None, tool
        assert await gate(ctx("alice-private"))
        assert not await gate(ctx("alice-shared"))


async def test_a_proposal_writes_nothing_until_approved(app, store, cards):
    got = await propose(skills=["pdf"])
    assert not got.is_error, got.text
    assert await store.list("alice") == []
    [c] = cards.raised
    assert c["kind"] == "skills.source"
    assert c["data"] == {"op": "put", "kind": "github", "spec": REPO, "summary": "Anthropic's skills.",
                         "skills": ["pdf"], "before": None}
    assert "approved" in (await decide(app, c["request_id"]))["agent_message"]
    [src] = await store.list("alice")
    assert (src.kind, src.spec, src.skills) == ("github", REPO, ("pdf",))


async def test_deny_and_a_strangers_approve_write_nothing(app, store, cards):
    await propose()
    await decide(app, cards.raised[0]["request_id"], user="mallory")
    await decide(app, cards.raised[0]["request_id"], "deny")
    assert await store.list("alice") == []


async def test_a_change_to_an_existing_source_updates_its_filter(app, store, cards):
    await store.create("alice", kind="github", spec=REPO, skills=())
    await propose(skills=["pdf", "docx"])
    assert cards.raised[0]["data"]["before"] == []
    await decide(app, cards.raised[0]["request_id"])
    [src] = await store.list("alice")
    assert src.skills == ("pdf", "docx")


async def test_approve_refuses_once_the_source_changed(app, store, cards):
    await propose()
    await store.create("alice", kind="github", spec=REPO, skills=("x",))
    r = await decide(app, cards.raised[0]["request_id"])
    assert r["status"] == "failed" and "changed after" in r["agent_message"]


async def test_remove_needs_a_source_and_approval(app, store, cards):
    missing = await mcp_tools.user_skill_source_remove(kind="github", spec=REPO, summary="Unused.", ctx=ctx("alice-private"))
    assert missing.is_error
    await store.create("alice", kind="github", spec=REPO, skills=())
    assert not (await mcp_tools.user_skill_source_remove(kind="github", spec=REPO, summary="Unused.", ctx=ctx("alice-private"))).is_error
    assert len(await store.list("alice")) == 1
    await decide(app, cards.raised[0]["request_id"])
    assert await store.list("alice") == []


async def test_a_second_proposal_replaces_the_first(cards, changes):
    await propose(skills=["a"])
    await propose(skills=["b"])
    assert cards.withdrawn == [cards.raised[0]["request_id"]]
    [p] = await changes.pending(owner="alice")
    assert p.payload.skills == ["b"]


@pytest.mark.parametrize("kw,why", [
    ({"kind": "npm"}, "kind must be"),
    ({"spec": "-rf /"}, "owner/repo"),
    ({"skills": ["../x"]}, "not a skill name"),
    ({"summary": ""}, "summary is required"),
])
async def test_a_malformed_proposal_is_refused(cards, changes, kw, why):
    got = await propose(**kw)
    assert got.is_error and why in got.text, got.text
    assert cards.raised == []


async def test_an_unchanged_source_is_not_proposed(store, cards, changes):
    await store.create("alice", kind="github", spec=REPO, skills=())
    assert (await propose()).is_error
    assert cards.raised == []
