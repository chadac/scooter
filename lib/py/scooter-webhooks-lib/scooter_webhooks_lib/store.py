"""The conversation-mapping store: async engine, session, and query helpers.

Maps an external thread (a Slack thread, a GitHub PR, a Jira issue) to the
conversation it spawned. ``init_db()`` is called once at service startup with the
app's database settings, typed by the `DatabaseConfig` protocol.
"""

from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from typing import AsyncGenerator, Protocol, runtime_checkable

from sqlalchemy import and_, delete, insert, literal, or_, select, update
from sqlalchemy.dialects import postgresql, sqlite
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from . import resources
from .sender import Sender

# The ORM classes are generated from lib/sql/webhooks/schema.sql; the generator pluralizes names, aliased back to singular here.
from scooter_schema.webhooks import (
    ConversationMap,
    PendingMessages as PendingMessage,
    ProcessedEvents as ProcessedEvent,
    ResourceLinks as ResourceLink,
)

logger = logging.getLogger(__name__)
_C = {"component": "store"}


@runtime_checkable
class DatabaseConfig(Protocol):
    """What this store needs from the app's settings object: the DSN and an informational host label."""

    dsn: str
    db_host: str

PENDING_CONVERSATION_ID = "__pending__"
_PENDING_TIMEOUT_SECONDS = 120
# Longer than any provider keeps retrying a delivery.
_PROCESSED_EVENT_TTL = timedelta(days=1)

_engine = None
_session_factory: async_sessionmaker[AsyncSession] | None = None


async def init_db(settings: DatabaseConfig) -> None:
    """Initialize the async engine; tables are provisioned by the Atlas migrate job from lib/sql/webhooks/schema.sql, not here."""
    global _engine, _session_factory
    # pool_pre_ping recycles a connection the server closed underneath us, and pool_recycle retires one before common idle timeouts.
    # Bounded so every replica fits under the shared Postgres's max_connections.
    sizing = {"pool_size": 2, "max_overflow": 4} if settings.dsn.startswith("postgresql") else {}
    _engine = create_async_engine(
        settings.dsn,
        echo=False,
        pool_pre_ping=True,
        pool_recycle=1800,
        **sizing,
    )
    _session_factory = async_sessionmaker(_engine, expire_on_commit=False)
    logger.info("database initialized", extra={**_C, "db_host": settings.db_host})


async def close_db() -> None:
    """Dispose of the engine."""
    global _engine, _session_factory
    if _engine:
        await _engine.dispose()
    _engine = None
    _session_factory = None


@asynccontextmanager
async def get_session() -> AsyncGenerator[AsyncSession, None]:
    """Yield an async session with auto-commit on success."""
    assert _session_factory is not None, "Database not initialized. Call init_db() first."
    async with _session_factory() as session:
        async with session.begin():
            yield session


def _insert(table):
    """An INSERT in the engine's dialect, which is what carries ON CONFLICT."""
    assert _engine is not None, "Database not initialized. Call init_db() first."
    dialect = postgresql if _engine.dialect.name == "postgresql" else sqlite
    return dialect.insert(table)


# ---------------------------------------------------------------------------
# Processed event helpers
# ---------------------------------------------------------------------------


async def claim_event(source: str, event_id: str) -> bool:
    """Record a delivery atomically across replicas; True only for its first claimant."""
    async with get_session() as session:
        claimed = (
            await session.execute(
                _insert(ProcessedEvent)
                .values(source=source, event_id=event_id)
                .on_conflict_do_nothing()
                .returning(ProcessedEvent.event_id)
            )
        ).scalar_one_or_none() is not None
        if claimed:
            await session.execute(
                delete(ProcessedEvent).where(
                    ProcessedEvent.created_at < datetime.now(timezone.utc) - _PROCESSED_EVENT_TTL
                )
            )
        return claimed


# ---------------------------------------------------------------------------
# Conversation map helpers
# ---------------------------------------------------------------------------


async def lookup_conversation(source: str, resource_type: str, resource_id: str) -> str | None:
    """The conversation for a resource, or None, clearing a pending entry older than _PENDING_TIMEOUT_SECONDS."""
    async with get_session() as session:
        row = (
            await session.execute(
                select(ConversationMap)
                .where(
                    ConversationMap.source == source,
                    ConversationMap.resource_type == resource_type,
                    ConversationMap.resource_id == resource_id,
                )
            )
        ).scalar_one_or_none()

        if row is None:
            return None

        if row.conversation_id == PENDING_CONVERSATION_ID:
            created = row.created_at
            if created.tzinfo is None:
                created = created.replace(tzinfo=timezone.utc)
            age = (datetime.now(timezone.utc) - created).total_seconds()
            if age > _PENDING_TIMEOUT_SECONDS:
                await session.execute(
                    delete(ConversationMap).where(
                        ConversationMap.source == source,
                        ConversationMap.resource_type == resource_type,
                        ConversationMap.resource_id == resource_id,
                    )
                )
                await session.execute(
                    delete(PendingMessage).where(
                        PendingMessage.source == source,
                        PendingMessage.resource_type == resource_type,
                        PendingMessage.resource_id == resource_id,
                    )
                )
                logger.warning(
                    "cleared stale pending conversation",
                    extra={
                        **_C,
                        "source": source,
                        "resource_type": resource_type,
                        "resource_id": resource_id,
                        "age_s": int(age),
                    },
                )
                return None

        return row.conversation_id


async def store_conversation(
    source: str, resource_type: str, resource_id: str, conversation_id: str
) -> None:
    """Upsert the mapping from an external resource to a conversation."""
    stmt = _insert(ConversationMap).values(
        source=source,
        resource_type=resource_type,
        resource_id=resource_id,
        conversation_id=conversation_id,
    )
    async with get_session() as session:
        await session.execute(
            stmt.on_conflict_do_update(
                index_elements=["source", "resource_type", "resource_id"],
                set_={"conversation_id": stmt.excluded.conversation_id},
            )
        )

    logger.info(
        "stored mapping",
        extra={
            **_C,
            "source": source,
            "resource_type": resource_type,
            "resource_id": resource_id,
            "conversation_id": conversation_id,
        },
    )


async def claim_conversation(
    source: str, resource_type: str, resource_id: str, conversation_id: str
) -> bool:
    """Map a resource only if it is unmapped; True if this call created the mapping."""
    async with get_session() as session:
        return (
            await session.execute(
                _insert(ConversationMap)
                .values(
                    source=source,
                    resource_type=resource_type,
                    resource_id=resource_id,
                    conversation_id=conversation_id,
                )
                .on_conflict_do_nothing()
                .returning(ConversationMap.id)
            )
        ).scalar_one_or_none() is not None


async def store_slack_metadata(
    conversation_id: str, channel: str, message_ts: str
) -> None:
    """Store Slack channel and message timestamp for status updates."""
    async with get_session() as session:
        await session.execute(
            update(ConversationMap)
            .where(ConversationMap.conversation_id == conversation_id)
            .values(slack_channel=channel, slack_ts=message_ts)
        )


async def update_last_status(conversation_id: str, status: str) -> None:
    """Update the last known status for a conversation."""
    async with get_session() as session:
        await session.execute(
            update(ConversationMap)
            .where(ConversationMap.conversation_id == conversation_id)
            .values(last_status=status)
        )


async def get_active_conversations() -> list[dict]:
    """Get all conversations that have tracking metadata (note_id or slack_ts set)."""
    async with get_session() as session:
        rows = (
            await session.execute(
                select(ConversationMap).where(
                    (ConversationMap.note_id.is_not(None))
                    | (ConversationMap.slack_ts.is_not(None))
                )
            )
        ).scalars().all()

        return [
            {
                "conversation_id": r.conversation_id,
                "source": r.source,
                "resource_id": r.resource_id,
                "project_id": r.project_id,
                "noteable_type": r.noteable_type,
                "noteable_iid": r.noteable_iid,
                "note_id": r.note_id,
                "slack_channel": r.slack_channel,
                "slack_ts": r.slack_ts,
                "last_status": r.last_status,
            }
            for r in rows
        ]


# ---------------------------------------------------------------------------
# Resource link helpers
# ---------------------------------------------------------------------------


async def link_resource(
    conversation_id: str, source: str, resource_type: str, resource_id: str
) -> bool:
    """Link a resource to a conversation, storing the canonical shape and treating an existing row in any known shape as already linked; True if newly inserted."""
    rtype, rid = resources.canonical_link(source, resource_type, resource_id)
    async with get_session() as session:
        for vtype, vid in resources.link_variants(source, resource_type, resource_id):
            existing = (
                await session.execute(
                    select(ResourceLink).where(
                        ResourceLink.source == source,
                        ResourceLink.resource_type == vtype,
                        ResourceLink.resource_id == vid,
                    )
                )
            ).scalar_one_or_none()
            if existing:
                return False

        return (
            await session.execute(
                _insert(ResourceLink)
                .values(
                    conversation_id=conversation_id,
                    source=source,
                    resource_type=rtype,
                    resource_id=rid,
                    # A URL-shaped canonical id also fills the column the UI links and the agent-host derives a ref from.
                    url=rid if rid.startswith(("http://", "https://")) else None,
                )
                .on_conflict_do_nothing()
                .returning(ResourceLink.id)
            )
        ).scalar_one_or_none() is not None


async def get_conversation_for_resource(
    source: str, resource_type: str, resource_id: str
) -> str | None:
    """The conversation linked to a resource in any of its stored shapes (see resources.link_variants)."""
    async with get_session() as session:
        for vtype, vid in resources.link_variants(source, resource_type, resource_id):
            row = (
                await session.execute(
                    select(ResourceLink).where(
                        ResourceLink.source == source,
                        ResourceLink.resource_type == vtype,
                        ResourceLink.resource_id == vid,
                    )
                )
            ).scalar_one_or_none()
            if row:
                return row.conversation_id
        return None

async def conversations_for(refs: list[tuple[str, str, str]]) -> list[str | None]:
    """Each ref's conversation, as lookup_conversation then get_conversation_for_resource find it, in two queries."""
    if not refs:
        return []
    variants = {
        ref: [(ref[0], vtype, vid) for vtype, vid in resources.link_variants(*ref)] for ref in refs
    }
    async with get_session() as session:
        mapped = {
            (r.source, r.resource_type, r.resource_id): r.conversation_id
            for r in (
                await session.execute(
                    select(ConversationMap).where(
                        or_(*(
                            and_(
                                ConversationMap.source == s,
                                ConversationMap.resource_type == t,
                                ConversationMap.resource_id == i,
                            )
                            for s, t, i in refs
                        ))
                    )
                )
            ).scalars()
        }
        linked = {
            (r.source, r.resource_type, r.resource_id): r.conversation_id
            for r in (
                await session.execute(
                    select(ResourceLink).where(
                        or_(*(
                            and_(
                                ResourceLink.source == s,
                                ResourceLink.resource_type == t,
                                ResourceLink.resource_id == i,
                            )
                            for vs in variants.values()
                            for s, t, i in vs
                        ))
                    )
                )
            ).scalars()
        }
    out: list[str | None] = []
    for ref in refs:
        conv_id = mapped.get(ref)
        # Only lookup_conversation clears a stale pending entry.
        if conv_id == PENDING_CONVERSATION_ID:
            conv_id = await lookup_conversation(*ref)
        if not conv_id:
            conv_id = next((linked[v] for v in variants[ref] if v in linked), None)
        out.append(conv_id)
    return out


async def unsettled_resource_ids(source: str, resource_type: str) -> list[str]:
    """Ids of this kind's links whose state may still change: unknown, open or draft."""
    rtypes = resources.type_variants(source, resource_type)
    async with get_session() as session:
        rows = await session.execute(
            select(ResourceLink.resource_id).where(
                ResourceLink.source == source,
                ResourceLink.resource_type.in_(rtypes),
                or_(ResourceLink.state.is_(None), ResourceLink.state.in_(("open", "draft"))),
            )
        )
        return list(rows.scalars())


async def set_resource_state(source: str, resource_type: str, resource_id: str, state: str) -> bool:
    """Record a PR/MR's open/draft/merged/closed on its link in whichever shape it was stored; True if a row changed."""
    async with get_session() as session:
        for vtype, vid in resources.link_variants(source, resource_type, resource_id):
            result = await session.execute(
                update(ResourceLink)
                .where(
                    ResourceLink.source == source,
                    ResourceLink.resource_type == vtype,
                    ResourceLink.resource_id == vid,
                    ResourceLink.state.is_distinct_from(state),
                )
                .values(state=state)
            )
            if result.rowcount:
                return True
        return False


async def resources_for_conversation(
    conversation_id: str, source: str | None = None, resource_type: str | None = None
) -> list[tuple[str, str, str]]:
    """Every (source, resource_type, resource_id) linked to a conversation, oldest first, with `resource_type` matched in its canonical spelling."""
    wanted_type = (
        resources.canonical_resource_type(source, resource_type)
        if source and resource_type
        else resource_type
    )
    async with get_session() as session:
        stmt = select(ResourceLink).where(ResourceLink.conversation_id == conversation_id)
        if source:
            stmt = stmt.where(ResourceLink.source == source)
        if wanted_type:
            stmt = stmt.where(ResourceLink.resource_type == wanted_type)
        rows = (await session.execute(stmt.order_by(ResourceLink.id.asc()))).scalars().all()
        return [(r.source, r.resource_type, r.resource_id) for r in rows]


# ---------------------------------------------------------------------------
# Pending message helpers
# ---------------------------------------------------------------------------


def is_pending(conversation_id: str | None) -> bool:
    """True if the conversation_id is the pending placeholder."""
    return conversation_id == PENDING_CONVERSATION_ID


async def store_pending_message(
    source: str, resource_type: str, resource_id: str, message: str, sender: Sender | None = None
) -> bool:
    """Queue a message only while still PENDING; True if queued."""
    async with get_session() as session:
        pending_row = (
            select(
                literal(source), literal(resource_type), literal(resource_id), literal(message),
                literal(sender.to_payload() if sender is not None else None, PendingMessage.sender.type),
            )
            .where(
                ConversationMap.source == source,
                ConversationMap.resource_type == resource_type,
                ConversationMap.resource_id == resource_id,
                ConversationMap.conversation_id == PENDING_CONVERSATION_ID,
            )
            .with_for_update(read=True)
        )
        stmt = (
            insert(PendingMessage)
            .from_select(["source", "resource_type", "resource_id", "message", "sender"], pending_row)
            .returning(PendingMessage.id)
        )
        queued = (await session.execute(stmt)).first() is not None
    logger.info(
        "queued pending message" if queued else "conversation no longer pending, not queued",
        extra={
            **_C,
            "source": source,
            "resource_type": resource_type,
            "resource_id": resource_id,
        },
    )
    return queued


async def get_and_clear_pending_messages(
    source: str, resource_type: str, resource_id: str
) -> list[tuple[str, Sender | None]]:
    """Get and delete the pending messages for a resource, each with its sender, leaving any queued meanwhile."""
    async with get_session() as session:
        rows = (
            await session.execute(
                select(PendingMessage)
                .where(
                    PendingMessage.source == source,
                    PendingMessage.resource_type == resource_type,
                    PendingMessage.resource_id == resource_id,
                )
                .order_by(PendingMessage.id.asc())
            )
        ).scalars().all()

        messages = [(r.message, _stored_sender(r.sender)) for r in rows]

        if rows:
            await session.execute(
                delete(PendingMessage).where(PendingMessage.id.in_([r.id for r in rows]))
            )

        return messages


def _stored_sender(data: dict | None) -> Sender | None:
    """A queued message's sender; an unreadable one is dropped, never guessed."""
    if not data:
        return None
    try:
        return Sender.from_payload(data)
    except (KeyError, ValueError):
        logger.warning("dropped unreadable pending sender", extra=_C)
        return None


async def clear_conversation(
    source: str, resource_type: str, resource_id: str
) -> None:
    """Remove a conversation mapping."""
    async with get_session() as session:
        await session.execute(
            delete(ConversationMap).where(
                ConversationMap.source == source,
                ConversationMap.resource_type == resource_type,
                ConversationMap.resource_id == resource_id,
            )
        )
    logger.info(
        "cleared conversation mapping",
        extra={
            **_C,
            "source": source,
            "resource_type": resource_type,
            "resource_id": resource_id,
        },
    )
