"""The tour's steps: a check beats a mark, the user's routes and the agent's tools agree, and only a private conversation runs it."""

from __future__ import annotations

import json

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from scooter_broker_lib import onboarding
from scooter_broker_lib.mcp import ToolContext
from scooter_broker_lib.owner import OwnerResolver
from scooter_broker_lib.roles import RoleDirectory
from scooter_broker_lib.testing import create_schema, sqlite_config
from scooter_broker_lib.types import Identity, Provider
from scooter_lib.svcauth import EMAIL_HEADER
from scooter_contrib_tour import mcp_tools
from scooter_contrib_tour.mcp_tools import tour_mark, tour_reset, tour_start, tour_steps
from scooter_contrib_tour.steps import Step
from scooter_contrib_tour.store import TourStore, TourUser, _Base
from scooter_contrib_tour.transport import Onboarding

VIEWS = {
    "alice-private": {"owner": "alice", "visibility": "private", "authors": [{"user": "alice"}]},
    "alice-shared": {"owner": "alice", "visibility": "shared", "authors": [{"user": "alice"}]},
    "alice-tainted": {"owner": "alice", "visibility": "private", "authors": [{"user": "alice"}, {"user": None}]},
}
STEPS = [
    Step(id="privacy", title="Private or shared", why="Who sees it.", anchor="header.privacy"),
    Step(id="link-github", title="Link GitHub", why="PRs as you.", settings_tab="github"),
    Step(id="ssh-key", title="SSH", why="Push as you.", settings_tab="ssh", optional=True),
]


async def fetch(conv: str):
    return VIEWS.get(conv)


@pytest.fixture(autouse=True)
def _checks():
    saved = dict(onboarding._checks)
    yield
    onboarding._checks.clear()
    onboarding._checks.update(saved)


@pytest.fixture
async def store():
    s = TourStore(sqlite_config())
    await create_schema(s, _Base)
    mcp_tools.configure({}, OwnerResolver(fetch, ttl=0), None)
    mcp_tools.configure_onboarding(s, STEPS, "Welcome.")
    yield s
    mcp_tools.configure_onboarding(None, [], "")


def ctx(conversation: str = "alice-private") -> ToolContext:
    return ToolContext(
        identity=Identity(conversation_id=conversation, namespace="ns", service_account="sandbox"),
        provider=Provider(name="tour", transports=[]),
        upstream=None,  # type: ignore[arg-type]
        links=None,  # type: ignore[arg-type]
    )


def as_(store: TourStore, user: str | None) -> AsyncClient:
    async def authed() -> Identity:
        return Identity(conversation_id="", namespace="ns", service_account="agent-host", relayed_user=user)

    t = Onboarding(store=store, steps=STEPS, intro="Welcome.", owners=OwnerResolver(fetch, ttl=0))
    app = FastAPI()
    app.include_router(t.routes(Provider(name="tour", transports=[t]), authed), prefix="/tour")
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://broker")


async def test_a_new_user_starts_with_every_step_to_do(store):
    async with as_(store, "alice") as c:
        body = (await c.get("/tour/user/tour")).json()
    assert body["intro"] == "Welcome."
    assert [(s["id"], s["status"]) for s in body["steps"]] == [("privacy", "todo"), ("link-github", "todo"), ("ssh-key", "todo")]
    assert body["steps"][1]["settingsTab"] == "github"
    assert (body["finished"], body["started"], body["conversation_id"], body["dismissed"]) == (False, False, None, False)


async def test_a_passing_check_counts_as_done_and_finishes_the_required_steps(store):
    onboarding.register_check("link-github", _linked_for("alice"))
    async with as_(store, "alice") as c:
        assert (await c.put("/tour/user/steps/privacy", json={"status": "skipped"})).status_code == 200
        body = (await c.get("/tour/user/tour")).json()
    assert [s["status"] for s in body["steps"]] == ["skipped", "done", "todo"]
    assert body["finished"] is True
    async with as_(store, "bob") as c:
        assert [s["status"] for s in (await c.get("/tour/user/tour")).json()["steps"]] == ["todo", "todo", "todo"]


async def test_marks_are_validated_and_can_be_cleared(store):
    async with as_(store, "alice") as c:
        assert (await c.put("/tour/user/steps/nope", json={"status": "done"})).status_code == 404
        assert (await c.put("/tour/user/steps/privacy", json={"status": "maybe"})).status_code == 400
        await c.put("/tour/user/steps/privacy", json={"status": "done"})
        await c.put("/tour/user/steps/privacy", json={"status": None})
        assert (await c.get("/tour/user/tour")).json()["steps"][0]["status"] == "todo"


async def test_the_conversation_and_dismissal_are_remembered(store):
    async with as_(store, "alice") as c:
        assert (await c.put("/tour/user/conversation", json={"conversation_id": ""})).status_code == 400
        await c.put("/tour/user/conversation", json={"conversation_id": "alice-private"})
        await c.put("/tour/user/dismissed", json={"dismissed": True})
        body = (await c.get("/tour/user/tour")).json()
    assert (body["conversation_id"], body["dismissed"], body["started"]) == ("alice-private", True, True)


@pytest.mark.parametrize("conversation", ["alice-shared", "alice-tainted"])
async def test_a_conversation_the_tour_can_no_longer_run_in_is_not_offered(store, conversation):
    async with as_(store, "alice") as c:
        await c.put("/tour/user/conversation", json={"conversation_id": conversation})
        body = (await c.get("/tour/user/tour")).json()
    assert (body["conversation_id"], body["started"]) == (None, True)


async def test_the_routes_need_the_relayed_user(store):
    async with as_(store, None) as c:
        assert (await c.get("/tour/user/tour")).status_code == 403


async def test_the_agent_marks_steps_for_the_owner_and_sees_checks(store):
    onboarding.register_check("link-github", _linked_for("alice"))
    r = await tour_mark(step="privacy", status="done", ctx=ctx())
    assert not r.is_error, r.text
    assert r.text == "Marked privacy done. Still to do: ssh-key."
    body = json.loads((await tour_steps(ctx=ctx())).text)
    assert body["intro"] == "Welcome."
    assert [(s["id"], s["status"]) for s in body["steps"]] == [("privacy", "done"), ("link-github", "done"), ("ssh-key", "todo")]
    assert body["steps"][2]["settings_tab"] == "ssh" and "anchor" not in body["steps"][2]
    assert body["finished"] is True
    assert (await store.progress("alice")) == {"privacy": "done"}
    assert (await tour_mark(step="privacy", status="todo", ctx=ctx())).text.startswith("Marked privacy todo.")
    assert (await store.progress("alice")) == {}


async def test_the_agent_refuses_bad_steps_and_shared_conversations(store):
    assert "tour_steps lists them" in (await tour_mark(step="nope", status="done", ctx=ctx())).text
    assert (await tour_mark(step="privacy", status="later", ctx=ctx())).is_error
    for tool in (tour_steps(ctx=ctx("alice-shared")), tour_mark(step="privacy", status="done", ctx=ctx("alice-shared"))):
        r = await tool
        assert r.is_error and "private conversation" in r.text
    assert (await store.progress("alice")) == {}


def _linked_for(user: str):
    async def check(grant) -> bool:
        return grant.user == user

    return check


async def test_start_makes_this_conversation_the_tour_and_shows_the_checklist(store):
    await store.dismiss("alice")
    body = json.loads((await tour_start(ctx=ctx())).text)
    assert body["intro"] == "Welcome." and [s["id"] for s in body["steps"]] == ["privacy", "link-github", "ssh-key"]
    assert await store.user("alice") == TourUser(conversation_id="alice-private", dismissed=False)
    r = await tour_start(ctx=ctx("alice-shared"))
    assert r.is_error and "private conversation" in r.text


async def test_the_overview_lists_the_teams_only_when_there_are_some(store):
    assert "teams" not in json.loads((await tour_steps(ctx=ctx())).text)
    teams = [{"id": "data", "name": "Data", "useCases": ["pipelines"], "repos": ["acme/etl"]}]
    mcp_tools.configure_onboarding(store, STEPS, "Welcome.", teams=teams)
    assert json.loads((await tour_steps(ctx=ctx())).text)["teams"] == teams


async def test_reset_forgets_marks_but_not_what_is_set_up(store):
    onboarding.register_check("link-github", _linked_for("alice"))
    await tour_mark(step="privacy", status="skipped", ctx=ctx())
    await store.set_conversation("alice", "alice-private")
    await store.dismiss("alice")
    assert (await tour_reset(ctx=ctx())).text == "Cleared the tour's progress. Still done, because they're set up: link-github."
    assert await store.progress("alice") == {}
    assert await store.user("alice") == TourUser(conversation_id="alice-private", dismissed=False)
    assert (await tour_reset(ctx=ctx("alice-shared"))).is_error


async def test_the_browser_tells_the_agent_who_is_an_admin(store):
    roles = RoleDirectory.from_json('{"admin": {"members": ["alice@example.com"]}}')

    def browser(email: str) -> AsyncClient:
        async def authed() -> Identity:
            return Identity(conversation_id="", namespace="ns", service_account="agent-host", relayed_user="alice")

        t = Onboarding(store=store, steps=STEPS, intro="Welcome.", roles=roles)
        app = FastAPI()
        app.include_router(t.routes(Provider(name="tour", transports=[t]), authed), prefix="/tour")
        return AsyncClient(transport=ASGITransport(app=app), base_url="http://broker", headers={EMAIL_HEADER: email})

    async with browser("alice@example.com") as c:
        # No row yet: reading the tour must not start it.
        assert (await c.get("/tour/user/tour")).json()["admin"] is False
        assert await store.user("alice") is None
        await c.put("/tour/user/conversation", json={"conversation_id": "alice-private"})
        assert (await c.get("/tour/user/tour")).json()["admin"] is True
    assert json.loads((await tour_steps(ctx=ctx())).text)["admin"] is True
    async with browser("someone@example.com") as c:
        assert (await c.get("/tour/user/tour")).json()["admin"] is False
    assert json.loads((await tour_steps(ctx=ctx())).text)["admin"] is False


async def test_a_rehearsal_runs_the_tour_but_saves_no_marks(store):
    body = json.loads((await tour_start(rehearse=True, ctx=ctx())).text)
    assert "save nothing" in body["rehearsal"] and body["how"]
    r = await tour_mark(step="privacy", status="done", ctx=ctx())
    assert r.text.startswith("Rehearsal:") and await store.progress("alice") == {}
    assert "rehearsal" not in json.loads((await tour_start(ctx=ctx())).text)
    await tour_mark(step="privacy", status="done", ctx=ctx())
    assert await store.progress("alice") == {"privacy": "done"}


async def test_a_rehearsal_plays_a_new_user_who_is_not_an_admin(store):
    await tour_start(ctx=ctx())
    await store.set_admin("alice", True)
    await tour_mark(step="privacy", status="done", ctx=ctx())
    body = json.loads((await tour_start(rehearse=True, ctx=ctx())).text)
    assert body["admin"] is False and body["finished"] is False
    assert {s["status"] for s in body["steps"]} == {"todo"}
    assert json.loads((await tour_start(ctx=ctx())).text)["admin"] is True


async def test_agent_host_asks_which_conversation_is_the_tour(store):
    def service(approver: bool) -> AsyncClient:
        async def authed() -> Identity:
            return Identity(conversation_id="", namespace="ns", service_account="agent-host", is_approver=approver)

        t = Onboarding(store=store, steps=STEPS, intro="Welcome.")
        app = FastAPI()
        app.include_router(t.routes(Provider(name="tour", transports=[t]), authed), prefix="/tour")
        return AsyncClient(transport=ASGITransport(app=app), base_url="http://broker")

    await store.set_conversation("alice", "alice-private")
    async with service(True) as c:
        assert (await c.get("/tour/getting-started", params={"conversation_id": "alice-private"})).json() == {"getting_started": True}
        assert (await c.get("/tour/getting-started", params={"conversation_id": "other"})).json() == {"getting_started": False}
        assert (await c.get("/tour/getting-started")).status_code == 400
    async with service(False) as c:
        assert (await c.get("/tour/getting-started", params={"conversation_id": "alice-private"})).status_code == 403
