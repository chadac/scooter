"""Tier 1: who the /tasks API admits — the relay key, a verified ServiceAccount, or anyone locally."""

import httpx
import pytest
import pytest_asyncio
from scooter_lib.svcauth import Review, Verifier

import scheduler.app as appmod
import scheduler.callerauth as callerauth
from scheduler.config import settings
from scheduler.metrics import create_metrics

from conftest import sqlite_store

AGENT_HOST = "system:serviceaccount:agent-sandbox:agent-host"


@pytest_asyncio.fixture
async def client(monkeypatch):
    store = await sqlite_store()
    appmod.app.state.store = store
    appmod.app.state.metrics = create_metrics(enabled=False)
    monkeypatch.setattr(settings, "relay_key", "")
    monkeypatch.setattr(settings, "caller_service_accounts", "")

    async def review(token: str) -> Review:
        if token == "boom":
            raise RuntimeError("apiserver unreachable")
        return {
            "host-token": Review(ok=True, username=AGENT_HOST),
            "other-token": Review(ok=True, username="system:serviceaccount:agent-sandbox:sandbox-abc"),
        }.get(token, Review(ok=False))

    monkeypatch.setattr(callerauth, "_verifier", Verifier(review))
    transport = httpx.ASGITransport(app=appmod.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://t") as c:
        yield c
    await store.dispose()


def bearer(token: str) -> dict:
    return {"authorization": f"Bearer {token}"}


async def test_open_when_nothing_is_configured(client):
    assert (await client.get("/tasks")).status_code == 200


async def test_relay_key_alone_gates_on_the_key(client, monkeypatch):
    monkeypatch.setattr(settings, "relay_key", "k")
    assert (await client.get("/tasks")).status_code == 401
    assert (await client.get("/tasks", headers=bearer("wrong"))).status_code == 401
    assert (await client.get("/tasks", headers=bearer("k"))).status_code == 200


async def test_service_accounts_admit_only_the_listed_caller(client, monkeypatch):
    monkeypatch.setattr(settings, "caller_service_accounts", AGENT_HOST)
    assert (await client.get("/tasks")).status_code == 401
    assert (await client.get("/tasks", headers=bearer("garbage"))).status_code == 401
    assert (await client.get("/tasks", headers=bearer("other-token"))).status_code == 403
    assert (await client.get("/tasks", headers=bearer("host-token"))).status_code == 200


async def test_review_outage_admits_nobody(client, monkeypatch):
    monkeypatch.setattr(settings, "caller_service_accounts", AGENT_HOST)
    assert (await client.get("/tasks", headers=bearer("boom"))).status_code == 503


async def test_relay_key_still_works_beside_service_accounts(client, monkeypatch):
    monkeypatch.setattr(settings, "relay_key", "k")
    monkeypatch.setattr(settings, "caller_service_accounts", AGENT_HOST)
    assert (await client.get("/tasks", headers=bearer("k"))).status_code == 200
    assert (await client.get("/tasks", headers=bearer("host-token"))).status_code == 200
    assert (await client.get("/tasks", headers=bearer("other-token"))).status_code == 403


async def test_every_task_route_is_gated(client, monkeypatch):
    monkeypatch.setattr(settings, "caller_service_accounts", AGENT_HOST)
    body = {"title": "t", "prompt": "p", "cron": "0 9 * * *"}
    assert (await client.post("/tasks", json=body, headers={"x-auth-user": "alice"})).status_code == 401
    assert (await client.get("/tasks/x")).status_code == 401
    assert (await client.patch("/tasks/x", json={"title": "y"})).status_code == 401
    assert (await client.delete("/tasks/x")).status_code == 401
    assert (await client.get("/tasks/x/runs")).status_code == 401
    assert (await client.post("/tasks/x/run")).status_code == 401
    # Authorised by the run token, not the caller check.
    r = await client.post("/runs/x/conversations", json={"conversation_id": "c", "owner": "o"})
    assert r.status_code == 403
