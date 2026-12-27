"""handoff's agent tools: spawn a conversation, search and read earlier ones.

The source conversation always comes from the verified conversation token, never an
argument, and the router derives the new conversation's owner and visibility from it.
"""

from __future__ import annotations

import json
import logging

import httpx
from fastmcp import FastMCP

from scooter_broker_lib.approvals import Approvals, TooManyPending
from scooter_broker_lib.mcp import ToolContext, ToolContextDep, ToolResult
from scooter_broker_lib.owner import OwnerResolver

from .agent_host import AgentHost
from .approvals import Spawn
from .index import refresh_owned
from .spawn import SpawnFailed, Spawner
from .store import HandoffStore

logger = logging.getLogger(__name__)

mcp = FastMCP(name="handoff")

_MAX_BRIEF = 48 * 1024
_MAX_READ_CHARS = 2000

# Set by the provider factory.
_store: HandoffStore | None = None
_agent_host: AgentHost | None = None
_spawner: Spawner | None = None
_owners: OwnerResolver | None = None
_spawns: Approvals[Spawn] | None = None
_require_approval = True


def configure(
    store: HandoffStore | None, agent_host: AgentHost | None, base_url: str, *,
    owners: OwnerResolver | None = None, spawns: Approvals[Spawn] | None = None,
    require_approval: bool = True,
) -> None:
    global _store, _agent_host, _spawner, _owners, _spawns, _require_approval
    _store, _agent_host, _owners = store, agent_host, owners
    _spawner = Spawner(agent_host, base_url, owners) if agent_host else None
    _spawns = spawns
    _require_approval = require_approval


def conversation_url(conversation_id: str) -> str:
    return _spawner.url(conversation_id) if _spawner else conversation_id


@mcp.tool
async def handoff_spawn(
    brief: str, title: str = "", model: str = "", folder: str = "",
    ctx: ToolContext = ToolContextDep,
) -> ToolResult:
    """Hand a task to a NEW top-level conversation, with its own workspace and its own
    place in the user's sidebar, and start it with `brief` as its first message.

    Only when the user asks for one, or agrees to your offer: otherwise use
    spawn_subagent. Prefer this when the work outlives this turn, needs its own
    workspace, or the user should drive it separately. It is not a subagent: nothing
    reports back here. The new conversation has the same owner and visibility as this
    one, and none of this conversation's history or files, so `brief` must stand
    alone: the goal, what is done, what is left, repos, branches and decisions.
    Push work in progress to a branch first and name it.

    Leave `model` empty so the new conversation starts on the default model, not
    yours. Set it only when the user asks for a model or the task needs one.

    `folder` files the new conversation in one of the user's folders, by id: for
    a kanban card, a stage id from kanban_list_cards. Empty leaves it unfiled.

    Usually the conversation's owner must approve it first: the call returns at once,
    and a message tells you the new conversation, or that it was denied.
    """
    if _store is None or _spawner is None:
        return ToolResult.error("handoff is not configured here")
    source_id = ctx.identity.conversation_id
    if not source_id:
        return ToolResult.error("no conversation for this caller")
    brief, title, model, folder = brief.strip(), title.strip(), model.strip(), folder.strip()
    if not brief:
        return ToolResult.error("brief is required")
    if len(brief) > _MAX_BRIEF:
        return ToolResult.error(f"brief exceeds {_MAX_BRIEF} bytes; push detail to a branch and name it")
    refused = await _check_folder(source_id, folder) if folder else None
    if refused:
        return ToolResult.error(refused)

    if not _require_approval:
        try:
            made = await _spawner.spawn(source_id, brief=brief, title=title, model=model, folder=folder or None)
            return ToolResult.ok(json.dumps(made))
        except SpawnFailed as e:
            return ToolResult.error(str(e))

    access = await _owners.access(source_id) if _owners else None
    if _spawns is None:
        return ToolResult.error("handoff approvals are not configured here")
    if access is None or not access.owner:
        return ToolResult.error("handoff needs the owner's approval, and this conversation has no known owner")
    try:
        req = await _spawns.request(
            source_id, Spawn(brief=brief, title=title, model=model, folder=folder or None), owner=access.owner,
        )
    except TooManyPending as e:
        return ToolResult.error(f"handoff refused: {e}")
    return ToolResult.ok(json.dumps(Approvals.pending_result(req)))


async def _check_folder(source_id: str, folder: str) -> str | None:
    """Why the new conversation can't be filed in `folder`, or None if it can."""
    access = await _owners.access(source_id) if _owners else None
    if access is None or not access.owner or _agent_host is None:
        return "filing needs this conversation's owner, and it has no known owner"
    try:
        owned = await _agent_host.has_folder(access.owner, folder)
    except httpx.HTTPError as e:
        logger.warning("folder lookup failed", extra={"conversation_id": source_id, "error": str(e)})
        return "could not read the user's folders; try again shortly"
    if not owned:
        return f"`{folder}` is not one of the user's folders"
    return None


# The capability for reading the owner's other private conversations.
READ_PRIVATE = "read-private"


async def _owned_refusal(ctx: ToolContext) -> str | None:
    """Why this conversation may not read its owner's private ones, None when it may."""
    source_id = ctx.identity.conversation_id
    perms = ctx.provider.permissions
    if perms is not None:
        d = await perms.check_capability(READ_PRIVATE, ctx.identity, "reading your other private conversations")
        if not d.allowed:
            return d.reason
    # A floor no rule loosens, since any prompter could read them.
    access = await _owners.access(source_id) if _owners and source_id else None
    if access is None or access.acting_user is None:
        return "only a private conversation that nobody but its owner wrote in reads the owner's private ones"
    return None


@mcp.tool
async def handoff_search(query: str, limit: int = 10, ctx: ToolContext = ToolContextDep) -> ToolResult:
    """Search past conversations by what was said in them: every shared one and, from
    a private conversation only this user wrote, their own private ones. Full-text with English
    stemming; quotes, OR and -word work. Returns one hit per conversation with a
    snippet; read one with handoff_read. Subagents are never indexed, and shared conversations trail live
    activity by a few minutes.
    """
    if _store is None or _agent_host is None:
        return ToolResult.error("handoff is not configured here")
    if not query.strip():
        return ToolResult.error("query is required")
    limit = max(1, min(limit, 25))
    source_id = ctx.identity.conversation_id
    owned = [] if await _owned_refusal(ctx) else await _agent_host.owned(source_id)
    owner = next((row.get("owner") for row in owned if row.get("id") == source_id), None)
    if owner:
        try:
            await refresh_owned(_store, _agent_host, source_id, owned, owner)
        except httpx.HTTPError as e:
            logger.warning("owned refresh failed", extra={"conversation_id": source_id, "error": str(e)})
    hits = await _store.search(query, limit * 2, owner=owner, exclude={source_id})
    # The live lists catch a conversation re-scoped since it was indexed.
    readable = {row["id"] for row in await _agent_host.shared()} | {row["id"] for row in owned}
    out = [
        {
            "conversation_id": h.conversation_id, "title": h.title, "owner": h.owner,
            "last_activity_ms": h.last_activity_at, "url": conversation_url(h.conversation_id),
            "snippet": h.snippet, "score": h.score,
        }
        for h in hits if h.conversation_id in readable
    ][:limit]
    return ToolResult.ok(json.dumps(out, indent=1) if out else "No conversation matches.")


@mcp.tool
async def handoff_read(
    conversation_id: str, before: int = 0, limit: int = 600, ctx: ToolContext = ToolContextDep
) -> ToolResult:
    """Read a shared conversation or, from a private conversation only this user
    wrote, one of their own private ones: its user and assistant messages, newest page first.

    Each message is clipped to 2000 characters. To page back, pass the returned
    `next_before` as `before`; it is null at the start of the conversation. `limit`
    counts history events per page (a message is several), capped at 3000.
    """
    if _agent_host is None:
        return ToolResult.error("handoff is not configured here")
    before, limit = before if before > 0 else 2**53 - 1, max(1, min(limit, 3000))
    source_id = ctx.identity.conversation_id
    page = None
    refusal = await _owned_refusal(ctx)
    reads_owned = refusal is None
    if reads_owned:
        page = await _agent_host.owned_messages(source_id, conversation_id, before=before, limit=limit)
    if page is None:
        page = await _agent_host.messages(conversation_id, before=before, limit=limit)
    if page is None:
        if refusal:
            return ToolResult.error(f"no such shared conversation, and private ones are closed here: {refusal}")
        return ToolResult.error("no such conversation, or it is someone else's private one")
    messages = [
        {"role": m["role"], "text": _clip(m["content"])}
        for m in page.get("messages", [])
        if m.get("role") in ("user", "assistant") and isinstance(m.get("content"), str) and m["content"].strip()
    ]
    conv = await _agent_host.conversation(conversation_id)
    if conv is None and reads_owned:
        conv = next((row for row in await _agent_host.owned(source_id) if row.get("id") == conversation_id), None)
    conv = conv or {}
    return ToolResult.ok(json.dumps({
        "title": conv.get("title"), "owner": conv.get("owner"), "url": conversation_url(conversation_id),
        "messages": messages, "next_before": None if page.get("done") else page.get("fromSeq"),
    }, indent=1))


def _clip(text: str) -> str:
    text = text.strip()
    return text if len(text) <= _MAX_READ_CHARS else text[:_MAX_READ_CHARS] + " …"
