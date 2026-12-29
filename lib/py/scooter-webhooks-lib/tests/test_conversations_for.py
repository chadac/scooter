"""conversations_for: the batched ticket lookup, matching the one-ref-at-a-time lookups."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from sqlalchemy import event, update
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.compiler import compiles

from scooter_schema.webhooks import Base as SchemaBase
from scooter_webhooks_lib import resources, store
from scooter_webhooks_lib.resources import ResourceShapes, register_resource_shapes


@compiles(JSONB, "sqlite")
def _jsonb_as_json_on_sqlite(type_, compiler, **kw):  # pragma: no cover - DDL shim
    return "JSON"


TABLES = [t.__table__ for t in (store.ConversationMap, store.PendingMessage, store.ResourceLink)]


@dataclass
class _Config:
    dsn: str
    db_host: str = "local"


def _key_from_url(_rtype: str, rid: str) -> list[str]:
    prefix = "https://x.atlassian.net/browse/"
    if rid.startswith(prefix):
        return [rid, rid.removeprefix(prefix)]
    return [rid, prefix + rid]


@pytest.fixture(autouse=True)
async def db(tmp_path: Path):
    await store.init_db(_Config(dsn=f"sqlite+aiosqlite:///{tmp_path / 'webhooks.db'}"))

    @event.listens_for(store._engine.sync_engine, "connect")
    def _sqlite_conn(dbapi_conn, _record):  # pragma: no cover - DDL shim
        dbapi_conn.create_function("now", 0, lambda: datetime.now(timezone.utc).isoformat(sep=" "))

    async with store._engine.begin() as conn:
        await conn.run_sync(SchemaBase.metadata.create_all, tables=TABLES)
    saved = dict(resources._shapes)
    register_resource_shapes(
        "jira", ResourceShapes(type_aliases={"issue": "issue"}, id_variants=_key_from_url)
    )
    yield
    resources._shapes.clear()
    resources._shapes.update(saved)
    await store.close_db()


async def test_no_refs_find_nothing():
    assert await store.conversations_for([]) == []


async def test_unknown_refs_find_nothing():
    assert await store.conversations_for([("jira", "issue", "A-1"), ("jira", "issue", "B-2")]) == [None, None]


async def test_each_ref_gets_its_own_conversation_in_order():
    await store.store_conversation("jira", "issue", "B-2", "conv-b")
    await store.link_resource("conv-c", "jira", "issue", "C-3")
    refs = [("jira", "issue", "A-1"), ("jira", "issue", "C-3"), ("jira", "issue", "B-2")]
    assert await store.conversations_for(refs) == [None, "conv-c", "conv-b"]


async def test_a_ref_mapping_beats_its_link():
    await store.store_conversation("jira", "issue", "A-1", "conv-map")
    await store.link_resource("conv-link", "jira", "issue", "A-1")
    assert await store.conversations_for([("jira", "issue", "A-1")]) == ["conv-map"]


async def test_a_link_stored_in_another_shape_matches():
    await store.link_resource("conv-url", "jira", "issue", "https://x.atlassian.net/browse/A-1")
    assert await store.conversations_for([("jira", "issue", "A-1")]) == ["conv-url"]


async def test_a_stale_pending_mapping_is_cleared_and_skipped():
    await store.store_conversation("jira", "issue", "A-1", store.PENDING_CONVERSATION_ID)
    async with store.get_session() as session:
        await session.execute(
            update(store.ConversationMap).values(
                created_at=datetime.now(timezone.utc) - timedelta(hours=1)
            )
        )
    await store.link_resource("conv-b", "jira", "issue", "B-2")
    refs = [("jira", "issue", "A-1"), ("jira", "issue", "B-2")]
    assert await store.conversations_for(refs) == [None, "conv-b"]
    assert await store.lookup_conversation("jira", "issue", "A-1") is None
