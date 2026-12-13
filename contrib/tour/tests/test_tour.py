"""ui_highlight raises one overlay card for the owner; its answer reaches the agent."""

from __future__ import annotations

import json
from dataclasses import dataclass, field

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from scooter_broker_lib.mcp import ToolContext
from scooter_broker_lib.owner import OwnerResolver
from scooter_broker_lib.testing import create_schema, sqlite_config
from scooter_broker_lib.types import Identity, Provider
from scooter_contrib_tour import mcp_tools
from scooter_contrib_tour.cards import KIND, tour_cards
from scooter_contrib_tour.mcp_tools import ui_anchors, ui_clear, ui_highlight
from scooter_schema.broker import Base

VIEWS = {"c1": {"owner": "alice", "visibility": "shared", "authors": [{"user": "alice"}]}}
ANCHORS = {
    "composer": {"label": "Message box", "description": "Where you write."},
    "settings.ssh": {"label": "SSH key settings", "description": ""},
}


async def fetch(conv: str):
    return VIEWS.get(conv)


@dataclass
class FakeCards:
    raised: list[dict] = field(default_factory=list)
    withdrawn: list[str] = field(default_factory=list)

    async def raise_(self, conversation_id: str, contrib: str, card: dict) -> None:
        self.raised.append(card)

    async def withdraw(self, conversation_id: str, contrib: str, request_id: str) -> None:
        self.withdrawn.append(request_id)


@pytest.fixture
def cards():
    return FakeCards()


@pytest.fixture
async def highlights(cards):
    h = tour_cards()
    h.configure(sqlite_config(), cards)
    await create_schema(h, Base)
    mcp_tools.configure(ANCHORS, OwnerResolver(fetch, ttl=0), h)
    yield h
    mcp_tools.configure({}, None, None)


def ctx(conversation: str = "c1") -> ToolContext:
    return ToolContext(
        identity=Identity(conversation_id=conversation, namespace="ns", service_account="sandbox"),
        provider=Provider(name="tour", transports=[]),
        upstream=None,  # type: ignore[arg-type]
        links=None,  # type: ignore[arg-type]
    )


def client(highlights) -> AsyncClient:
    async def authed() -> Identity:
        return Identity(conversation_id="", namespace="ns", service_account="agent-host", is_approver=True)

    app = FastAPI()
    app.include_router(highlights.routes(Provider(name="tour", transports=[highlights]), authed), prefix="/tour")
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://broker")


async def test_anchors_lists_each_with_its_description(highlights):
    assert (await ui_anchors()).text == "composer: Message box. Where you write.\nsettings.ssh: SSH key settings."


async def test_highlight_refuses_an_unknown_anchor_or_empty_text(highlights, cards):
    assert "ui_anchors" in (await ui_highlight(anchor="nope", text="x", ctx=ctx())).text
    assert (await ui_highlight(anchor="composer", text=" ", ctx=ctx())).is_error
    assert (await ui_highlight(anchor="composer", text="x" * 601, ctx=ctx())).is_error
    assert cards.raised == []


async def test_a_new_highlight_replaces_the_last(highlights, cards):
    first = json.loads((await ui_highlight(anchor="composer", text="Write here.", ctx=ctx())).text)["request_id"]
    r = await ui_highlight(anchor="settings.ssh", text="Add a key.", next_label="Next", ctx=ctx())
    assert not r.is_error, r.text
    assert cards.withdrawn == [first]
    assert cards.raised[-1]["kind"] == KIND
    assert cards.raised[-1]["data"] == {"anchor": "settings.ssh", "label": "SSH key settings", "text": "Add a key.", "next_label": "Next"}
    assert [o["optionId"] for o in cards.raised[-1]["options"]] == ["ack", "not-found"]


async def test_the_owners_answer_reaches_the_agent_and_no_one_elses(highlights):
    rid = json.loads((await ui_highlight(anchor="composer", text="Write here.", ctx=ctx())).text)["request_id"]
    async with client(highlights) as c:
        denied = await c.post(f"/tour/approvals/{rid}/ack", json={"approver": {"id": "mallory"}})
        ok = await c.post(f"/tour/approvals/{rid}/ack", json={"approver": {"id": "alice"}})
    assert denied.status_code == 403
    msg = ok.json()["agent_message"]
    assert msg.startswith('The user pressed "Got it" on the highlight of the Message box.') and "Check in first" in msg


async def test_not_found_tells_the_agent_to_describe_it(highlights):
    rid = json.loads((await ui_highlight(anchor="composer", text="x", ctx=ctx())).text)["request_id"]
    async with client(highlights) as c:
        out = await c.post(f"/tour/approvals/{rid}/not-found", json={"approver": {"id": "alice"}})
    assert "could not be shown" in out.json()["agent_message"]


async def test_clear_withdraws_whatever_is_showing(highlights, cards):
    assert (await ui_clear(ctx=ctx())).text == "No highlight was showing."
    rid = json.loads((await ui_highlight(anchor="composer", text="x", ctx=ctx())).text)["request_id"]
    assert (await ui_clear(ctx=ctx())).text == "Cleared the highlight."
    assert cards.withdrawn == [rid]
