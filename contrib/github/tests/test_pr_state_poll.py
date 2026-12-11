"""Without webhooks, a poll moves linked PRs' states on as they merge or close."""

from __future__ import annotations

from unittest.mock import AsyncMock, patch

import httpx

from scooter_contrib_github import pr_state_poll as poll
from scooter_contrib_github.webhooks_handler import github


def _github(prs: dict[str, dict]) -> tuple[httpx.AsyncClient, list[str]]:
    """A client whose GitHub answers /repos/{o}/{r}/pulls/{n} from `prs`, recording each path."""
    seen: list[str] = []

    def handle(request: httpx.Request) -> httpx.Response:
        seen.append(request.url.path)
        pr = prs.get(request.url.path)
        return httpx.Response(200, json=pr) if pr else httpx.Response(404)

    return httpx.AsyncClient(transport=httpx.MockTransport(handle)), seen


async def test_poll_records_each_unsettled_prs_state(recorded_states):
    client, seen = _github({
        "/repos/o/r/pulls/1": {"state": "closed", "merged_at": "2026-12-11T00:00:00Z"},
        "/repos/o/r/pulls/2": {"state": "open", "draft": True},
    })
    ids = ["https://github.com/o/r/pull/1", "o/r#2"]
    with patch.object(poll.db, "unsettled_resource_ids", new=AsyncMock(return_value=ids)):
        await poll.poll_once(client)

    assert seen == ["/repos/o/r/pulls/1", "/repos/o/r/pulls/2"]
    assert [c.args for c in recorded_states.await_args_list] == [
        ("github", "pull_request", "https://github.com/o/r/pull/1", "merged"),
        ("github", "pull_request", "o/r#2", "draft"),
    ]


async def test_one_unreadable_pr_does_not_stop_the_rest(recorded_states):
    client, _ = _github({"/repos/o/r/pulls/2": {"state": "closed"}})
    ids = ["https://github.com/o/gone/pull/1", "https://github.com/o/r/pull/2"]
    with patch.object(poll.db, "unsettled_resource_ids", new=AsyncMock(return_value=ids)):
        await poll.poll_once(client)

    assert [c.args[-1] for c in recorded_states.await_args_list] == ["closed"]


async def test_another_hosts_pr_is_skipped(recorded_states):
    """A profile's GHES PR needs that profile's credential, which the webhooks service lacks."""
    client, seen = _github({})
    with patch.object(poll.db, "unsettled_resource_ids", new=AsyncMock(return_value=["https://ghe.example.com/o/r/pull/1"])):
        await poll.poll_once(client)
    assert seen == []


def test_pr_state_reads_api_and_webhook_shapes():
    assert poll.pr_state({"state": "closed", "merged": True}) == "merged"
    assert poll.pr_state({"state": "closed", "merged_at": "2026-12-11T00:00:00Z"}) == "merged"
    assert poll.pr_state({"state": "closed", "merged_at": None}) == "closed"
    assert poll.pr_state({"state": "open", "draft": False}) == "open"


def test_the_poll_runs_only_when_turned_on(monkeypatch):
    from scooter_contrib_github.config import settings

    monkeypatch.setattr(settings, "github_poll_pr_state", False)
    assert github().background is None
    monkeypatch.setattr(settings, "github_poll_pr_state", True)
    assert github().background is poll.poll_forever
