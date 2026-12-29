"""A message that misses the pending window goes to the conversation."""

from __future__ import annotations

from unittest.mock import AsyncMock, patch

from scooter_contrib_slack import webhooks_handler as slack_h
from scooter_webhooks_lib.store import PENDING_CONVERSATION_ID


def _reply(ts: str) -> dict:
    return {"type": "message", "user": "U1", "channel": "C1", "ts": ts, "thread_ts": "1.0", "text": "late"}


async def _handle(store_result: bool, claim_event):
    forward = AsyncMock()
    with patch.object(slack_h, "_get_bot_id", AsyncMock(return_value="UBOT")), \
         patch.object(slack_h, "sender_of", AsyncMock(return_value=None)), \
         patch.object(slack_h.db, "claim_event", claim_event), \
         patch.object(slack_h.db, "lookup_conversation", AsyncMock(side_effect=[PENDING_CONVERSATION_ID, "conv-new"])), \
         patch.object(slack_h.db, "store_pending_message", AsyncMock(return_value=store_result)) as store, \
         patch.object(slack_h, "_background_forward", forward):
        await slack_h._handle_thread_message(_reply("1.1"))
    store.assert_awaited_once()
    return forward


async def test_a_message_queued_behind_the_flush_is_forwarded(claim_event):
    forward = await _handle(False, claim_event)
    forward.assert_called_once()
    assert forward.call_args.args[0] == "conv-new"


async def test_a_message_queued_while_pending_is_not_forwarded(claim_event):
    forward = await _handle(True, claim_event)
    forward.assert_not_called()
