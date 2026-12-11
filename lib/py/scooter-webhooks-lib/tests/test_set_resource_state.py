"""Recording a PR/MR's state on its link, whatever shape the link was stored in."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone

import pytest
from sqlalchemy import event, select
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.compiler import compiles

from scooter_schema.webhooks import Base as SchemaBase
from scooter_webhooks_lib import resources, store
from scooter_webhooks_lib.resources import ResourceShapes, register_resource_shapes


@compiles(JSONB, "sqlite")
def _jsonb_as_json_on_sqlite(type_, compiler, **kw):  # pragma: no cover - DDL shim
    return "JSON"


@dataclass
class _Config:
    dsn: str = "sqlite+aiosqlite:///:memory:"
    db_host: str = "local"


def _forge_ids(_rtype: str, rid: str) -> list[str]:
    """`o/r#7` <-> `https://forge.test/o/r/pull/7`, like github's shapes."""
    if rid.startswith("https://"):
        o, r, _, n = rid.removeprefix("https://forge.test/").split("/")
        return [rid, f"{o}/{r}#{n}"]
    repo, n = rid.split("#")
    return [rid, f"https://forge.test/{repo}/pull/{n}"]


@pytest.fixture(autouse=True)
async def db():
    await store.init_db(_Config())

    @event.listens_for(store._engine.sync_engine, "connect")
    def _register_now(dbapi_conn, _record):  # pragma: no cover - DDL shim
        dbapi_conn.create_function("now", 0, lambda: datetime.now(timezone.utc).isoformat(sep=" "))

    async with store._engine.begin() as conn:
        await conn.run_sync(SchemaBase.metadata.create_all, tables=[store.ResourceLink.__table__])
    saved = dict(resources._shapes)
    register_resource_shapes(
        "forge",
        ResourceShapes(type_aliases={"pr": "pull_request", "pull_request": "pull_request"}, id_variants=_forge_ids),
    )
    yield
    resources._shapes.clear()
    resources._shapes.update(saved)
    await store.close_db()


async def _state(conversation_id: str = "conv-1") -> str | None:
    """The state on the conversation's one link, whatever shape link_resource stored it in."""
    async with store.get_session() as session:
        row = (
            await session.execute(select(store.ResourceLink).where(store.ResourceLink.conversation_id == conversation_id))
        ).scalar_one()
        return row.state


async def test_a_link_starts_with_no_state():
    await store.link_resource("conv-1", "forge", "pr", "https://forge.test/o/r/pull/7")
    assert await _state() is None


async def test_the_webhook_short_id_finds_a_link_the_agent_stored_by_url():
    await store.link_resource("conv-1", "forge", "pr", "https://forge.test/o/r/pull/7")

    assert await store.set_resource_state("forge", "pull_request", "o/r#7", "merged") is True
    assert await _state() == "merged"


async def test_a_later_event_overwrites_the_state():
    await store.link_resource("conv-1", "forge", "pr", "o/r#7")
    await store.set_resource_state("forge", "pull_request", "o/r#7", "closed")
    await store.set_resource_state("forge", "pull_request", "o/r#7", "open")
    assert await _state() == "open"


async def test_the_same_state_again_writes_nothing():
    # No write, so the trigger doesn't push an unchanged link list to every open sidebar.
    await store.link_resource("conv-1", "forge", "pr", "o/r#7")
    assert await store.set_resource_state("forge", "pull_request", "o/r#7", "open") is True
    assert await store.set_resource_state("forge", "pull_request", "o/r#7", "open") is False


async def test_an_unlinked_resource_is_left_alone():
    assert await store.set_resource_state("forge", "pull_request", "o/r#99", "merged") is False


async def test_unsettled_ids_are_the_links_whose_state_can_still_change():
    """A poller asks for these; merged and closed PRs are done, other kinds aren't PRs."""
    for n, state in [(1, None), (2, "open"), (3, "draft"), (4, "merged"), (5, "closed")]:
        await store.link_resource("conv-1", "forge", "pr", f"https://forge.test/o/r/pull/{n}")
        if state:
            await store.set_resource_state("forge", "pr", f"o/r#{n}", state)
    await store.link_resource("conv-1", "forge", "issue", "https://forge.test/o/r/issues/6")

    assert sorted(await store.unsettled_resource_ids("forge", "pr")) == [
        f"https://forge.test/o/r/pull/{n}" for n in (1, 2, 3)
    ]
