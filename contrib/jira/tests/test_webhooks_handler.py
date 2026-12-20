"""The jira handler through the real extension seam: its gating answers, and its resource shapes arm on import."""

from __future__ import annotations

import logging
from unittest.mock import AsyncMock, patch

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from scooter_contrib_jira import webhooks_handler as jira_h
from scooter_webhooks_lib import tasks


@pytest.fixture
def client():
    """A minimal app with only this contrib's router mounted."""
    app = FastAPI()
    app.include_router(jira_h.router)
    return TestClient(app)


def test_jira_webhook_disabled(client):
    """The off toggle answers `disabled` in-route rather than unmounting."""
    with patch.object(jira_h, "settings") as mock_settings:
        mock_settings.jira_enabled = False
        resp = client.post("/webhooks/jira", json={})
        assert resp.json()["status"] == "disabled"


def test_importing_the_handler_arms_the_resource_shapes():
    """Shapes register by import side effect and nothing else imports them."""
    from scooter_webhooks_lib import resources

    assert "jira" in resources.registered_sources()


async def test_jira_ack_posts_before_the_run():
    """The 'Scooter is on it' ack posts inside the `on_created` hook, before the agent run."""
    order: list[str] = []

    async def rec_post(*a, **k):
        order.append("ack")

    async def fake_create(*args, on_created=None, **kwargs):
        if on_created is not None:
            await on_created("conv-xyz")
        order.append("run")
        return {"conversation_id": "conv-xyz", "result": "done"}

    # AsyncMock for `db` so every store call is awaitable.
    with (
        patch.object(jira_h, "db", new=AsyncMock()),
        patch.object(jira_h, "create_conversation", fake_create),
        patch.object(jira_h, "push_link", new=AsyncMock()),
        patch.object(jira_h, "post_jira_comment", side_effect=rec_post) as post,
        patch.object(jira_h, "conversation_url", lambda cid: f"https://ui/?thread={cid}"),
    ):
        await jira_h._background_create_conversation(
            issue_key="ENG-1", message="hi", conv_title="t",
        )

    assert order == ["ack", "run"]
    assert "conv-xyz" in post.call_args.kwargs["body"]


# --- delivery verification -------------------------------------------------

SECRET = "It's a Secret to Everybody"


def _sign(body: bytes, secret: str = SECRET, method: str = "sha256") -> str:
    import hashlib
    import hmac

    return f"{method}=" + hmac.new(secret.encode(), body, getattr(hashlib, method)).hexdigest()


@pytest.fixture
def jira_settings():
    """Enabled with a secret; tests override fields as needed."""
    with patch.object(jira_h, "settings") as s:
        s.jira_enabled = True
        s.jira_webhook_secret = SECRET
        s.jira_bot_account_id = ""
        yield s


def test_signature_matches_atlassian_vector(jira_settings):
    """The worked example from Atlassian's webhook docs."""
    assert jira_h._signature_problem(
        b"Hello World!",
        "sha256=a4771c39fbe90f317c7824e83ddef3caae9cb3d976c214ace1f2937e133263c9",
    ) is None


@pytest.mark.parametrize("header, reason", [
    ("", "missing header"),
    ("a4771c39fbe90f317c7824e83ddef3caae9cb3d976c214ace1f2937e133263c9", "malformed header"),
    ("md5=a4771c39fbe90f317c7824e83ddef3caae9cb3d976c214ace1f2937e133263c9", "unsupported method"),
    ("sha256=", "signature mismatch"),
    ("sha256=deadbeef", "signature mismatch"),
])
def test_bad_signatures_name_the_reason(jira_settings, header, reason):
    assert jira_h._signature_problem(b"Hello World!", header) == reason


def test_no_secret_is_its_own_reason(jira_settings):
    jira_settings.jira_webhook_secret = ""
    assert jira_h._signature_problem(b"x", _sign(b"x", secret="")) == "no secret configured"


def test_other_websub_methods_accepted(jira_settings):
    assert jira_h._signature_problem(b"x", _sign(b"x", method="sha512")) is None


def test_rejection_logs_the_reason_but_not_the_signature(client, jira_settings, caplog):
    body = b'{"webhookEvent": "comment_created"}'
    signature = _sign(body, secret="wrong")
    with caplog.at_level(logging.WARNING, logger=jira_h.__name__):
        resp = client.post(
            "/webhooks/jira", content=body,
            headers={"X-Hub-Signature": signature, "Content-Type": "application/json"},
        )
    assert resp.status_code == 401
    [record] = [r for r in caplog.records if r.name == jira_h.__name__]
    assert record.levelno == logging.WARNING
    assert record.reason == "signature mismatch"
    assert signature.split("=", 1)[1] not in caplog.text
    assert SECRET not in caplog.text


@pytest.mark.parametrize("enabled, secret, warns", [
    (True, "", True),
    (True, SECRET, False),
    (False, "", False),
])
def test_startup_warns_when_enabled_without_a_secret(jira_settings, caplog, enabled, secret, warns):
    jira_settings.jira_enabled = enabled
    jira_settings.jira_webhook_secret = secret
    with caplog.at_level(logging.WARNING, logger=jira_h.__name__):
        jira_h.jira()
    assert any("JIRA_WEBHOOK_SECRET" in r.getMessage() for r in caplog.records) == warns


def test_unsigned_delivery_is_401(client, jira_settings):
    with patch.object(jira_h, "_handle_comment", new=AsyncMock()) as handle:
        resp = client.post("/webhooks/jira", json={"webhookEvent": "comment_created"})
    assert resp.status_code == 401
    handle.assert_not_called()


def test_wrongly_signed_delivery_is_401(client, jira_settings):
    body = b'{"webhookEvent": "comment_created"}'
    with patch.object(jira_h, "_handle_comment", new=AsyncMock()) as handle:
        resp = client.post(
            "/webhooks/jira", content=body,
            headers={"X-Hub-Signature": _sign(body, secret="wrong"), "Content-Type": "application/json"},
        )
    assert resp.status_code == 401
    handle.assert_not_called()


def test_no_secret_configured_is_401_even_if_signed(client, jira_settings):
    """Fails closed: an unset secret refuses every delivery rather than accepting all."""
    jira_settings.jira_webhook_secret = ""
    body = b'{"webhookEvent": "comment_created"}'
    with patch.object(jira_h, "_handle_comment", new=AsyncMock()) as handle:
        resp = client.post(
            "/webhooks/jira", content=body,
            headers={"X-Hub-Signature": _sign(body, secret=""), "Content-Type": "application/json"},
        )
    assert resp.status_code == 401
    handle.assert_not_called()


async def test_correctly_signed_delivery_is_handled(jira_settings):
    body = b'{"webhookEvent": "comment_created", "comment": {"body": "hi"}}'
    app = FastAPI()
    app.include_router(jira_h.router)
    with patch.object(jira_h, "_handle_comment", new=AsyncMock()) as handle:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as client:
            resp = await client.post(
                "/webhooks/jira", content=body,
                headers={"X-Hub-Signature": _sign(body), "Content-Type": "application/json"},
            )
        await tasks.drain(timeout=5)
    assert resp.status_code == 200
    assert resp.json()["status"] == "ok"
    handle.assert_awaited_once()


# --- label trigger -----------------------------------------------------------

def _label_event(from_s: str, to_s: str) -> dict:
    return {
        "webhookEvent": "jira:issue_updated",
        "issue": {"key": "ENG-7", "fields": {"summary": "s", "description": "d"}},
        "changelog": {"items": [{"field": "labels", "fromString": from_s, "toString": to_s}]},
    }


async def _run_issue_updated(payload: dict) -> AsyncMock:
    db = AsyncMock()
    db.lookup_conversation.return_value = None
    db.get_conversation_for_resource.return_value = None
    with (
        patch.object(jira_h, "db", new=db),
        patch.object(jira_h, "_background_create_conversation", new=AsyncMock()) as bg,
    ):
        await jira_h._handle_issue_updated(payload)
        import asyncio
        await asyncio.sleep(0)
    return bg


async def test_adding_configured_trigger_label_starts_conversation(trigger_policy):
    bg = await _run_issue_updated(_label_event("bug", "bug Scooter"))
    bg.assert_called_once()
    assert bg.call_args.kwargs["issue_key"] == "ENG-7"


async def test_custom_label_trigger_is_honoured(trigger_policy):
    trigger_policy.label_trigger = "ai-please"
    assert (await _run_issue_updated(_label_event("", "scooter"))).call_count == 0
    assert (await _run_issue_updated(_label_event("", "ai-please"))).call_count == 1


async def test_openhands_label_no_longer_triggers(trigger_policy):
    assert (await _run_issue_updated(_label_event("", "openhands"))).call_count == 0


async def test_trigger_label_already_present_does_not_retrigger(trigger_policy):
    """Editing other labels on an issue that already has the trigger label is not an add."""
    assert (await _run_issue_updated(_label_event("scooter", "scooter bug"))).call_count == 0


@pytest.mark.asyncio
async def test_a_new_issue_is_published_for_its_project(monkeypatch):
    from scooter_contrib_jira import webhooks_handler as jira_h

    published = []
    monkeypatch.setattr(jira_h, "publish_event", AsyncMock(side_effect=lambda e: published.append(e) or True))
    monkeypatch.setattr(jira_h, "sender_of", AsyncMock(return_value=None))
    await jira_h._dispatch("jira:issue_created", {
        "user": {"displayName": "Ana"},
        "issue": {"key": "OPS-7", "fields": {"summary": "Disk full", "project": {"key": "OPS"}, "issuetype": {"name": "Bug"}}},
    })
    (event,) = published
    assert event.topic == "jira.issue.created"
    assert event.scopes == ["jira:project:OPS"]
    assert "Disk full" in event.body
    assert event.authored_by == [None]


@pytest.mark.asyncio
async def test_a_status_change_reaches_the_linked_conversation(monkeypatch):
    from scooter_contrib_jira import webhooks_handler as jira_h

    published = []
    monkeypatch.setattr(jira_h, "publish_event", AsyncMock(side_effect=lambda e: published.append(e) or True))
    monkeypatch.setattr(jira_h.db, "lookup_conversation", AsyncMock(return_value="conv-9"))
    monkeypatch.setattr(jira_h.db, "get_conversation_for_resource", AsyncMock(return_value=None))
    await jira_h._publish_transition({
        "user": {"displayName": "Ana", "accountId": "a1"},
        "issue": {"key": "OPS-7", "fields": {"project": {"key": "OPS"}}},
        "changelog": {"id": "100", "items": [{"field": "status", "fromString": "To Do", "toString": "In Progress"}]},
    })
    (event,) = published
    assert event.topic == "jira.issue.transitioned"
    assert event.linked == ["conv-9"]
    assert event.data == {"issue": "OPS-7", "from": "To Do", "to": "In Progress"}
    assert [s.external_id for s in event.authored_by] == ["a1"]
