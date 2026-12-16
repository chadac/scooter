"""An agent only proposes changes to the user's personal skills; the user's Approve applies them."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from scooter_broker_lib.mcp import ToolContext, gate_for
from scooter_broker_lib.owner import OwnerResolver
from scooter_broker_lib.testing import create_schema, sqlite_config
from scooter_broker_lib.types import Identity, Provider
from scooter_contrib_selfconfig import mcp_tools
from scooter_contrib_selfconfig.approvals import change_approvals
from scooter_contrib_selfconfig.host import HostSkills, Rejected, Skill
from scooter_schema.broker import Base

VIEWS = {
    "alice-private": {"owner": "alice", "visibility": "private", "authors": []},
    "alice-private-2": {"owner": "alice", "visibility": "private", "authors": []},
    "alice-shared": {"owner": "alice", "visibility": "shared"},
}

TOOLS = ("user_skills_list", "user_skill_get", "user_skill_propose", "user_skill_remove")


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


@dataclass
class FakeSkills:
    """The agent-host's skills, per owner, as HostSkills reads and writes them."""

    rows: dict[str, dict[str, Skill]] = field(default_factory=dict)
    builtin: list[str] = field(default_factory=list)

    async def list(self, owner: str) -> tuple[list[Skill], list[str]]:
        return sorted(self.rows.get(owner, {}).values(), key=lambda s: s.name), self.builtin

    async def get(self, owner: str, name: str) -> Skill | None:
        return self.rows.get(owner, {}).get(name)

    async def put(self, owner: str, name: str, description: str, body: str) -> None:
        if "forbidden" in body:
            raise Rejected("your skills would total too many bytes")
        self.rows.setdefault(owner, {})[name] = Skill(name, description, body, True)

    async def delete(self, owner: str, name: str) -> bool:
        return self.rows.get(owner, {}).pop(name, None) is not None


@pytest.fixture
def cards():
    return FakeCards()


@pytest.fixture
def skills():
    return FakeSkills()


@pytest.fixture
async def changes(skills, cards):
    c = change_approvals(skills)  # type: ignore[arg-type]
    c.configure(sqlite_config(), cards)
    await create_schema(c, Base)
    mcp_tools.configure(skills, OwnerResolver(fetch, ttl=0), c)  # type: ignore[arg-type]
    yield c
    mcp_tools.configure(None, None)


@pytest.fixture
def app(changes):
    caller: dict[str, Identity] = {}

    async def authed() -> Identity:
        return caller["identity"]

    a = FastAPI()
    a.include_router(changes.routes(Provider(name="selfconfig", transports=[changes]), authed), prefix="/selfconfig")
    a.state.caller = caller
    return a


def as_approver(app) -> AsyncClient:
    """The agent-host relaying a user's answer."""
    app.state.caller["identity"] = Identity(
        conversation_id="", namespace="ns", service_account="agent-host", is_approver=True
    )
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://broker")


def answer(user: str) -> dict:
    return {"approver": {"id": user, "email": f"{user}@example.com", "name": user}}


@dataclass
class _Links:
    async def list(self) -> list[dict[str, Any]]:
        return []


def ctx(conversation: str) -> ToolContext:
    return ToolContext(
        identity=Identity(conversation_id=conversation, namespace="agent-sandbox", service_account="sandbox"),
        provider=Provider(name="selfconfig", transports=[]),
        upstream=None,  # type: ignore[arg-type]
        links=_Links(),
    )


async def propose(conv="alice-private", name="acme", description="When in acme/app.", body="Run make check.",
                  summary="Keeps acme's checks in every conversation."):
    return await mcp_tools.user_skill_propose(
        name=name, description=description, body=body, summary=summary, ctx=ctx(conv),
    )


async def decide(app, request_id: str, verb: str = "approve", user: str = "alice") -> dict:
    async with as_approver(app) as c:
        r = await c.post(f"/selfconfig/approvals/{request_id}/{verb}", json=answer(user))
    return r.json()


async def test_tools_are_listed_only_in_the_owners_private_conversation(changes):
    for tool in TOOLS:
        gate = gate_for(tool)
        assert gate is not None, tool
        assert await gate(ctx("alice-private"))
        assert not await gate(ctx("alice-shared"))
        assert not await gate(ctx("unknown"))


async def test_tools_are_unlisted_when_unconfigured():
    mcp_tools.configure(None, None)
    assert not await gate_for("user_skill_propose")(ctx("alice-private"))


async def test_a_proposal_raises_a_card_and_writes_nothing(skills, cards, changes):
    got = await propose()
    assert not got.is_error and "approval" in got.text, got.text
    assert await skills.get("alice", "acme") is None
    [c] = cards.raised
    assert (c["conversation_id"], c["kind"]) == ("alice-private", "selfconfig.change")
    assert c["data"]["summary"] == "Keeps acme's checks in every conversation."
    assert c["data"]["after"] == {"description": "When in acme/app.", "body": "Run make check."}
    assert c["data"]["before"] is None
    listed = await mcp_tools.user_skills_list(ctx=ctx("alice-private"))
    assert "Awaiting the user's approval: put acme" in listed.text


async def test_approve_installs_it(app, skills, cards):
    await propose()
    r = await decide(app, cards.raised[0]["request_id"])
    assert "approved" in r["agent_message"], r
    assert (await skills.get("alice", "acme")).body == "Run make check."


async def test_deny_installs_nothing(app, skills, cards):
    await propose()
    r = await decide(app, cards.raised[0]["request_id"], "deny")
    assert "denied" in r["agent_message"]
    assert await skills.get("alice", "acme") is None


async def test_only_the_owner_may_approve(app, skills, cards):
    await propose()
    async with as_approver(app) as c:
        r = await c.post(f"/selfconfig/approvals/{cards.raised[0]['request_id']}/approve", json=answer("mallory"))
    assert r.status_code == 403
    assert await skills.get("alice", "acme") is None


async def test_an_update_carries_what_it_replaces(skills, cards, changes):
    await skills.put("alice", "acme", "Old.", "Old body.")
    await propose()
    assert cards.raised[0]["data"]["before"] == {"description": "Old.", "body": "Old body."}
    assert "update" in cards.raised[0]["message"]


async def test_approve_refuses_once_the_skill_changed_under_it(app, skills, cards):
    await propose()
    await skills.put("alice", "acme", "Written meanwhile.", "Other.")
    r = await decide(app, cards.raised[0]["request_id"])
    assert r["status"] == "failed" and "changed after" in r["agent_message"]
    assert (await skills.get("alice", "acme")).body == "Other."


async def test_an_agent_host_rejection_fails_the_approval_with_its_reason(app, cards):
    await propose(body="forbidden")
    r = await decide(app, cards.raised[0]["request_id"])
    assert r["status"] == "failed" and "too many bytes" in r["agent_message"]


async def test_a_second_proposal_for_the_same_name_replaces_the_first(cards, changes):
    await propose(body="One.")
    await propose(body="Two.")
    first, second = (c["request_id"] for c in cards.raised)
    assert cards.withdrawn == [first]
    [pending] = await changes.pending(conversation_id="alice-private")
    assert pending.id == second
    # Another conversation's proposal for that name is its own.
    await propose("alice-private-2", body="Three.")
    assert len(await changes.pending(owner="alice")) == 2


async def test_remove_needs_approval_and_an_installed_skill(app, skills, cards):
    refused = await mcp_tools.user_skill_remove(name="acme", summary="Unused.", ctx=ctx("alice-private"))
    assert refused.is_error and "no personal skill" in refused.text
    await skills.put("alice", "acme", "D.", "B.")
    got = await mcp_tools.user_skill_remove(name="acme", summary="Unused.", ctx=ctx("alice-private"))
    assert not got.is_error
    assert await skills.get("alice", "acme") is not None
    await decide(app, cards.raised[0]["request_id"])
    assert await skills.get("alice", "acme") is None


@pytest.mark.parametrize("kw,why", [
    ({"name": "Bad Name"}, "lowercase"),
    ({"description": " "}, "description is required"),
    ({"body": ""}, "body is required"),
    ({"body": "x" * (32 * 1024 + 1)}, "at most"),
    ({"summary": ""}, "summary is required"),
    ({"summary": "x" * 301}, "summary must be"),
])
async def test_a_malformed_proposal_is_refused(cards, changes, kw, why):
    got = await propose(**kw)
    assert got.is_error and why in got.text, got.text
    assert cards.raised == []


async def test_an_unchanged_skill_is_not_proposed(skills, cards, changes):
    await skills.put("alice", "acme", "When in acme/app.", "Run make check.")
    got = await propose()
    assert got.is_error and "already installed" in got.text
    assert cards.raised == []


async def test_outside_a_private_conversation_nothing_is_proposed(cards, changes):
    got = await propose("alice-shared")
    assert got.is_error
    assert cards.raised == []


async def test_host_skills_speaks_the_agent_hosts_internal_routes():
    seen: list[tuple[str, str, str]] = []

    def handle(req: httpx.Request) -> httpx.Response:
        seen.append((req.method, req.url.path, req.url.params.get("owner", "")))
        if req.method == "GET":
            return httpx.Response(200, json={
                "skills": [{"name": "acme", "description": "D.", "body": "B.", "enabled": False}],
                "builtinNames": ["nix-packages"],
            })
        if req.method == "PUT":
            return httpx.Response(400, json={"error": "bad name"})
        return httpx.Response(404, json={"error": "not found"})

    host = HostSkills("http://agent-host", transport=httpx.MockTransport(handle))
    listed, builtin = await host.list("alice")
    assert listed == [Skill("acme", "D.", "B.", False)] and builtin == ["nix-packages"]
    with pytest.raises(Rejected, match="bad name"):
        await host.put("alice", "acme", "D.", "B.")
    assert await host.delete("alice", "acme") is False
    assert seen == [
        ("GET", "/internal/user-skills", "alice"),
        ("PUT", "/internal/user-skills/acme", "alice"),
        ("DELETE", "/internal/user-skills/acme", "alice"),
    ]
