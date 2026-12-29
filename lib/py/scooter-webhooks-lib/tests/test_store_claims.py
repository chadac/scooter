"""The store's claims and upserts settle concurrent writers in the database, not in a select first."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from sqlalchemy import event, func, select
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.compiler import compiles

from scooter_schema.webhooks import Base as SchemaBase
from scooter_webhooks_lib import store


@compiles(JSONB, "sqlite")
def _jsonb_as_json_on_sqlite(type_, compiler, **kw):  # pragma: no cover - DDL shim
    return "JSON"


# user_identity's expression index has no SQLite form.
TABLES = [t.__table__ for t in (store.ProcessedEvent, store.ConversationMap, store.PendingMessage, store.ResourceLink)]


@dataclass
class _Config:
    dsn: str
    db_host: str = "local"


@pytest.fixture(autouse=True)
async def db(tmp_path: Path):
    await store.init_db(_Config(dsn=f"sqlite+aiosqlite:///{tmp_path / 'webhooks.db'}"))

    @event.listens_for(store._engine.sync_engine, "connect")
    def _sqlite_conn(dbapi_conn, _record):  # pragma: no cover - DDL shim
        dbapi_conn.execute("PRAGMA busy_timeout = 10000")
        dbapi_conn.create_function("now", 0, lambda: datetime.now(timezone.utc).isoformat(sep=" "))

    async with store._engine.begin() as conn:
        await conn.run_sync(SchemaBase.metadata.create_all, tables=TABLES)
    yield
    await store.close_db()


async def test_an_event_is_claimed_once():
    assert await store.claim_event("slack:event", "Ev1") is True
    assert await store.claim_event("slack:event", "Ev1") is False


async def test_concurrent_claims_have_one_winner():
    results = await asyncio.gather(*(store.claim_event("slack:event", "Ev1") for _ in range(5)))
    assert sorted(results) == [False, False, False, False, True]


async def test_claims_are_scoped_by_source():
    assert await store.claim_event("slack:event", "X") is True
    assert await store.claim_event("slack:message", "X") is True


async def test_a_claim_prunes_expired_events():
    old = datetime.now(timezone.utc) - store._PROCESSED_EVENT_TTL - timedelta(minutes=1)
    async with store.get_session() as session:
        session.add(store.ProcessedEvent(source="slack:event", event_id="Ev-old", created_at=old))
    await store.claim_event("slack:event", "Ev-new")
    async with store.get_session() as session:
        ids = (await session.execute(select(store.ProcessedEvent.event_id))).scalars().all()
    assert ids == ["Ev-new"]


async def test_store_conversation_upserts():
    await store.store_conversation("slack", "thread", "C1:1.0", store.PENDING_CONVERSATION_ID)
    await store.store_conversation("slack", "thread", "C1:1.0", "conv-1")
    assert await store.lookup_conversation("slack", "thread", "C1:1.0") == "conv-1"


async def test_concurrent_store_conversation_does_not_raise():
    await asyncio.gather(*(store.store_conversation("slack", "thread", "C1:1.0", f"conv-{i}") for i in range(5)))
    async with store.get_session() as session:
        rows = (await session.execute(select(func.count()).select_from(store.ConversationMap))).scalar_one()
    assert rows == 1


async def test_claim_conversation_only_maps_an_unmapped_resource():
    results = await asyncio.gather(
        *(store.claim_conversation("slack", "thread", "C1:1.0", store.PENDING_CONVERSATION_ID) for _ in range(3))
    )
    assert sorted(results) == [False, False, True]
    await store.store_conversation("slack", "thread", "C1:1.0", "conv-1")
    assert await store.claim_conversation("slack", "thread", "C1:1.0", store.PENDING_CONVERSATION_ID) is False
    assert await store.lookup_conversation("slack", "thread", "C1:1.0") == "conv-1"


async def test_concurrent_links_insert_one_row():
    results = await asyncio.gather(*(store.link_resource("conv-1", "jira", "issue", "ENG-1") for _ in range(3)))
    assert sorted(results) == [False, False, True]


async def test_a_pending_message_is_queued_only_while_the_resource_is_pending():
    res = ("forge", "issue", "acme/repo#1")
    assert await store.store_pending_message(*res, "unmapped") is False
    await store.claim_conversation(*res, store.PENDING_CONVERSATION_ID)
    assert await store.store_pending_message(*res, "early") is True
    await store.store_conversation(*res, "conv-1")
    assert await store.store_pending_message(*res, "late") is False
    assert [m for m, _ in await store.get_and_clear_pending_messages(*res)] == ["early"]
