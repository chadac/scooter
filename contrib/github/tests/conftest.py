"""Bind the deployment-wide trigger policy the handler reads, since these tests drive the handler without the service."""

from __future__ import annotations

from dataclasses import dataclass, field

import pytest

from scooter_webhooks_lib import policy


@dataclass
class TriggerPolicy:
    """The defaults the webhooks service ships."""

    mention_pattern: str = "@agent"
    label_trigger: str = "scooter"
    ignore_usernames: str = ""
    ignore_bot_authors: bool = True
    repo_descriptions: dict[str, str] = field(default_factory=dict)

    def get_repo_descriptions(self) -> dict[str, str]:
        return self.repo_descriptions


@pytest.fixture(autouse=True)
def trigger_policy() -> TriggerPolicy:
    cfg = TriggerPolicy()
    policy.init(cfg)
    return cfg


@pytest.fixture(autouse=True)
def no_merge_blocker_lookup():
    """Handlers would read GitHub for the merge note; tests opt in by patching it."""
    from unittest.mock import AsyncMock, patch

    from scooter_contrib_github import webhooks_handler as gh

    with patch.object(gh, "_merge_blockers", new=AsyncMock(return_value=None)) as lookup:
        yield lookup


@pytest.fixture(autouse=True)
def recorded_states():
    """Every PR event records the link's state in the webhooks database; tests read what was written."""
    from unittest.mock import AsyncMock, patch

    from scooter_contrib_github import webhooks_handler as gh

    with patch.object(gh.db, "set_resource_state", new=AsyncMock(return_value=True)) as record:
        yield record


@pytest.fixture(autouse=True)
def published(monkeypatch):
    """Published events, replayed to linked conversations like the fallback."""
    from scooter_contrib_github import webhooks_handler as gh

    events = []

    async def publish(event):
        events.append(event)
        for conv in event.linked:
            await gh.send_message(conv, f"{event.title}\n\n{event.body}", priority=True, source=event.source)
        return True

    monkeypatch.setattr(gh, "publish_event", publish)
    return events
