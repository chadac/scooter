"""User roles in the broker: the directory every provider shares, and its mirror in OpenFGA."""

from __future__ import annotations

import asyncio
import logging

from fastapi import APIRouter, Depends, HTTPException

from scooter_broker_lib.authz import Authorizer, sync_tuples
from scooter_broker_lib.roles import RoleDirectory, role_tuples
from scooter_broker_lib.store import StoreConfig, open_sessions
from scooter_broker_lib.types import Identity

from .auth import authenticate

logger = logging.getLogger(__name__)


def agent_host_role_members(config: StoreConfig):
    """A loader for the (role, member) rows admins added, read from agent_host."""
    from sqlalchemy import select

    from scooter_schema.agent_host import RoleMembers

    _engine, session = open_sessions(config)

    async def load() -> list[tuple[str, str]]:
        async with session() as s:
            rows = (await s.execute(select(RoleMembers.role, RoleMembers.member))).all()
        return [(r.role, r.member) for r in rows]

    return load


def build_directory(roles_json: str, agent_host: StoreConfig) -> RoleDirectory:
    """The directory from SCOOTER_ROLES, plus DB additions when agent_host is Postgres."""
    # A dev SQLite broker has no agent_host tables to read.
    extra = agent_host_role_members(agent_host) if agent_host.resolved_dsn().startswith("postgresql") else None
    return RoleDirectory.from_json(roles_json, extra=extra)


async def sync_role_tuples(roles: RoleDirectory, authorizer: Authorizer) -> None:
    """Make OpenFGA's `role` member tuples match the directory, after a fresh DB read."""
    await roles.refresh(force=True)
    declared = roles.declared()
    extra = {name: await roles.extra_members(name) for name in declared}
    written, deleted = await sync_tuples(
        authorizer, relation="member", object_type="role", desired=role_tuples(declared, extra),
    )
    if written or deleted:
        logger.info("synced role tuples", extra={"written": written, "deleted": deleted})


class RoleSync:
    """Refreshes roles on each agent-host nudge; with OpenFGA, also mirrors them as tuples at startup and on an interval."""

    def __init__(self, roles: RoleDirectory, authorizer: Authorizer | None, interval_s: float) -> None:
        self._roles = roles
        self._authorizer = authorizer
        self._interval_s = interval_s
        self._lock = asyncio.Lock()
        self._task: asyncio.Task | None = None

    async def sync(self) -> None:
        async with self._lock:
            try:
                if self._authorizer is None:
                    await self._roles.refresh(force=True)
                else:
                    await sync_role_tuples(self._roles, self._authorizer)
            except Exception:
                logger.exception("syncing role tuples failed")

    async def start(self) -> None:
        if self._authorizer is None:
            return
        await self.sync()

        async def loop() -> None:
            while True:
                await asyncio.sleep(self._interval_s)
                await self.sync()

        self._task = asyncio.create_task(loop())

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()

    def router(self) -> APIRouter:
        r = APIRouter()

        @r.post("/roles/sync", status_code=204)
        async def nudge(identity: Identity = Depends(authenticate)) -> None:
            # The agent-host, after an admin changes a role's members.
            if not identity.is_approver:
                raise HTTPException(status_code=403, detail="only the agent-host may sync roles")
            await self.sync()

        return r
