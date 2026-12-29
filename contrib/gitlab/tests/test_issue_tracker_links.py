"""gitlab finds tickets through whichever trackers registered, so it works with none."""

from __future__ import annotations

import re
from unittest.mock import AsyncMock

import pytest

from scooter_contrib_gitlab import webhooks_handler as gitlab_h
from scooter_webhooks_lib import issue_trackers
from scooter_webhooks_lib.issue_trackers import issue_refs, register_issue_tracker

pytestmark = pytest.mark.asyncio


@pytest.fixture(autouse=True)
def link(monkeypatch):
    monkeypatch.setattr(issue_trackers, "_trackers", {})
    convs = {("jira", "issue", "ENG-42"): "conv-1"}
    monkeypatch.setattr(gitlab_h.db, "lookup_conversation", AsyncMock(side_effect=lambda *k: convs.get(k)))
    monkeypatch.setattr(gitlab_h.db, "get_conversation_for_resource", AsyncMock(return_value=None))
    link = AsyncMock()
    monkeypatch.setattr(gitlab_h.db, "link_resource", link)
    return link


async def test_an_mr_naming_a_registered_tracker_ticket_joins_its_conversation(link):
    register_issue_tracker("jira", "issue", lambda *t: [m for x in t for m in re.findall(r"\b[A-Z]+-\d+\b", x)])

    conv = await gitlab_h._infer_conversation_from_tickets(
        issue_refs("ENG-42: fix login", "feat/ENG-42"), "merge_request", "g/r!7",
    )

    assert conv == "conv-1"
    link.assert_awaited_once_with("conv-1", "gitlab", "merge_request", "g/r!7")


async def test_with_no_tracker_registered_nothing_links(link):
    refs = issue_refs("ENG-42: fix login")

    assert refs == []
    assert await gitlab_h._infer_conversation_from_tickets(refs, "merge_request", "g/r!7") is None
    link.assert_not_awaited()
