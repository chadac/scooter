"""Webhooks service: receives events from external sources and spawns agent conversations in the agent-host."""

import asyncio
from contextlib import asynccontextmanager

import uvicorn
from fastapi import FastAPI

from scooter_webhooks_lib import store as db

from .config import db_settings, settings
from scooter_lib.logging_config import configure_logging
from scooter_webhooks_lib.registry import discover_webhooks
from scooter_webhooks_lib import agent_host_client, events, policy, tasks

# Bound at import rather than in the lifespan, since handlers are discovered at import.
agent_host_client.init(settings)
policy.init(settings)

configure_logging("webhooks", settings.log_level)


@asynccontextmanager
async def lifespan(app: FastAPI):
    await db.init_db(db_settings)
    events.init_events(db_settings.event_queue_dsn)
    loops = [
        asyncio.create_task(h.background(), name=f"{h.name}.background")
        for h in _handlers if h.background is not None
    ]
    yield
    for loop in loops:
        loop.cancel()
    await asyncio.gather(*loops, return_exceptions=True)
    # Let in-flight deliveries finish before the pool closes.
    await tasks.drain(timeout=10)
    await db.close_db()
    await events.close_events()


app = FastAPI(title="agent-manager webhooks", version="0.1.0", lifespan=lifespan)

# Discover handler modules and mount each one's router; the built-in package is passed
# in so the registry carries no import of this app.
from . import handlers as _builtin_handlers  # noqa: E402

_handlers = discover_webhooks([_builtin_handlers])
for _handler in _handlers:
    app.include_router(_handler.router)


@app.get("/health")
async def health():
    return {"status": "ok"}


def main():
    uvicorn.run(
        "webhooks.app:app",
        host="0.0.0.0",
        port=8080,
        log_level="info",
        # Named explicitly so a missing WS dependency is an import error rather than a silent 404.
        ws="websockets",
    )
