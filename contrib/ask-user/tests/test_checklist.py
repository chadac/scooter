"""ask_checklist raises one checklist under the chat, and Send tells the agent what was ticked."""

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
from scooter_contrib_ask_user import mcp_tools
from scooter_contrib_ask_user.cards import KIND, Checklist, checklist_cards, chosen_of
from scooter_contrib_ask_user.mcp_tools import ask_checklist, parse_groups
from scooter_schema.broker import Base

VIEWS = {"mine": {"owner": "alice", "visibility": "private", "authors": [{"user": "alice"}]}}
GROUPS = [
    {"label": "Data", "items": [{"id": "snowflake", "label": "Snowflake", "checked": True}, {"id": "airtable", "label": "Airtable"}]},
    {"label": "Search", "items": [{"id": "kagi", "label": "Kagi", "description": "a third search provider"}]},
]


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
async def checklists(cards):
    c = checklist_cards()
    c.configure(sqlite_config(), cards)
    await create_schema(c, Base)
    mcp_tools.configure(OwnerResolver(fetch, ttl=0), c)
    yield c
    mcp_tools.configure(None, None)


def ctx(conversation: str) -> ToolContext:
    return ToolContext(
        identity=Identity(conversation_id=conversation, namespace="ns", service_account="sandbox"),
        provider=Provider(name="ask-user", transports=[]),
        upstream=None,  # type: ignore[arg-type]
        links=None,  # type: ignore[arg-type]
    )


def client(checklists) -> AsyncClient:
    async def authed() -> Identity:
        return Identity(conversation_id="", namespace="ns", service_account="agent-host", is_approver=True)

    app = FastAPI()
    app.include_router(checklists.routes(Provider(name="ask-user", transports=[checklists]), authed), prefix="/ask-user")
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://broker")


async def test_send_tells_the_agent_what_was_ticked(checklists, cards):
    r = await ask_checklist(question="Turn on which?", groups=GROUPS, ctx=ctx("mine"))
    assert not r.is_error, r.text
    rid = json.loads(r.text)["request_id"]
    [card] = cards.raised
    assert card["kind"] == KIND and card["data"]["groups"][0]["items"][0]["checked"] is True
    assert card["data"]["groups"][1]["items"][0]["description"] == "a third search provider"
    async with client(checklists) as c:
        out = await c.post(f"/ask-user/approvals/{rid}/submit",
                           json={"approver": {"id": "alice"}, "result": {"chosen": ["kagi", "nope", "snowflake"], "note": " later: jira "}})
    msg = out.json()["agent_message"]
    assert "Snowflake (snowflake), Kagi (kagi)." in msg and "nope" not in msg
    assert msg.endswith("They added: later: jira")


async def test_nothing_ticked_says_so(checklists):
    rid = json.loads((await ask_checklist(question="Q?", groups=GROUPS, ctx=ctx("mine"))).text)["request_id"]
    async with client(checklists) as c:
        out = await c.post(f"/ask-user/approvals/{rid}/submit", json={"approver": {"id": "alice"}, "result": {"chosen": []}})
    assert "with nothing ticked" in out.json()["agent_message"]


async def test_only_the_owner_sends_it(checklists):
    rid = json.loads((await ask_checklist(question="Q?", groups=GROUPS, ctx=ctx("mine"))).text)["request_id"]
    async with client(checklists) as c:
        out = await c.post(f"/ask-user/approvals/{rid}/submit", json={"approver": {"id": "mallory"}})
    assert out.status_code == 403


async def test_one_checklist_at_a_time(checklists):
    assert not (await ask_checklist(question="Q?", groups=GROUPS, ctx=ctx("mine"))).is_error
    assert "refused" in (await ask_checklist(question="Q2?", groups=GROUPS, ctx=ctx("mine"))).text


async def test_bad_input_is_refused(checklists, cards):
    assert (await ask_checklist(question=" ", groups=GROUPS, ctx=ctx("mine"))).is_error
    assert (await ask_checklist(question="Q?", groups=GROUPS, ctx=ctx("nobody's"))).is_error
    assert cards.raised == []


def test_groups_are_checked():
    assert "twice" in parse_groups([{"items": [{"id": "a", "label": "A"}, {"id": "a", "label": "B"}]}])
    assert "id" in parse_groups([{"items": [{"id": "bad id", "label": "A"}]}])
    assert "non-empty" in parse_groups([{"label": "x", "items": []}])
    assert "60 items" in parse_groups([{"items": [{"id": f"i{n}", "label": "x"} for n in range(61)]}])
    assert parse_groups([{"items": [{"id": "a", "label": " A ", "checked": "yes"}]}]) == [
        {"label": "", "items": [{"id": "a", "label": "A", "description": "", "checked": False}]}
    ]


def test_chosen_keeps_the_list_order_and_drops_unknown_ids():
    c = Checklist(question="Q", groups=parse_groups(GROUPS))
    assert chosen_of(c, {"chosen": ["kagi", "x", "airtable", 3]}) == ["airtable", "kagi"]
    assert chosen_of(c, None) == chosen_of(c, {"chosen": "kagi"}) == []
