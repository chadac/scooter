"""Each user's tour progress and "Getting started" conversation, in this contrib's own `contrib_tour` database.

The DDL lives in contrib/tour/sql/schema.sql (Atlas owns it); this module never
creates tables.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone

from sqlalchemy import Boolean, String, delete, false, select
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

from scooter_broker_lib.store import StoreConfig, open_sessions

STATUSES = ("done", "skipped")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


class _Base(DeclarativeBase):
    pass


class _Progress(_Base):
    __tablename__ = "tour_progress"

    user_id: Mapped[str] = mapped_column(String, primary_key=True)
    step_id: Mapped[str] = mapped_column(String, primary_key=True)
    status: Mapped[str] = mapped_column(String)
    at: Mapped[str] = mapped_column(String)


class _User(_Base):
    __tablename__ = "tour_users"

    user_id: Mapped[str] = mapped_column(String, primary_key=True)
    conversation_id: Mapped[str | None] = mapped_column(String, nullable=True)
    dismissed_at: Mapped[str | None] = mapped_column(String, nullable=True)
    created_at: Mapped[str] = mapped_column(String)
    admin: Mapped[bool] = mapped_column(Boolean, server_default=false(), default=False)
    rehearsal: Mapped[bool] = mapped_column(Boolean, server_default=false(), default=False)


@dataclass(frozen=True)
class TourUser:
    conversation_id: str | None
    dismissed: bool
    admin: bool = False
    # The tour there is a dry run: nothing it does is saved.
    rehearsal: bool = False


class TourStore:
    def __init__(self, config: StoreConfig) -> None:
        self._engine, self._session = open_sessions(config)

    async def progress(self, user_id: str) -> dict[str, str]:
        """Step id -> 'done' or 'skipped', for the steps the user has marked."""
        async with self._session() as s:
            rows = (await s.execute(select(_Progress).where(_Progress.user_id == user_id))).scalars()
            return {r.step_id: r.status for r in rows}

    async def mark(self, user_id: str, step_id: str, status: str | None) -> None:
        """Record a step's status; None clears it."""
        if status is not None and status not in STATUSES:
            raise ValueError(f"status must be one of {', '.join(STATUSES)}")
        async with self._session() as s, s.begin():
            if status is None:
                await s.execute(delete(_Progress).where(_Progress.user_id == user_id, _Progress.step_id == step_id))
            else:
                await s.merge(_Progress(user_id=user_id, step_id=step_id, status=status, at=_now()))

    async def user(self, user_id: str) -> TourUser | None:
        """The user's tour row; None before they first opened the tour."""
        async with self._session() as s:
            row = await s.get(_User, user_id)
        return TourUser(row.conversation_id, row.dismissed_at is not None, row.admin, row.rehearsal) if row else None

    async def _update(self, user_id: str, **values: str | bool | None) -> None:
        async with self._session() as s, s.begin():
            row = await s.get(_User, user_id)
            if row is None:
                row = _User(user_id=user_id, conversation_id=None, dismissed_at=None, created_at=_now())
                s.add(row)
            for k, v in values.items():
                setattr(row, k, v)

    async def set_conversation(self, user_id: str, conversation_id: str, rehearsal: bool = False) -> None:
        await self._update(user_id, conversation_id=conversation_id, rehearsal=rehearsal)

    async def getting_started(self, conversation_id: str) -> bool:
        """Whether the conversation is some user's Getting started one."""
        async with self._session() as s:
            row = (await s.execute(select(_User.user_id).where(_User.conversation_id == conversation_id).limit(1))).first()
        return row is not None

    async def set_admin(self, user_id: str, admin: bool) -> None:
        """Remember whether the user is an admin, as their browser's request showed; no row, no write."""
        async with self._session() as s, s.begin():
            row = await s.get(_User, user_id)
            if row is not None and row.admin != admin:
                row.admin = admin

    async def dismiss(self, user_id: str, dismissed: bool = True) -> None:
        await self._update(user_id, dismissed_at=_now() if dismissed else None)

    async def reset(self, user_id: str) -> None:
        """Forget every mark and show the checklist again; the conversation stays theirs."""
        async with self._session() as s, s.begin():
            await s.execute(delete(_Progress).where(_Progress.user_id == user_id))
        await self.dismiss(user_id, False)
