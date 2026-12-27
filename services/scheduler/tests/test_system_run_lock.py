"""start_system_run fired by two replicas at once, on a real Postgres."""

from __future__ import annotations

import asyncio
import shutil
import subprocess
import tempfile

import pytest
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from scheduler.models import Base, TaskRow
from scheduler.store import Store


@pytest.fixture
def pg(tmp_path):
    for b in ("initdb", "pg_ctl"):
        assert shutil.which(b), f"{b} not on PATH: these tests need a real Postgres"
    data = tmp_path / "data"
    # Unix socket paths cap at 107 bytes; pytest's tmp_path overflows it.
    sock = tempfile.mkdtemp(prefix="pg")
    subprocess.run(["initdb", "-D", data, "-U", "postgres", "--auth=trust", "--no-sync"],
                   check=True, capture_output=True)
    subprocess.run(["pg_ctl", "-D", data, "-w", "-l", tmp_path / "log",
                    "-o", f"-k {sock} -c listen_addresses= -c fsync=off", "start"],
                   check=True, capture_output=True)
    yield f"postgresql+asyncpg://postgres@/postgres?host={sock}"
    subprocess.run(["pg_ctl", "-D", data, "-m", "immediate", "stop"], capture_output=True)
    shutil.rmtree(sock, ignore_errors=True)


async def test_concurrent_fires_of_one_system_task_open_one_run(pg):
    reached, release = asyncio.Event(), asyncio.Event()

    class HeldBeforeCommit(AsyncSession):
        """Holds the insert of fire A's run open until the test releases it."""

        async def commit(self):
            if self.new:
                await self.flush()
                reached.set()
                await release.wait()
            await super().commit()

    a, b = Store(pg), Store(pg)
    a._session = async_sessionmaker(a._engine, expire_on_commit=False, class_=HeldBeforeCommit)
    async with a._engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    task = TaskRow(id="system:t", title="t", prompt="", owner="system", kind="system",
                   command="/bin/true", interval_seconds=60, timeout_seconds=60)
    async with b._session() as s:
        s.add(task)
        await s.commit()

    first = asyncio.create_task(a.start_system_run(task, "a"))
    await asyncio.wait_for(reached.wait(), 5)
    # Fire B sees no committed running row; only the task row lock stops it.
    second = asyncio.create_task(b.start_system_run(task, "b"))
    await asyncio.sleep(0.5)
    assert not second.done()
    release.set()
    assert await first is not None
    assert await second is None
    assert len(await b.list_system_runs(task.id)) == 1
    await a.dispose()
    await b.dispose()
