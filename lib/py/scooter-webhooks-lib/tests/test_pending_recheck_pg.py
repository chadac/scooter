"""On Postgres, a pending queue waits for the creator's mapping."""

from __future__ import annotations

import asyncio
import shutil
import subprocess
import tempfile
from dataclasses import dataclass

import pytest
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from scooter_schema.webhooks import Base as SchemaBase, ConversationMap, PendingMessages
from scooter_webhooks_lib import store

RES = ("forge", "issue", "acme/repo#1")


@dataclass
class _Config:
    dsn: str
    db_host: str = "local"


@pytest.fixture
def pg(tmp_path):
    for b in ("initdb", "pg_ctl"):
        assert shutil.which(b), f"{b} not on PATH: these tests need a real Postgres"
    data = tmp_path / "data"
    # pytest's tmp_path overflows the 107-byte Unix socket limit.
    sock = tempfile.mkdtemp(prefix="pg")
    subprocess.run(["initdb", "-D", data, "-U", "postgres", "--auth=trust", "--no-sync"],
                   check=True, capture_output=True)
    subprocess.run(["pg_ctl", "-D", data, "-w", "-l", tmp_path / "log",
                    "-o", f"-k {sock} -c listen_addresses= -c fsync=off", "start"],
                   check=True, capture_output=True)
    yield f"postgresql+asyncpg://postgres@/postgres?host={sock}"
    subprocess.run(["pg_ctl", "-D", data, "-m", "immediate", "stop"], capture_output=True)
    shutil.rmtree(sock, ignore_errors=True)


@pytest.fixture
async def db(pg):
    await store.init_db(_Config(pg))
    async with store._engine.begin() as conn:
        await conn.run_sync(SchemaBase.metadata.create_all, tables=[ConversationMap.__table__, PendingMessages.__table__])
    yield pg
    await store.close_db()


async def test_a_pending_message_waits_for_the_creator_mapping_the_thread(db):
    assert await store.claim_conversation(*RES, store.PENDING_CONVERSATION_ID)
    creator = create_async_engine(db)
    async with AsyncSession(creator) as s, s.begin():
        await s.execute(update(ConversationMap).values(conversation_id="conv-1"))
        # Mapping uncommitted: the queue must wait, then see it.
        queued = asyncio.create_task(store.store_pending_message(*RES, "late"))
        await asyncio.sleep(0.5)
        assert not queued.done()
    assert await queued is False
    assert await store.get_and_clear_pending_messages(*RES) == []
    await creator.dispose()
