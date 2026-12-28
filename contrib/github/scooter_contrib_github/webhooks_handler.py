"""GitHub webhook handler.

A mention in an issue or PR comment creates or forwards a conversation, the trigger
label creates one, and any comment on a resource with an active conversation is
auto-forwarded.
"""

import asyncio
import httpx
import hashlib
import hmac
import logging
import os
import re
from collections import OrderedDict

from fastapi import APIRouter, Header, HTTPException, Request

from scooter_webhooks_lib import store as db
from scooter_webhooks_lib.resources import link_variants as _lib_link_variants
from scooter_webhooks_lib.store import PENDING_CONVERSATION_ID, is_pending
from scooter_webhooks_lib.vars import ConversationVars

from scooter_lib.attachments import MAX_IMAGE_BYTES, AttachmentRef, inline_images, refs_block

from . import attachments, merge_readiness
from .config import settings
from .forge import graphql_url
from scooter_webhooks_lib.agent_host_client import (
    SendOutcome, conversation_url, create_conversation, deliver_message, push_link, send_message,
)
from scooter_webhooks_lib import policy
from scooter_webhooks_lib.identity import resolve_owner
from scooter_webhooks_lib.reply_workflow import reply_workflow
from scooter_webhooks_lib.events import Event, publish_event
from scooter_webhooks_lib.sender import Sender
from scooter_webhooks_lib.tasks import spawn
from .pr_state_poll import poll_forever, pr_state
from .responses import get_app_login, post_github_comment
from .senders import actor_on, sender_from

logger = logging.getLogger(__name__)
_C = {"component": "handlers.github"}
router = APIRouter()


def _verify_signature(body: bytes, signature: str) -> bool:
    # Fail closed: an unset secret must not admit forged events.
    if not settings.github_webhook_secret:
        logger.warning("GITHUB_WEBHOOK_SECRET is not set; rejecting the unverifiable delivery", extra=_C)
        return False
    if not signature.startswith("sha256="):
        return False
    expected = hmac.new(
        settings.github_webhook_secret.encode(),
        body,
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(f"sha256={expected}", signature)


async def _is_self_authored(actor: dict, body: str) -> bool:
    """Whether this comment or review is machine chatter to drop, including the agent's own comments posted through the same GitHub App."""
    actor = actor or {}
    login = actor.get("login", "")
    if policy.is_ignored_user(login):
        return True
    if policy.is_own_ack(body):
        return True
    # Posting as its user, the agent shares the user's login; its signature tells them apart.
    sig = os.environ.get("SCOOTER_COMMENT_SIGNATURE", "").strip()
    if sig and (body or "").rstrip().endswith(sig):
        return True

    own_login = await get_app_login()
    if own_login and login.lower() == own_login.lower():
        return True

    # Without App credentials, drop bot chatter that is not addressed to the agent.
    return (
        policy.ignore_bot_authors()
        and actor.get("type") == "Bot"
        and not policy.mentions_agent(body)
    )


def _resource_id(owner: str, repo: str, number: int) -> str:
    return f"{owner}/{repo}#{number}"


def _link_variants(res_type: str, res_id: str) -> list[tuple[str, str]]:
    """(resource_type, resource_id) pairs to try, widest-compatible first; this package's `resources` module registers github's shapes."""
    return _lib_link_variants("github", res_type, res_id)


async def _resolve_conversation(res_type: str, res_id: str) -> str | None:
    """First conversation matching any known link shape."""
    for rtype, rid in _link_variants(res_type, res_id):
        found = (
            await db.lookup_conversation("github", rtype, rid)
            or await db.get_conversation_for_resource("github", rtype, rid)
        )
        if found:
            return found
    return None


def _reply_steps(comment_id: int | None) -> str:
    return reply_workflow("github_comment", "scooter-github", react=bool(comment_id))


def _response_instructions(
    owner: str, repo: str, number: int, is_pr: bool, comment_id: int | None = None,
) -> str:
    kind = "PR" if is_pr else "issue"
    return (
        f"\n\n---\n"
        f"{_reply_steps(comment_id)}\n\n"
        f"To respond on GitHub {kind} #{number}, use "
        f'`github_comment(body, target="{owner}/{repo}#{number}")`. '
        f"Name the target: this conversation may be linked to more than one PR/issue."
        + _comment_ref(comment_id)
    )


def _comment_ref(comment_id: int | None) -> str:
    """The id of this comment, so a reply or reaction can target it."""
    return f"\n\n(comment_id: {comment_id})" if comment_id else ""


def _format_forwarded_message(
    comment_body: str, owner: str, repo: str, number: int,
    is_pr: bool, has_mention: bool, comment_id: int | None = None,
) -> str:
    kind = "pull request" if is_pr else "issue"

    if has_mention:
        preamble = f"You were mentioned in a comment on GitHub {kind} #{number} in {owner}/{repo}."
    else:
        preamble = (
            f"A new comment was posted on GitHub {kind} #{number} in {owner}/{repo}. "
            f"Respond only if it is addressed to you or asks for something."
        )

    reply_instruction = (
        f"{_reply_steps(comment_id)}\n\n"
        f'To respond, use `github_comment(body, target="{owner}/{repo}#{number}")`. '
        "Name the target: this conversation may be linked to more than one PR/issue. "
        "It reports the real result and where the comment landed."
    )
    reply_instruction += _comment_ref(comment_id)

    return f"{preamble}\n\n---\n\n{comment_body}\n\n---\n\n{reply_instruction}"


def _event_owner(payload: dict) -> str:
    """The lowercased account an event belongs to."""
    repo_owner = ((payload.get("repository") or {}).get("owner") or {}).get("login")
    account = ((payload.get("installation") or {}).get("account") or {}).get("login")
    return (repo_owner or account or "").lower()


@router.post("/webhooks/github")
async def handle_github_webhook(
    request: Request,
    x_github_event: str = Header(""),
    x_hub_signature_256: str = Header(""),
):
    """Receive GitHub webhook events."""
    if not settings.github_enabled:
        return {"status": "disabled"}

    body = await request.body()
    if not _verify_signature(body, x_hub_signature_256):
        raise HTTPException(status_code=401, detail="Invalid webhook signature")

    payload = await request.json()
    event_type = x_github_event

    owner = _event_owner(payload)
    if settings.app_owners and owner not in settings.app_owners:
        # A public App's other installations share our webhook.
        logger.info("ignoring event from another account", extra={**_C, "source": "github", "owner": owner})
        return {"status": "ignored"}

    logger.info("received event", extra={**_C, "source": "github", "event_type": event_type})
    spawn(_dispatch(event_type, payload), extra={"source": "github", "event_type": event_type})
    return {"status": "ok"}


async def _dispatch(event_type: str, payload: dict) -> None:
    if event_type == "issue_comment":
        await _handle_comment(payload)
    elif event_type == "pull_request_review_comment":
        await _handle_review_comment(payload)
    elif event_type == "pull_request_review":
        await _handle_review(payload)
    elif event_type == "workflow_run":
        await _handle_workflow_run(payload)
    elif event_type == "check_suite":
        await _handle_check_suite(payload)
    elif event_type == "issues":
        await _handle_issue_event(payload)
    elif event_type == "pull_request":
        await _handle_pr_event(payload)
    elif event_type == "push":
        await _handle_push(payload)
    else:
        logger.debug("ignoring event type", extra={**_C, "source": "github", "event_type": event_type})


async def _handle_comment(payload: dict):
    """Handle issue_comment event (works for both issues and PRs)."""
    action = payload.get("action", "")
    if action != "created":
        return

    comment = payload.get("comment", {})
    comment_body = comment.get("body", "")
    author = comment.get("user", {})
    user = author.get("login", "unknown")
    issue = payload.get("issue", {})
    issue_number = issue.get("number")
    issue_title = issue.get("title", "")
    is_pr = "pull_request" in issue

    repo_data = payload.get("repository", {})
    owner = repo_data.get("owner", {}).get("login", "")
    repo = repo_data.get("name", "")

    if await _is_self_authored(author, comment_body):
        return
    sender = sender_from(author, comment.get("author_association"))

    has_mention = policy.mentions_agent(comment_body)
    res_type = "pull_request" if is_pr else "issue"
    res_id = _resource_id(owner, repo, issue_number)

    existing = await _resolve_conversation(res_type, res_id)

    if not has_mention and not existing:
        return

    message_text = policy.strip_mention(comment_body)
    comment_id = comment.get("id")
    refs = _refs(comment_body, owner, repo, f"comment/{comment_id}")
    comment_text = f"@{user} commented:\n\n{message_text}{refs_block(attachments.TOOL, refs)}"

    if is_pending(existing):
        forward_msg = _format_forwarded_message(
            comment_text, owner, repo, issue_number, is_pr, has_mention, comment_id,
        )
        await db.store_pending_message("github", res_type, res_id, forward_msg, sender)
        return

    if existing:
        forward_msg = _format_forwarded_message(
            comment_text, owner, repo, issue_number, is_pr, has_mention, comment_id,
        )
        outcome = await deliver_message(existing, forward_msg, source="github", sender=sender)
        if outcome is not SendOutcome.NOT_FOUND:
            # The conversation still exists, so a failed run keeps its mapping (issue #802).
            if outcome is not SendOutcome.DELIVERED:
                logger.warning(
                    "forward to existing conversation failed, keeping it",
                    extra={
                        **_C,
                        "conversation_id": existing,
                        "outcome": outcome.value,
                        "source": "github",
                        "resource_type": res_type,
                        "resource_id": res_id,
                    },
                )
            return
        logger.warning(
            "existing conversation no longer exists, creating a new one",
            extra={
                **_C,
                "conversation_id": existing,
                "source": "github",
                "resource_type": res_type,
                "resource_id": res_id,
            },
        )

    await db.store_conversation("github", res_type, res_id, PENDING_CONVERSATION_ID)

    kind = "PR" if is_pr else "Issue"
    conv_title = f"{kind} #{issue_number}: {issue_title}"
    full_repo = f"{owner}/{repo}"

    reply_hint = _response_instructions(owner, repo, issue_number, is_pr, comment_id)
    context = f"Context: {kind} #{issue_number} '{issue_title}' in {full_repo}"
    full_message = f"{context}\n\n{comment_text}{reply_hint}"

    spawn(
        _background_create_conversation(
            res_type=res_type, res_id=res_id,
            message=full_message, repo=full_repo, conv_title=conv_title,
            owner=owner, repo_name=repo, issue_number=issue_number,
            invoking_user=user, sender=sender, refs=refs,
        )
    )


def _scopes(owner: str, repo: str, branch: str | None = None) -> list[str]:
    """The repo and branch scopes of an event."""
    return [f"github:repo:{owner}/{repo}"] + ([f"github:branch:{owner}/{repo}@{branch}"] if branch else [])


async def _publish_pr(
    owner: str, repo: str, number: int, topic: str, title: str, body: str,
    *, base: str | None = None, data: dict | None = None, dedupe_key: str | None = None,
    authored_by: list[Sender | None] | None = None,
) -> None:
    """A PR event for its linked conversation and repo subscribers."""
    res_id = _resource_id(owner, repo, number)
    existing = await _resolve_conversation("pull_request", res_id)
    await publish_event(Event(
        source="github", topic=topic, resource=f"github:pull_request:{res_id}",
        title=title, body=body, scopes=_scopes(owner, repo, base),
        linked=[existing] if existing and not is_pending(existing) else [],
        data={"repo": f"{owner}/{repo}", "number": number, **({"base": base} if base else {}), **(data or {})},
        authored_by=authored_by or [],
        dedupe_key=dedupe_key,
    ))


def _run_actor(run: dict) -> Sender | None:
    """Who caused a workflow run; its name and branch are theirs."""
    return sender_from(run.get("triggering_actor") or run.get("actor"))


async def _forward_or_ignore(res_id: str, message: str, sender: Sender | None) -> None:
    """Forward at interrupt priority to the conversation linked to this PR, or do nothing; a PR the agent does not own is not ours to act on."""
    existing = await _resolve_conversation("pull_request", res_id)
    if not existing or is_pending(existing):
        logger.info(
            "no linked conversation; not forwarding",
            extra={**_C, "source": "github", "resource_id": res_id, "pending": bool(existing)},
        )
        return
    await send_message(existing, message, priority=True, source="github", sender=sender)


def _line_ref(comment: dict) -> str:
    """`path:line`, or just the path when GitHub gives no line."""
    path = comment.get("path", "")
    line = comment.get("line") or comment.get("original_line")
    return f"{path}:{line}" if line else path


async def _handle_review_comment(payload: dict):
    """pull_request_review_comment: a comment on a specific line of the diff."""
    if payload.get("action") != "created":
        return

    comment = payload.get("comment", {})
    body = comment.get("body", "")
    author = comment.get("user", {})
    user = author.get("login", "unknown")
    if await _is_self_authored(author, body):
        return

    pr = payload.get("pull_request", {})
    number = pr.get("number")
    repo_data = payload.get("repository", {})
    owner = repo_data.get("owner", {}).get("login", "")
    repo = repo_data.get("name", "")

    where = _line_ref(comment)
    hunk = comment.get("diff_hunk", "")
    comment_id = comment.get("id")
    threaded = comment.get("in_reply_to_id") is not None
    refs = _refs(body, owner, repo, f"review_comment/{comment_id}")

    message = (
        f"@{user} commented on a specific LINE of PR #{number} in {owner}/{repo}"
        f"{' (replying in an existing thread)' if threaded else ''}:\n\n"
        f"**{where}**\n\n"
        + (f"```diff\n{hunk}\n```\n\n" if hunk else "")
        + f"{body}{refs_block(attachments.TOOL, refs)}\n\n---\n\n"
        f"{_reply_steps(comment_id)}\n\n"
        f"This is a LINE comment, so reply IN THE THREAD: "
        f"`github_comment(body, in_reply_to={comment_id})`. That puts your answer next to "
        f"the code being discussed. Use `github_comment(body, target=\"{owner}/{repo}#{number}\")` only for something "
        f"about the PR as a whole.\n\n"
        f"If the comment asks for a change, make it and push — a reply alone does not "
        f"address it."
        + _comment_ref(comment_id)
    )
    sender = sender_from(author, comment.get("author_association"))
    await _forward_or_ignore(_resource_id(owner, repo, number), message, sender)


async def _handle_review(payload: dict):
    """pull_request_review: the review envelope (approved / changes_requested)."""
    if payload.get("action") != "submitted":
        return

    review = payload.get("review", {})
    author = review.get("user", {})
    user = author.get("login", "unknown")
    body = (review.get("body") or "").strip()
    state = (review.get("state") or "").lower()
    if await _is_self_authored(author, body):
        return

    pr = payload.get("pull_request", {})
    number = pr.get("number")
    repo_data = payload.get("repository", {})
    owner = repo_data.get("owner", {}).get("login", "")
    repo = repo_data.get("name", "")

    # The individual line comments arrive as their own events.
    if state == "approved":
        head = f"@{user} APPROVED PR #{number} in {owner}/{repo}."
        tail = "No action needed unless the body asks for something." + await _merge_note(owner, repo, number)
    elif state == "changes_requested":
        head = f"@{user} requested CHANGES on PR #{number} in {owner}/{repo}."
        tail = (
            "Comment your plan once, then address the line comments (they arrive separately) "
            "and PUSH — a reply alone does not clear a changes-requested review."
        )
    else:
        head = f"@{user} reviewed PR #{number} in {owner}/{repo}."
        tail = (
            f'Respond with `github_comment(body, target="{owner}/{repo}#{number}")` '
            "if it asks for something."
        )

    refs = _refs(body, owner, repo, f"review/{number}/{review.get('id')}")
    body = (body + refs_block(attachments.TOOL, refs)).strip()
    message = f"{head}\n\n" + (f"{body}\n\n" if body else "") + f"---\n\n{tail}"
    sender = sender_from(author, review.get("author_association"))
    await _forward_or_ignore(_resource_id(owner, repo, number), message, sender)


async def _previous_run_failed(owner: str, repo: str, workflow_id, branch: str, before_id: int) -> bool:
    """Whether the previous run of this workflow on this branch failed, answering False on any error."""
    try:
        from .responses import _headers_for_repo, GITHUB_API

        async with httpx.AsyncClient(timeout=15) as client:
            resp = await client.get(
                f"{GITHUB_API}/repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs",
                headers=await _headers_for_repo(owner, repo),
                params={"branch": branch, "per_page": 5, "status": "completed"},
            )
            resp.raise_for_status()
            runs = resp.json().get("workflow_runs", [])
    except Exception as e:  # noqa: BLE001
        logger.warning(
            "previous-run lookup failed; treating as not-previously-red",
            extra={**_C, "source": "github", "error": str(e)},
        )
        return False
    for r in runs:
        if r.get("id") == before_id:
            continue
        return r.get("conclusion") == "failure"
    return False


async def _fork_pr_number(owner: str, repo: str, run: dict) -> int | None:
    """The open PR a fork's run belongs to, or None; GitHub omits it for forks."""
    head_owner = (run.get("head_repository") or {}).get("owner", {}).get("login", "")
    branch = run.get("head_branch", "")
    if not head_owner or not branch or head_owner == owner:
        return None
    try:
        from .responses import _headers_for_repo, GITHUB_API

        async with httpx.AsyncClient(timeout=15) as client:
            resp = await client.get(
                f"{GITHUB_API}/repos/{owner}/{repo}/pulls",
                headers=await _headers_for_repo(owner, repo),
                params={"head": f"{head_owner}:{branch}", "state": "open"},
            )
            resp.raise_for_status()
            pulls = resp.json()
    except Exception as e:  # noqa: BLE001
        logger.warning(
            "fork PR lookup failed; dropping the CI event",
            extra={**_C, "source": "github", "error": str(e), "branch": f"{head_owner}:{branch}"},
        )
        return None
    for pr in pulls:
        if pr.get("head", {}).get("sha") == run.get("head_sha"):
            return pr.get("number")
    return None


def _notify_all() -> bool:
    return settings.github_pr_notifications == "all"


# The ref GitHub builds a merge group on, naming the PR it was queued for.
_MERGE_QUEUE_REF = re.compile(r"^gh-readonly-queue/(.+)/pr-(\d+)-[0-9a-f]{40}$")


def _merge_queue_pr(branch: str) -> tuple[str, int] | None:
    """The base and PR a merge-queue ref was built for, or None for any other branch."""
    match = _MERGE_QUEUE_REF.match(branch or "")
    return (match.group(1), int(match.group(2))) if match else None


async def _failing_jobs_block(owner: str, repo: str, run: dict) -> str:
    failed = await _failed_jobs(owner, repo, run.get("id"))
    listed = ("\n".join(f"- {j}" for j in failed)) if failed else "- (job names unavailable)"
    return f"Failing jobs:\n{listed}\n\n{run.get('html_url', '')}"


async def _handle_workflow_run(payload: dict):
    """workflow_run: every finished run, plus a PR's failures and recoveries."""
    if payload.get("action") != "completed":
        return

    run = payload.get("workflow_run", {})
    conclusion = run.get("conclusion")
    repo_data = payload.get("repository", {})
    owner = repo_data.get("owner", {}).get("login", "")
    repo = repo_data.get("name", "")
    name = run.get("name", "workflow")
    branch = run.get("head_branch", "")
    await _publish_run(owner, repo, run)
    if conclusion not in ("failure", "success"):
        return

    queued = _merge_queue_pr(branch)
    if queued:
        # A passing merge group merges the PR, which the closed event reports.
        if conclusion == "failure":
            await _forward_merge_group_failure(owner, repo, *queued, run)
        return

    prs = run.get("pull_requests") or []
    number = prs[0].get("number") if prs else await _fork_pr_number(owner, repo, run)
    if not number:
        return
    base = (prs[0].get("base") or {}).get("ref") if prs else None

    if conclusion == "success" and _notify_all():
        await _summarize_checks(owner, repo, number, run.get("head_sha", ""))
        return

    rerun = (run.get("run_attempt") or 1) > 1
    run_key = f"github:run:{owner}/{repo}/{run.get('id')}/{run.get('run_attempt') or 1}"
    actor = [_run_actor(run)]
    if conclusion == "success":
        # A re-run keeps its run id, so the previous-run lookup can't judge it.
        if not rerun and not await _previous_run_failed(owner, repo, run.get("workflow_id"), branch, run.get("id")):
            return
        why = "The re-run passed" if rerun else "The previous run failed"
        await _publish_pr(
            owner, repo, number, "github.ci.passed",
            f"CI is GREEN: {name} passes on `{branch}` (PR #{number})",
            f"{run.get('html_url', '')}\n\n---\n\n{why}, so this unblocks the PR. "
            f"No action needed unless you were waiting to do something after CI."
            + await _merge_note(owner, repo, number),
            base=base, data={"workflow": name}, dedupe_key=f"{run_key}/passed", authored_by=actor,
        )
    else:
        await _publish_pr(
            owner, repo, number, "github.ci.failed",
            f"CI FAILED: {name} on `{branch}` (PR #{number})",
            f"{await _failing_jobs_block(owner, repo, run)}\n\n---\n\n"
            f"Investigate before pushing again — read the failing job's log rather than "
            f"guessing. If it is a known flake, say so explicitly rather than silently "
            f"re-running.",
            base=base, data={"workflow": name}, dedupe_key=f"{run_key}/failed", authored_by=actor,
        )
    if _notify_all():
        await _summarize_checks(owner, repo, number, run.get("head_sha", ""))


async def _publish_run(owner: str, repo: str, run: dict) -> None:
    """Any finished run, for repo and branch subscribers."""
    branch = run.get("head_branch", "")
    name = run.get("name", "workflow")
    conclusion = run.get("conclusion") or "unknown"
    await publish_event(Event(
        source="github", topic="github.ci.completed",
        resource=f"github:run:{owner}/{repo}/{run.get('id')}",
        title=f"{name} {conclusion} on `{branch}` in {owner}/{repo}",
        body=f"Commit `{(run.get('head_sha') or '')[:12]}`, triggered by {run.get('event', 'unknown')}.\n\n{run.get('html_url', '')}",
        scopes=_scopes(owner, repo, branch),
        data={
            "repo": f"{owner}/{repo}", "workflow": name, "conclusion": conclusion, "branch": branch,
            "event": run.get("event", ""), "sha": run.get("head_sha", ""), "url": run.get("html_url", ""),
        },
        authored_by=[_run_actor(run)],
        dedupe_key=f"github:run:{owner}/{repo}/{run.get('id')}/{run.get('run_attempt') or 1}/completed",
    ))


async def _forward_merge_group_failure(owner: str, repo: str, base: str, number: int, run: dict) -> None:
    """A merge-group run failed: tell the queued PR's conversation now, not at the dequeue."""
    # Repo subscribers already get github.ci.completed.
    if not await _linked(owner, repo, number):
        return
    await _publish_pr(
        owner, repo, number, "github.ci.failed",
        f"MERGE QUEUE CI FAILED: {run.get('name', 'workflow')} on the merge group for PR #{number} in {owner}/{repo}",
        f"{await _failing_jobs_block(owner, repo, run)}\n\n---\n\n"
        f"The merge group is this PR on top of `{base}` and any PRs "
        f"queued ahead of it, so the failure can come from that combination, not only this "
        f"branch. GitHub drops the PR from the queue; read the failing log, fix or rebase, "
        f"and queue it again.",
        base=base, data={"workflow": run.get("name", "workflow"), "merge_group": True},
        dedupe_key=f"github:run:{owner}/{repo}/{run.get('id')}/{run.get('run_attempt') or 1}/merge-group-failed",
        authored_by=[_run_actor(run)],
    )


async def _handle_check_suite(payload: dict):
    """check_suite completed: summarize the PR's checks once all have finished, under "all"."""
    if payload.get("action") != "completed" or not _notify_all():
        return
    suite = payload.get("check_suite", {})
    repo_data = payload.get("repository", {})
    owner = repo_data.get("owner", {}).get("login", "")
    repo = repo_data.get("name", "")
    # Merge groups and fork PRs list none; workflow_run covers those.
    for pr in suite.get("pull_requests") or []:
        await _summarize_checks(owner, repo, pr.get("number"), suite.get("head_sha", ""))


# Summaries already sent, keyed by head commit and its failures.
_SUMMARIZED: OrderedDict[tuple, None] = OrderedDict()
_SUMMARIZED_MAX = 2048


def _first_summary(key: tuple) -> bool:
    """Record a summary key, answering whether it is new."""
    if key in _SUMMARIZED:
        return False
    _SUMMARIZED[key] = None
    if len(_SUMMARIZED) > _SUMMARIZED_MAX:
        _SUMMARIZED.popitem(last=False)
    return True


async def _linked(owner: str, repo: str, number: int) -> bool:
    existing = await _resolve_conversation("pull_request", _resource_id(owner, repo, number))
    return bool(existing) and not is_pending(existing)


async def _summarize_checks(owner: str, repo: str, number: int, sha: str) -> None:
    """Once every check on the PR's head has finished, tell the agent how they all went."""
    if not number or not sha or not await _linked(owner, repo, number):
        return
    pr = await _pull_request(owner, repo, number)
    if not pr or pr.get("state") != "OPEN" or pr.get("headRefOid") != sha:
        return
    checks = merge_readiness.Checks(pr)
    seen = len(checks.passed) + len(checks.skipped) + len(checks.failed) + len(checks.pending)
    # Skipped when a later page of checks went unread.
    if not checks.total or checks.pending or seen < checks.total:
        return
    # A re-run that changes the outcome earns a new summary.
    if not _first_summary((owner, repo, sha, tuple(sorted(checks.failed)))):
        return
    found = merge_readiness.blockers(pr, split_threads=False)
    if checks.failed:
        listed = "\n".join(f"- {c}" for c in checks.failed)
        title = f"CI FINISHED on PR #{number} (`{sha[:7]}`): {len(checks.failed)} of {checks.total} check(s) failed"
        body = f"{listed}\n\n---\n\n{merge_readiness.note(found)}"
    else:
        title = f"CI FINISHED on PR #{number} (`{sha[:7]}`): all {checks.total} check(s) passed"
        body = merge_readiness.note(found)
    failed = ",".join(sorted(checks.failed))
    await _publish_pr(
        owner, repo, number, "github.ci.finished", title, body,
        base=pr.get("baseRefName"), data={"sha": sha, "failed": len(checks.failed)},
        dedupe_key=f"github:checks:{owner}/{repo}#{number}@{sha}:{hashlib.sha256(failed.encode()).hexdigest()[:16]}",
    )


async def _failed_jobs(owner: str, repo: str, run_id) -> list[str]:
    """Names of the jobs that failed in a run."""
    try:
        from .responses import _headers_for_repo, GITHUB_API

        async with httpx.AsyncClient(timeout=15) as client:
            resp = await client.get(
                f"{GITHUB_API}/repos/{owner}/{repo}/actions/runs/{run_id}/jobs",
                headers=await _headers_for_repo(owner, repo),
                params={"filter": "latest", "per_page": 100},
            )
            resp.raise_for_status()
            jobs = resp.json().get("jobs", [])
    except Exception as e:  # noqa: BLE001
        logger.warning(
            "failed-jobs lookup failed; forwarding without job names",
            extra={**_C, "source": "github", "error": str(e)},
        )
        return []
    return [j.get("name", "?") for j in jobs if j.get("conclusion") == "failure"]


async def _merge_blockers(owner: str, repo: str, number: int) -> list[merge_readiness.Blocker] | None:
    """What holds an open PR's merge, or None when it is closed or unreadable."""
    pr = await _pull_request(owner, repo, number)
    if not pr or pr.get("state") != "OPEN":
        return None
    # Webhooks read as the App, not the agent's identity.
    return merge_readiness.blockers(pr, split_threads=False)


async def _pull_request(owner: str, repo: str, number: int) -> dict | None:
    """The PR's merge-readiness fields, or None when unreadable."""
    try:
        from .responses import _headers_for_repo

        async with httpx.AsyncClient(timeout=15) as client:
            resp = await client.post(
                graphql_url(settings.github_host),
                headers=await _headers_for_repo(owner, repo),
                json={
                    "query": merge_readiness.QUERY,
                    "variables": {"owner": owner, "repo": repo, "number": number},
                },
            )
            resp.raise_for_status()
            return ((resp.json().get("data") or {}).get("repository") or {}).get("pullRequest")
    except Exception as e:  # noqa: BLE001
        logger.warning(
            "merge-readiness lookup failed; forwarding without it",
            extra={**_C, "source": "github", "error": str(e)},
        )
        return None


async def _merge_note(owner: str, repo: str, number: int) -> str:
    """The required blockers as a message tail; "" when they can't be read."""
    found = await _merge_blockers(owner, repo, number)
    return "" if found is None else "\n\n" + merge_readiness.note(found)


async def _handle_issue_event(payload: dict):
    """Handle issues event (labeled)."""
    action = payload.get("action", "")
    if action != "labeled":
        return

    label = payload.get("label", {}).get("name", "")
    if not policy.is_trigger_label(label):
        return

    issue = payload.get("issue", {})
    issue_number = issue.get("number")
    issue_title = issue.get("title", "")
    issue_body = issue.get("body", "") or ""
    repo_data = payload.get("repository", {})
    owner = repo_data.get("owner", {}).get("login", "")
    repo = repo_data.get("name", "")
    full_repo = f"{owner}/{repo}"
    res_id = _resource_id(owner, repo, issue_number)

    await db.store_conversation("github", "issue", res_id, PENDING_CONVERSATION_ID)

    reply_hint = _response_instructions(owner, repo, issue_number, is_pr=False)
    refs = _refs(issue_body, owner, repo, f"issue/{issue_number}")
    message = (
        f"Issue #{issue_number} '{issue_title}' in {full_repo}\n\n"
        f"{issue_body}{refs_block(attachments.TOOL, refs)}{reply_hint}"
    )

    spawn(
        _background_create_conversation(
            res_type="issue", res_id=res_id,
            message=message, repo=full_repo,
            conv_title=f"Issue #{issue_number}: {issue_title}",
            owner=owner, repo_name=repo, issue_number=issue_number,
            invoking_user=payload.get("sender", {}).get("login"),
            sender=actor_on(payload, issue), refs=refs,
        )
    )


async def _handle_pr_closed(payload: dict):
    """pull_request closed: tell the linked conversation it was merged or closed."""
    pr = payload.get("pull_request", {})
    number = pr.get("number")
    repo_data = payload.get("repository", {})
    owner = repo_data.get("owner", {}).get("login", "")
    repo = repo_data.get("name", "")
    sender = payload.get("sender", {}).get("login", "unknown")

    base = pr.get("base", {}).get("ref", "")
    author = (pr.get("user") or {}).get("login", "")
    if pr.get("merged"):
        by = (pr.get("merged_by") or {}).get("login") or sender
        sha = pr.get("merge_commit_sha") or ""
        await _publish_pr(
            owner, repo, number, "github.pr.merged",
            f"PR #{number} in {owner}/{repo} was MERGED by @{by}"
            + (f" into `{base}`" if base else "")
            + (f" ({sha[:12]})" if sha else ""),
            f"The branch is done: do not push more commits to it. "
            f"Follow-up work needs a new branch off the updated `{base or 'base'}`.",
            base=base or None, data={"author": author, "merged_by": by, "sha": sha},
            dedupe_key=f"github:merged:{owner}/{repo}#{number}", authored_by=[actor_on(payload, pr)],
        )
    else:
        await _publish_pr(
            owner, repo, number, "github.pr.closed",
            f"PR #{number} in {owner}/{repo} was CLOSED WITHOUT MERGING by @{sender}",
            "Stop work on this PR unless asked otherwise. Check the thread for why it was closed.",
            base=base or None, data={"author": author, "closed_by": sender}, authored_by=[actor_on(payload, pr)],
        )


_DEQUEUE_HINTS = {
    "failed_checks": "CI failed on the merge group: find the failing check, fix it and push.",
    "merge_conflict": "It conflicts with the queue ahead of it: rebase on the base branch and push.",
    "manual": "Someone removed it by hand: check the thread for why before doing anything.",
}


async def _handle_pr_dequeued(payload: dict):
    """pull_request dequeued: tell the linked conversation its PR left the merge queue unmerged."""
    reason = (payload.get("reason") or "unknown").lower()
    if reason in ("merged", "merge"):
        return
    pr = payload.get("pull_request", {})
    number = pr.get("number")
    repo_data = payload.get("repository", {})
    owner = repo_data.get("owner", {}).get("login", "")
    repo = repo_data.get("name", "")
    sender = payload.get("sender", {}).get("login", "unknown")
    hint = _DEQUEUE_HINTS.get(reason, "Find out why from the PR and its merge-group checks.")
    await _publish_pr(
        owner, repo, number, "github.pr.dequeued",
        f"PR #{number} in {owner}/{repo} was REMOVED FROM THE MERGE QUEUE (reason: {reason}, by @{sender})",
        f"{hint} It must be queued again to merge." + await _merge_note(owner, repo, number),
        base=pr.get("base", {}).get("ref") or None, data={"reason": reason}, authored_by=[actor_on(payload, pr)],
    )


_QUEUED = {
    "auto_merge_enabled": "AUTO-MERGE was enabled",
    "enqueued": "was ADDED TO THE MERGE QUEUE",
}


async def _handle_pr_queued(payload: dict):
    """auto_merge_enabled / enqueued: speak up when the agent can act on what holds the merge, or always under "all"."""
    pr = payload.get("pull_request", {})
    number = pr.get("number")
    repo_data = payload.get("repository", {})
    owner = repo_data.get("owner", {}).get("login", "")
    repo = repo_data.get("name", "")
    found = await _merge_blockers(owner, repo, number)
    held = bool(found) and any(b.required and b.owner != merge_readiness.WAIT for b in found)
    if not held and not _notify_all():
        return
    sender = payload.get("sender", {}).get("login", "unknown")
    what = f"PR #{number} in {owner}/{repo}: {_QUEUED[payload['action']]} by @{sender}"
    if held:
        title, body = f"{what}, but it can't merge yet", merge_readiness.note(found)
    else:
        title, body = what, "No action needed." + ("" if found is None else f" {merge_readiness.note(found)}")
    await _publish_pr(
        owner, repo, number, "github.pr.queued", title, body,
        base=pr.get("base", {}).get("ref") or None, data={"held": held}, authored_by=[actor_on(payload, pr)],
    )


# Seconds to wait before each mergeability read, while GitHub recomputes it.
_MERGEABLE_DELAYS = (2, 4, 8, 16)


async def _pull(owner: str, repo: str, number: int) -> dict | None:
    """The PR's REST representation once its mergeability is known, or None."""
    from .responses import _headers_for_repo, GITHUB_API

    async with httpx.AsyncClient(timeout=15) as client:
        for delay in _MERGEABLE_DELAYS:
            await asyncio.sleep(delay)
            resp = await client.get(
                f"{GITHUB_API}/repos/{owner}/{repo}/pulls/{number}",
                headers=await _headers_for_repo(owner, repo),
            )
            resp.raise_for_status()
            pr = resp.json()
            if pr.get("mergeable") is not None:
                return pr
    return None


async def _notify_if_conflicting(owner: str, repo: str, number: int) -> None:
    """Tell a linked PR's conversation it conflicts with its base, once per head commit."""
    res_id = _resource_id(owner, repo, number)
    conversation = await _resolve_conversation("pull_request", res_id)
    if not conversation or is_pending(conversation):
        return
    try:
        pr = await _pull(owner, repo, number)
    except Exception as e:  # noqa: BLE001
        logger.warning(
            "mergeability lookup failed",
            extra={**_C, "source": "github", "resource_id": res_id, "error": str(e)},
        )
        return
    if pr is None or pr.get("mergeable") is not False or pr.get("state") != "open":
        return
    head = pr.get("head", {}).get("sha", "")
    if not await ConversationVars(conversation, "github").claim(f"conflict_head:{res_id}", head):
        return
    base = pr.get("base", {}).get("ref", "base")
    await _publish_pr(
        owner, repo, number, "github.pr.conflict",
        f"PR #{number} in {owner}/{repo} now has MERGE CONFLICTS with `{base}`",
        f"Rebase the branch on the latest `{base}`, resolve the conflicts, and push "
        f"(`git push --force-with-lease`).",
        base=base, data={"head": head}, dedupe_key=f"github:conflict:{res_id}@{head}",
    )


async def _check_pulls_into(owner: str, repo: str, base: str) -> None:
    """Check every open PR into `base` for a new conflict."""
    try:
        from .responses import _headers_for_repo, GITHUB_API

        async with httpx.AsyncClient(timeout=15) as client:
            resp = await client.get(
                f"{GITHUB_API}/repos/{owner}/{repo}/pulls",
                headers=await _headers_for_repo(owner, repo),
                params={"base": base, "state": "open", "per_page": 100},
            )
            resp.raise_for_status()
            pulls = resp.json()
    except Exception as e:  # noqa: BLE001
        logger.warning(
            "open-PR lookup failed; skipping the conflict check",
            extra={**_C, "source": "github", "base": base, "error": str(e)},
        )
        return
    await asyncio.gather(*(_notify_if_conflicting(owner, repo, p["number"]) for p in pulls))


async def _handle_push(payload: dict):
    """push: a moved branch can make the PRs into it conflict, which GitHub never announces."""
    ref = payload.get("ref", "")
    if payload.get("deleted") or not ref.startswith("refs/heads/"):
        return
    repo_data = payload.get("repository", {})
    owner = repo_data.get("owner", {}).get("login", "")
    repo = repo_data.get("name", "")
    branch = ref.removeprefix("refs/heads/")
    await _publish_push(owner, repo, branch, payload)
    # Mergeability takes seconds to settle, longer than GitHub waits for a reply.
    spawn(_check_pulls_into(owner, repo, branch))


# Commits listed in one push notification; the rest are counted.
_PUSH_COMMITS_SHOWN = 10


def _commit_authors(payload: dict, commits: list[dict]) -> list[Sender | None]:
    """Commit authors: the pusher where it matches, else unidentified."""
    pusher = sender_from(payload.get("sender"))
    login = (payload.get("sender") or {}).get("login")
    authors: list[Sender | None] = []
    for c in commits:
        own = pusher is not None and (c.get("author") or {}).get("username") == login
        author = pusher if own else None
        if author not in authors:
            authors.append(author)
    return authors


async def _publish_push(owner: str, repo: str, branch: str, payload: dict) -> None:
    """A push, with its commit messages quoted and attributed."""
    commits = payload.get("commits") or []
    pusher = (payload.get("pusher") or {}).get("name") or (payload.get("sender") or {}).get("login", "")
    after = payload.get("after", "")
    lines = []
    for c in commits[:_PUSH_COMMITS_SHOWN]:
        who = (c.get("author") or {}).get("username") or (c.get("author") or {}).get("name", "unknown")
        msg = (c.get("message") or "").strip().replace("```", "'''")
        lines.append(f"- `{c.get('id', '')[:12]}` by @{who}:\n  ```\n  {msg.replace(chr(10), chr(10) + '  ')}\n  ```")
    more = len(commits) - _PUSH_COMMITS_SHOWN
    if more > 0:
        lines.append(f"- …and {more} more")
    await publish_event(Event(
        source="github", topic="github.push",
        resource=f"github:commit:{owner}/{repo}@{after}",
        title=f"@{pusher} pushed {len(commits)} commit(s) to `{branch}` in {owner}/{repo}",
        body="\n".join(lines) + f"\n\n{payload.get('compare', '')}".rstrip(),
        scopes=_scopes(owner, repo, branch),
        data={
            "repo": f"{owner}/{repo}", "ref": branch, "pusher": pusher,
            "before": payload.get("before", ""), "after": after, "forced": bool(payload.get("forced")),
        },
        authored_by=_commit_authors(payload, commits[:_PUSH_COMMITS_SHOWN]),
        dedupe_key=f"github:push:{owner}/{repo}@{branch}:{after}",
    ))


async def _record_pr_state(payload: dict) -> None:
    """Keep the link's state current so the UI's icon matches; every PR event carries it, so an old link catches up on its next event."""
    pr = payload.get("pull_request") or {}
    repo_data = payload.get("repository", {})
    owner = repo_data.get("owner", {}).get("login", "")
    repo = repo_data.get("name", "")
    if not (owner and repo and pr.get("number")):
        return
    try:
        await db.set_resource_state("github", "pull_request", _resource_id(owner, repo, pr["number"]), pr_state(pr))
    except Exception as e:
        # The icon is cosmetic; the event's real work below must still run.
        logger.warning("could not record the PR's state", extra={**_C, "source": "github", "error": str(e)})


async def _handle_pr_event(payload: dict):
    """Handle pull_request event (labeled, closed, dequeued, auto-merge/enqueue, synchronize)."""
    action = payload.get("action", "")
    await _record_pr_state(payload)
    if action == "synchronize":
        pr = payload.get("pull_request", {})
        repo_data = payload.get("repository", {})
        spawn(_notify_if_conflicting(
            repo_data.get("owner", {}).get("login", ""), repo_data.get("name", ""), pr.get("number"),
        ))
        return
    if action == "closed":
        await _handle_pr_closed(payload)
        return
    if action == "dequeued":
        await _handle_pr_dequeued(payload)
        return
    if action in _QUEUED:
        await _handle_pr_queued(payload)
        return
    if action != "labeled":
        return

    label = payload.get("label", {}).get("name", "")
    if not policy.is_trigger_label(label):
        return

    pr = payload.get("pull_request", {})
    pr_number = pr.get("number")
    pr_title = pr.get("title", "")
    pr_body = pr.get("body", "") or ""
    source_branch = pr.get("head", {}).get("ref", "")
    repo_data = payload.get("repository", {})
    owner = repo_data.get("owner", {}).get("login", "")
    repo = repo_data.get("name", "")
    full_repo = f"{owner}/{repo}"
    res_id = _resource_id(owner, repo, pr_number)

    await db.store_conversation("github", "pull_request", res_id, PENDING_CONVERSATION_ID)

    reply_hint = _response_instructions(owner, repo, pr_number, is_pr=True)
    refs = _refs(pr_body, owner, repo, f"issue/{pr_number}")
    message = (
        f"PR #{pr_number} '{pr_title}' (branch: {source_branch}) in {full_repo}\n\n"
        f"{pr_body}{refs_block(attachments.TOOL, refs)}{reply_hint}"
    )

    spawn(
        _background_create_conversation(
            res_type="pull_request", res_id=res_id,
            message=message, repo=full_repo,
            conv_title=f"PR #{pr_number}: {pr_title}",
            owner=owner, repo_name=repo, issue_number=pr_number,
            invoking_user=payload.get("sender", {}).get("login"),
            sender=actor_on(payload, pr), refs=refs,
        )
    )


def _refs(body: str, owner: str, repo: str, item: str) -> list[AttachmentRef]:
    return attachments.parse_refs(body, owner, repo, item, settings.github_host)


async def _first_message_images(owner: str, repo: str, refs: list[AttachmentRef]) -> list[dict]:
    """The images that start a conversation, fetched now so the agent sees them on its first turn.

    A failure costs only the images, never the conversation.
    """
    try:
        if not any(r.image for r in refs):
            return []
        from .responses import GITHUB_API, _headers_for_repo

        auth = await _headers_for_repo(owner, repo)
        async with httpx.AsyncClient(timeout=30) as client:

            async def api_get(path: str, headers: dict[str, str]) -> httpx.Response:
                return await client.get(f"{GITHUB_API}/{path}", headers={**auth, **headers})

            async def fetch(ref: AttachmentRef):
                _, fetched = await attachments.fetch(
                    ref.ref, api_get, client, github_host=settings.github_host, max_bytes=MAX_IMAGE_BYTES,
                )
                return fetched

            return await inline_images(refs, fetch)
    except Exception:
        logger.warning("first-message images failed; starting without them", extra={**_C, "source": "github"}, exc_info=True)
        return []


async def _background_create_conversation(
    res_type: str, res_id: str, message: str, repo: str,
    conv_title: str, owner: str, repo_name: str,
    issue_number: int, invoking_user: str | None = None,
    sender: Sender | None = None, refs: list[AttachmentRef] | None = None,
) -> None:
    # Runs pre-run, since create_conversation blocks until the whole agent turn finishes.
    async def _register(conv_id: str) -> None:
        await db.store_conversation("github", res_type, res_id, conv_id)
        gh_kind = "pull" if res_type == "pull_request" else "issues"
        await push_link(
            conv_id, source="github", resource_type=res_type,
            url=f"https://{settings.github_host}/{owner}/{repo_name}/{gh_kind}/{issue_number}",
            title=f"{owner}/{repo_name} #{issue_number}",
            ref={"owner": owner, "repo": repo_name, "number": issue_number},
        )
        await post_github_comment(
            owner=owner, repo=repo_name, issue_number=issue_number,
            body=f"Scooter is on it — follow along: [View conversation]({conversation_url(conv_id)})",
        )

    # Best-effort owner lookup; None leaves the conversation unowned.
    conv_owner = await resolve_owner("github", invoking_user) if invoking_user else None

    try:
        result = await create_conversation(
            message, repository=repo, git_provider="github", title=conv_title, on_created=_register,
            owner=conv_owner, source="github", sender=sender,
            images=await _first_message_images(owner, repo_name, refs or []) or None,
        )
        if not result:
            await _clear_pending(res_type, res_id)
            # Correct the optimistic comment already posted in _register.
            await post_github_comment(
                owner=owner, repo=repo_name, issue_number=issue_number,
                body="…actually, Scooter couldn't start on this one — failed to create the conversation.",
            )
            return

        if result.get("interrupted"):
            # The agent-host resumes the interrupted run on boot, so neither post a failure nor flush pending.
            return

        if result.get("errored"):
            # The conversation exists and did work, so this is an error partway through, not a failed start.
            await _clear_pending(res_type, res_id)
            conv_id = result.get("conversation_id", "")
            await post_github_comment(
                owner=owner, repo=repo_name, issue_number=issue_number,
                body=f"Scooter hit an error partway through — see the [conversation]({conversation_url(conv_id)}) for details.",
            )
            return

        conv_id = result.get("conversation_id", "")

        messages = await db.get_and_clear_pending_messages("github", res_type, res_id)
        for msg, msg_sender in messages:
            ok = await send_message(conv_id, msg, source="github", sender=msg_sender)
            if not ok:
                logger.warning(
                    "flush of pending message failed",
                    extra={**_C, "conversation_id": conv_id, "source": "github", "resource_id": res_id},
                )
    except Exception:
        await _clear_pending(res_type, res_id)
        logger.exception(
            "background conversation creation failed",
            extra={**_C, "source": "github", "resource_type": res_type, "resource_id": res_id},
        )


async def _clear_pending(res_type: str, res_id: str) -> None:
    existing = await db.lookup_conversation("github", res_type, res_id)
    if is_pending(existing):
        await db.clear_conversation("github", res_type, res_id)
    await db.get_and_clear_pending_messages("github", res_type, res_id)


# Discovered and mounted by the webhooks service via the entry-point registry; the handler self-gates in-route.
from scooter_webhooks_lib.registry import WebhookHandler, register_webhook

# Imported for their registration side effects.
from . import identity  # noqa: F401
from . import resources  # noqa: F401


@register_webhook
def github() -> WebhookHandler:
    return WebhookHandler(
        name="github", router=router, background=poll_forever if settings.github_poll_pr_state else None,
    )
