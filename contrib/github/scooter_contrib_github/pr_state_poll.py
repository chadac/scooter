"""Without webhooks, poll the linked PRs that can still change so their icons follow merges and closes."""

from __future__ import annotations

import asyncio
import logging
from urllib.parse import urlsplit

import httpx

from scooter_webhooks_lib import store as db

from .config import settings
from .resources import _GITHUB_SHORT_RE, _id_variants
from .responses import GITHUB_API, _headers_for_repo

logger = logging.getLogger(__name__)
_C = {"component": "github.pr_state_poll"}

POLL_SECONDS = 60


def pr_state(pr: dict) -> str:
    """open, draft, merged or closed, as a PR from GitHub's API or a webhook payload stands."""
    if pr.get("merged") or pr.get("merged_at"):
        return "merged"
    if pr.get("state") == "closed":
        return "closed"
    return "draft" if pr.get("draft") else "open"


def _repo_pr(resource_id: str) -> tuple[str, str, int] | None:
    """(owner, repo, number) of a link on this deployment's host; another host's (a profile's) is skipped."""
    if resource_id.startswith(("http://", "https://")) and urlsplit(resource_id).hostname != settings.host:
        return None
    for rid in _id_variants("pull_request", resource_id):
        if m := _GITHUB_SHORT_RE.match(rid):
            owner, repo, number = m.groups()
            return owner, repo, int(number)
    return None


async def poll_once(client: httpx.AsyncClient) -> None:
    for rid in await db.unsettled_resource_ids("github", "pull_request"):
        target = _repo_pr(rid)
        if target is None:
            continue
        owner, repo, number = target
        try:
            resp = await client.get(
                f"{GITHUB_API}/repos/{owner}/{repo}/pulls/{number}", headers=await _headers_for_repo(owner, repo),
            )
            resp.raise_for_status()
            await db.set_resource_state("github", "pull_request", rid, pr_state(resp.json()))
        except Exception as e:  # noqa: BLE001
            # One unreadable PR (deleted repo, lost access) must not stop the rest.
            logger.warning("could not read a linked PR's state", extra={**_C, "pr": rid, "error": str(e)})


async def poll_forever() -> None:
    async with httpx.AsyncClient(timeout=15) as client:
        while True:
            try:
                await poll_once(client)
            except Exception as e:  # noqa: BLE001
                logger.warning("PR state poll failed", extra={**_C, "error": str(e)})
            await asyncio.sleep(POLL_SECONDS)
