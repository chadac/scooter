"""publish_event: the queue, else the linked conversations."""

from unittest.mock import AsyncMock, patch

import pytest

from scooter_webhooks_lib import events
from scooter_webhooks_lib.sender import Level, Sender


@pytest.mark.asyncio
async def test_without_a_queue_it_sends_to_each_linked_conversation():
    events.init_events(None)
    with patch.object(events, "send_message", new=AsyncMock(return_value=True)) as send:
        ok = await events.publish_event(events.Event(
            source="github", topic="github.ci.failed", resource="github:pull_request:o/r#1",
            title="CI FAILED", body="details", linked=["c1", "c2"],
        ))
    assert ok
    assert [c.args[0] for c in send.call_args_list] == ["c1", "c2"]
    assert send.call_args.args[1] == "CI FAILED\n\ndetails"
    assert send.call_args.kwargs["source"] == "github"


@pytest.mark.asyncio
async def test_an_unlinked_event_without_a_queue_goes_nowhere():
    events.init_events(None)
    with patch.object(events, "send_message", new=AsyncMock(return_value=True)) as send:
        assert not await events.publish_event(events.Event(source="github", topic="github.push", resource="r", title="t", body="b"))
    assert not send.called


def test_authors_carry_the_stable_id_or_say_unknown():
    s = Sender(provider="github", external_id="42", handle="chadac", level=Level.MEMBER)
    assert events._author(s) == {"provider": "github", "externalId": "42", "handle": "chadac"}
    assert events._author(None) == {"kind": "unknown"}
