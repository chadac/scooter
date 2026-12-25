"""Approval cards a broker raises or withdraws, queued for the owning host."""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any, Callable

from .approvals import ApiError, Store

logger = logging.getLogger(__name__)
_C = {"component": "cards"}

# The agent-host's applyConversationEvent reads these.
RAISED_TOPIC = "conversation.card.raised"
WITHDRAWN_TOPIC = "conversation.card.withdrawn"


@dataclass
class Cards:
    store: Store
    now_ms: Callable[[], int]

    def raise_card(self, key: str, contrib: str, body: dict) -> str:
        """Queue a raise; returns the conversation id."""
        request_id = body.get("request_id")
        if not isinstance(request_id, str) or not request_id:
            raise ApiError(400, "request_id required")
        # The card is the contrib's, opaque here, as on the host.
        card: dict[str, Any] = {**body, "contrib": contrib, "request_id": request_id}
        return self._publish(key, RAISED_TOPIC, card, f"Approval requested: {contrib}")

    def withdraw(self, key: str, contrib: str, request_id: str) -> str:
        """Queue a withdrawal; returns the conversation id."""
        card = {"contrib": contrib, "request_id": request_id}
        return self._publish(key, WITHDRAWN_TOPIC, card, f"Approval withdrawn: {contrib}")

    def _publish(self, key: str, topic: str, card: dict, title: str) -> str:
        conv = self.store.conversation(key)
        if conv is None:
            raise ApiError(404, "unknown conversation")
        conv_id = conv["id"]
        self.store.publish({
            "topic": topic,
            "source": "controller",
            "resource": f"card:{conv_id}:{card['contrib']}:{card['request_id']}",
            "conversation_id": conv_id,
            "linked": [conv_id],
            "title": title,
            "body": "",
            "data": card,
            # A broker retry queues once.
            "dedupe_key": f"{topic}:{card['contrib']}:{card['request_id']}",
            "created_at": self.now_ms(),
        })
        logger.info("card queued", extra={**_C, "topic": topic, "conversation_id": conv_id, "request_id": card["request_id"]})
        return conv_id
