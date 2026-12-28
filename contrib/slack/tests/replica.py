"""One webhooks replica in its own process: deliver a Slack envelope, print the prompts sent.

Run by test_retry_across_replicas.py as `python replica.py <sqlite-path> <envelope-json>`.
The store is real and points at the shared file; only the agent and Slack are faked.
"""

from __future__ import annotations

import asyncio
import json
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from unittest.mock import AsyncMock, patch

import httpx
from fastapi import FastAPI
from sqlalchemy import event

from scooter_contrib_slack import webhooks_handler as slack_h
from scooter_contrib_slack.config import settings
from scooter_webhooks_lib import policy, store


@dataclass
class _Config:
    dsn: str
    db_host: str = "local"


@dataclass
class _Policy:
    mention_pattern: str = "@scooter"
    label_trigger: str = "scooter"
    ignore_usernames: str = ""
    ignore_bot_authors: bool = True

    def get_repo_descriptions(self) -> dict[str, str]:
        return {}


async def deliver(db_path: str, envelope: dict) -> list[str]:
    """Post the envelope to this replica's handler and return the prompts it sent the agent."""
    await store.init_db(_Config(dsn=f"sqlite+aiosqlite:///{db_path}"))

    @event.listens_for(store._engine.sync_engine, "connect")
    def _sqlite_now(dbapi_conn, _record):
        dbapi_conn.execute("PRAGMA busy_timeout = 10000")
        dbapi_conn.create_function("now", 0, lambda: datetime.now(timezone.utc).isoformat(sep=" "))

    policy.init(_Policy())
    prompts: list[str] = []

    async def create(message, *, on_created=None, **_kw):
        prompts.append(message)
        await on_created("conv-new")
        return {"conversation_id": "conv-new", "result": "ok"}

    async def send(conv, message, **_kw):
        prompts.append(message)
        return True

    app = FastAPI()
    app.include_router(slack_h.router)
    with (
        patch.object(settings, "slack_enabled", True),
        patch.object(slack_h, "_verify_slack_signature", return_value=True),
        patch.object(slack_h, "_get_bot_id", AsyncMock(return_value="UBOT")),
        patch.object(slack_h, "create_conversation", side_effect=create),
        patch.object(slack_h, "send_message", side_effect=send),
        patch.object(slack_h, "resolve_owner", AsyncMock(return_value=None)),
        patch.object(slack_h, "add_slack_reaction", AsyncMock()),
        patch.object(slack_h, "push_link", AsyncMock()),
        patch.object(slack_h, "post_slack_message", AsyncMock()),
        patch.object(slack_h, "conversation_url", lambda cid: f"http://x/?thread={cid}"),
    ):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://replica") as client:
            r = await client.post("/webhooks/slack", json=envelope)
            r.raise_for_status()
        # The handler dispatches on background tasks; let them finish.
        pending = [t for t in asyncio.all_tasks() if t is not asyncio.current_task()]
        await asyncio.gather(*pending)
    await store.close_db()
    return prompts


if __name__ == "__main__":
    print(json.dumps(asyncio.run(deliver(sys.argv[1], json.loads(sys.argv[2])))))
