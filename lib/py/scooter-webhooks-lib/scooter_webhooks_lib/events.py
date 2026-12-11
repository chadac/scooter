"""Publishing machine events to agent-host's notification bus."""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field

from scooter_lib.logging_config import format_error
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

from scooter_schema.agent_host import EventQueue

from .agent_host_client import send_message
from .sender import Sender

logger = logging.getLogger(__name__)
_C = {"component": "events"}

_engine: AsyncEngine | None = None


def init_events(dsn: str | None) -> None:
    """Bind the event queue; None keeps the direct-send fallback."""
    global _engine
    if dsn:
        # Inserts are tiny and rare, so one connection suffices.
        _engine = create_async_engine(dsn, pool_pre_ping=True, pool_recycle=1800, pool_size=1, max_overflow=2)
        logger.info("event queue enabled", extra=_C)


async def close_events() -> None:
    global _engine
    if _engine is not None:
        await _engine.dispose()
    _engine = None


@dataclass
class Event:
    """One machine event, about `resource` and within `scopes`."""

    source: str
    topic: str
    resource: str
    title: str
    body: str
    scopes: list[str] = field(default_factory=list)
    linked: list[str] = field(default_factory=list)
    data: dict = field(default_factory=dict)
    # Authors of quoted text, None if unidentifiable; each taints.
    authored_by: list[Sender | None] = field(default_factory=list)
    dedupe_key: str | None = None


async def publish_event(event: Event) -> bool:
    """Append `event`; False when deduped or the write failed."""
    if _engine is None:
        return await _send_direct(event)
    stmt = (
        insert(EventQueue)
        .values(
            topic=event.topic,
            source=event.source,
            resource=event.resource,
            scopes=event.scopes,
            linked=event.linked,
            title=event.title,
            body=event.body,
            data=event.data,
            authored_by=[_author(a) for a in event.authored_by] or None,
            dedupe_key=event.dedupe_key,
            created_at=int(time.time() * 1000),
        )
        .on_conflict_do_nothing()
        .returning(EventQueue.id)
    )
    try:
        async with _engine.begin() as conn:
            row = (await conn.execute(stmt)).first()
    except Exception as e:  # noqa: BLE001
        logger.error(
            "event publish failed; sending to linked conversations directly",
            extra={**_C, "topic": event.topic, "error": format_error(e)},
        )
        return await _send_direct(event)
    return row is not None


async def _send_direct(event: Event) -> bool:
    """The fallback: the old behaviour, one message per linked conversation."""
    sent = False
    for conversation_id in event.linked:
        sent = await send_message(conversation_id, f"{event.title}\n\n{event.body}", source=event.source) or sent
    return sent


def _author(sender: Sender | None) -> dict:
    """An authored_by entry as agent-host reads it."""
    if sender is None:
        return {"kind": "unknown"}
    out = {"provider": sender.provider, "externalId": sender.external_id, "handle": sender.handle}
    if sender.display_name:
        out["displayName"] = sender.display_name
    return out
