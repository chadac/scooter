"""settings_show raises a thread card in a sealed conversation, and Done tells the agent what changed."""

from __future__ import annotations

import json
from dataclasses import dataclass, field

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from scooter_broker_lib.approvals import CardGate, set_card_gate
from scooter_broker_lib.mcp import ToolContext
from scooter_broker_lib.owner import OwnerResolver
from scooter_broker_lib.testing import create_schema, sqlite_config
from scooter_broker_lib.types import Identity, Provider
from scooter_contrib_settings import mcp_tools
from scooter_contrib_settings.cards import KIND, changes_of, settings_cards
from scooter_contrib_settings.mcp_tools import settings_list, settings_show
from scooter_schema.broker import Base

VIEWS = {
    "sealed": {"owner": "alice", "visibility": "private", "authors": [{"user": "alice"}], "sealed": True},
    "open": {"owner": "alice", "visibility": "private", "authors": [{"user": "alice"}], "sealed": False},
}
TABS = {"ssh": "SSH key", "commits": "Commit identity"}


async def fetch(conv: str):
    return VIEWS.get(conv)


@dataclass
class FakeCards:
    raised: list[dict] = field(default_factory=list)

    async def raise_(self, conversation_id: str, contrib: str, card: dict) -> None:
        self.raised.append(card)

    async def withdraw(self, conversation_id: str, contrib: str, request_id: str) -> None:
        return None


@pytest.fixture
def cards():
    return FakeCards()


@pytest.fixture
async def shows(cards):
    owners = OwnerResolver(fetch, ttl=0)
    set_card_gate(CardGate.build({KIND: ["sealed"]}, owners))
    s = settings_cards()
    s.configure(sqlite_config(), cards)
    await create_schema(s, Base)
    mcp_tools.configure(TABS, owners, s)
    yield s
    mcp_tools.configure({}, None, None)
    set_card_gate(CardGate())


def ctx(conversation: str) -> ToolContext:
    return ToolContext(
        identity=Identity(conversation_id=conversation, namespace="ns", service_account="sandbox"),
        provider=Provider(name="settings", transports=[]),
        upstream=None,  # type: ignore[arg-type]
        links=None,  # type: ignore[arg-type]
    )


def client(shows) -> AsyncClient:
    async def authed() -> Identity:
        return Identity(conversation_id="", namespace="ns", service_account="agent-host", is_approver=True)

    app = FastAPI()
    app.include_router(shows.routes(Provider(name="settings", transports=[shows]), authed), prefix="/settings")
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://broker")


async def test_list_names_each_tab(shows):
    assert (await settings_list()).text == "ssh: SSH key\ncommits: Commit identity"


async def test_show_refuses_an_unsealed_conversation_and_names_the_remedy(shows, cards):
    r = await settings_show(tab="ssh", reason="add a key", ctx=ctx("open"))
    assert r.is_error and "seal_conversation" in r.text
    assert cards.raised == []


async def test_show_refuses_an_unknown_tab_or_no_reason(shows):
    assert "settings_list" in (await settings_show(tab="nope", reason="x", ctx=ctx("sealed"))).text
    assert (await settings_show(tab="ssh", reason=" ", ctx=ctx("sealed"))).is_error


async def test_done_tells_the_agent_what_the_tab_reported(shows, cards):
    r = await settings_show(tab="ssh", reason="add a key", focus="key", ctx=ctx("sealed"))
    assert not r.is_error, r.text
    rid = json.loads(r.text)["request_id"]
    [card] = cards.raised
    assert card["kind"] == KIND and card["data"] == {"tab": "ssh", "label": "SSH key", "reason": "add a key", "focus": "key"}
    assert [o["optionId"] for o in card["options"]] == ["done"]
    async with client(shows) as c:
        out = await c.post(f"/settings/approvals/{rid}/done",
                           json={"approver": {"id": "alice"}, "result": {"changed": ["replaced the SSH key"]}})
    assert out.json()["agent_message"].endswith("The tab reported:\n- replaced the SSH key")


async def test_only_the_owner_presses_done(shows):
    rid = json.loads((await settings_show(tab="ssh", reason="r", ctx=ctx("sealed"))).text)["request_id"]
    async with client(shows) as c:
        out = await c.post(f"/settings/approvals/{rid}/done", json={"approver": {"id": "mallory"}})
    assert out.status_code == 403


def test_changes_are_trimmed_and_capped():
    assert changes_of({"changed": ["  a  ", "", 3, "b" * 200] + ["c"] * 30})[:2] == ["a", "b" * 120]
    assert len(changes_of({"changed": ["c"] * 30})) == 20
    assert changes_of(None) == changes_of({"changed": "x"}) == []
