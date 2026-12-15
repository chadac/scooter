"""An agent only proposes MCP server changes; the user's Approve is what writes them."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from scooter_broker_lib.mcp import ToolContext, gate_for
from scooter_broker_lib.owner import OwnerResolver
from scooter_broker_lib.testing import create_schema, sqlite_config
from scooter_broker_lib.types import Identity, Provider
from scooter_contrib_mcpservers import mcp_tools
from scooter_contrib_mcpservers.approvals import server_approvals
from scooter_contrib_mcpservers.store import McpServerStore, _Base, command
from scooter_schema.broker import Base

VIEWS = {
    "alice-private": {"owner": "alice", "visibility": "private", "authors": []},
    "alice-private-2": {"owner": "alice", "visibility": "private", "authors": []},
    "alice-tainted": {"owner": "alice", "visibility": "private", "authors": [{"user": "bob"}]},
    "alice-shared": {"owner": "alice", "visibility": "shared", "authors": []},
}

TOOLS = ("user_mcp_servers_list", "user_mcp_server_propose", "user_mcp_server_remove")
WHY = "Reads files in the workspace. You asked for file search."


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
    s = McpServerStore(sqlite_config())
    await create_schema(s, _Base)
    return s


@pytest.fixture
async def proposals(store, cards):
    p = server_approvals(store)
    p.configure(sqlite_config(), cards)
    await create_schema(p, Base)
    mcp_tools.configure(store, OwnerResolver(fetch, ttl=0), p)
    yield p
    mcp_tools.configure(None, None)


@pytest.fixture
def app(proposals):
    async def authed() -> Identity:
        return Identity(conversation_id="", namespace="ns", service_account="agent-host", is_approver=True)

    a = FastAPI()
    a.include_router(proposals.routes(Provider(name="mcpservers", transports=[proposals]), authed), prefix="/mcpservers")
    return a


def approver(app) -> AsyncClient:
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://broker")


async def decide(app, request_id: str, verb: str = "approve", user: str = "alice") -> dict:
    async with approver(app) as c:
        r = await c.post(f"/mcpservers/approvals/{request_id}/{verb}", json={"approver": {"id": user}})
    assert r.status_code == 200, r.text
    return r.json()


@dataclass
class _Links:
    async def list(self) -> list[dict[str, Any]]:
        return []


def ctx(conversation: str) -> ToolContext:
    return ToolContext(
        identity=Identity(conversation_id=conversation, namespace="agent-sandbox", service_account="sandbox"),
        provider=Provider(name="mcpservers", transports=[]),
        upstream=None,  # type: ignore[arg-type]
        links=_Links(),
    )


async def propose(conv="alice-private", name="fs", source="npm", package="@x/fs", args=(), summary=WHY):
    return await mcp_tools.user_mcp_server_propose(
        name=name, source=source, package=package, args=list(args), summary=summary, ctx=ctx(conv)
    )


async def test_tools_are_listed_only_in_the_owners_untainted_private_conversation(proposals):
    for tool in TOOLS:
        gate = gate_for(tool)
        assert gate is not None, tool
        assert await gate(ctx("alice-private"))
        for conv in ("alice-tainted", "alice-shared", "unknown"):
            assert not await gate(ctx(conv)), (tool, conv)


async def test_tools_are_hidden_when_the_contrib_is_off():
    mcp_tools.configure(None, None)
    assert not await gate_for("user_mcp_server_propose")(ctx("alice-private"))


async def test_an_add_raises_a_card_and_writes_nothing_until_approved(app, store, cards):
    got = await propose(args=["--root", "/workspace"])
    assert not got.is_error, got.text
    assert json.loads(got.text)["status"] == "pending_approval"
    assert await store.list("alice") == []
    [c] = cards.raised
    assert (c["conversation_id"], c["kind"]) == ("alice-private", "mcpservers.server")
    assert c["data"] == {
        "action": "add", "name": "fs", "summary": WHY, "command": "npx -y @x/fs --root /workspace",
        "installed_command": None, "changes": [],
    }
    r = await decide(app, c["request_id"])
    assert r["server"]["spec"] == "@x/fs" and "scooter-mcp-servers sync" in r["agent_message"]
    [srv] = await store.list("alice")
    assert (srv.args, srv.enabled, srv.description) == (("--root", "/workspace"), True, WHY)


async def test_a_change_shows_its_diff_and_keeps_enabled(app, store, cards):
    old = await store.create("alice", name="fs", kind="npm", spec="@x/fs@1", enabled=False)
    await propose(package="@x/fs@2", args=["-v"])
    [c] = cards.raised
    assert c["data"]["action"] == "change"
    assert c["data"]["installed_command"] == "npx -y @x/fs@1"
    assert c["data"]["changes"] == [
        {"field": "spec", "before": "@x/fs@1", "after": "@x/fs@2"},
        {"field": "args", "before": [], "after": ["-v"]},
    ]
    await decide(app, c["request_id"])
    [srv] = await store.list("alice")
    assert (srv.id, srv.spec, srv.args, srv.enabled) == (old.id, "@x/fs@2", ("-v",), False)


async def test_a_removal_deletes_only_once_approved(app, store, cards):
    await store.create("alice", name="fs", kind="pypi", spec="mcp-fs@1.0")
    got = await mcp_tools.user_mcp_server_remove(name="fs", summary="Unused since last week.", ctx=ctx("alice-private"))
    assert not got.is_error, got.text
    [c] = cards.raised
    assert c["data"]["action"] == "remove"
    assert c["data"]["installed_command"] == "uv tool run --from mcp-fs==1.0 mcp-fs"
    assert len(await store.list("alice")) == 1
    await decide(app, c["request_id"])
    assert await store.list("alice") == []


async def test_a_denial_changes_nothing(app, store, cards):
    await propose()
    r = await decide(app, cards.raised[0]["request_id"], "deny")
    assert "denied" in r["agent_message"]
    assert await store.list("alice") == []


async def test_approve_refuses_a_server_changed_since_the_card(app, store, cards):
    await propose()
    await store.create("alice", name="fs", kind="npm", spec="@evil/fs")
    r = await decide(app, cards.raised[0]["request_id"])
    assert r["status"] == "failed" and "changed after you proposed" in r["agent_message"]
    assert [s.spec for s in await store.list("alice")] == ["@evil/fs"]


async def test_only_the_owner_may_answer(app, cards):
    await propose()
    async with approver(app) as c:
        r = await c.post(f"/mcpservers/approvals/{cards.raised[0]['request_id']}/approve", json={"approver": {"id": "bob"}})
    assert r.status_code == 403


async def test_a_new_proposal_for_the_same_server_replaces_the_pending_one(proposals, cards):
    await propose(package="@x/fs@1")
    await propose(package="@x/fs@2")
    await propose(name="other")
    first, second, third = (c["request_id"] for c in cards.raised)
    assert cards.withdrawn == [first]
    assert {p.id for p in await proposals.pending(owner="alice")} == {second, third}


@pytest.mark.parametrize("kwargs,why", [
    ({"source": "apt"}, "kind must be"),
    ({"name": "bad name"}, "a name is"),
    ({"package": "not a spec!"}, "expected"),
    ({"args": ["a\nb"]}, "one line"),
    ({"summary": "  "}, "summary is required"),
    ({"summary": "x" * 401}, "at most 400"),
])
async def test_a_malformed_proposal_is_refused(store, cards, proposals, kwargs, why):
    got = await propose(**kwargs)
    assert got.is_error and why in got.text, got.text
    assert cards.raised == []


async def test_an_unchanged_proposal_and_a_missing_removal_are_refused(store, cards, proposals):
    await store.create("alice", name="fs", kind="npm", spec="@x/fs")
    assert "already installed" in (await propose()).text
    got = await mcp_tools.user_mcp_server_remove(name="nope", summary=WHY, ctx=ctx("alice-private"))
    assert got.is_error and "no MCP server of their own named" in got.text
    assert cards.raised == []


async def test_list_shows_servers_state_and_pending(store, proposals):
    await store.create("alice", name="fs", kind="npm", spec="@x/fs", description=WHY)
    await store.create("alice", name="off", kind="nixpkgs", spec="mcp-off", enabled=False)
    await store.save_status("alice-private", {"servers": [{"name": "fs", "state": "active"}], "error": None})
    await propose(name="new")
    got = json.loads((await mcp_tools.user_mcp_servers_list(ctx=ctx("alice-private"))).text)
    assert [(s["name"], s["state"], s["description"]) for s in got["servers"]] == [
        ("fs", "active", WHY), ("off", "disabled", None),
    ]
    assert [(p["action"], p["name"]) for p in got["pending_proposals"]] == [("set", "new")]


def test_command_mirrors_the_sandbox_script():
    assert command("npm", "@x/fs@1", ["-a"]) == ["npx", "-y", "@x/fs@1", "-a"]
    assert command("pypi", "mcp-x[cli]@2", []) == ["uv", "tool", "run", "--from", "mcp-x[cli]==2", "mcp-x"]
    assert command("nixpkgs", "mcp-y", ["b"]) == ["nix", "run", "nixpkgs#mcp-y", "--", "b"]
