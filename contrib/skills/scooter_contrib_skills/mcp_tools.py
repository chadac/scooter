"""skills' agent tools, listed only in the owner's private, untainted conversation.

The user is always the conversation's acting user. Adding or removing a source is a
proposal: it raises a card, and only the user's Approve changes Settings.
"""

from __future__ import annotations

from fastmcp import FastMCP

from scooter_broker_lib.approvals import Approvals, ConditionsUnmet, TooManyPending
from scooter_broker_lib.mcp import ToolContext, ToolContextDep, ToolResult, gate
from scooter_broker_lib.owner import OwnerResolver

from .approvals import PUT, REMOVE, SETTINGS, Proposed, matching
from .store import InvalidSource, SkillSourceStore, parse_filter, validate

mcp = FastMCP(name="skills")

_MAX_SUMMARY = 300

# Set by the provider factory.
_store: SkillSourceStore | None = None
_owners: OwnerResolver | None = None
_changes: Approvals[Proposed] | None = None


def configure(
    store: SkillSourceStore | None, owners: OwnerResolver | None, changes: Approvals[Proposed] | None = None,
) -> None:
    global _store, _owners, _changes
    _store, _owners, _changes = store, owners, changes


async def _acting(ctx: ToolContext) -> str | None:
    if _store is None or _owners is None or _changes is None:
        return None
    return await _owners.acting_user(ctx.identity)


async def _is_private(ctx: ToolContext) -> bool:
    return await _acting(ctx) is not None


_OUTSIDE = "personal skill sources can be changed only from the owner's private, untainted conversation"


@gate(_is_private)
@mcp.tool
async def user_skill_sources_list(ctx: ToolContext = ToolContextDep) -> ToolResult:
    """The user's personal skill sources (Settings → Skills → Skill sources), installed into every workspace of theirs only, plus changes awaiting approval."""
    user = await _acting(ctx)
    if user is None or _store is None or _changes is None:
        return ToolResult.error(_OUTSIDE)
    sources = await _store.list(user)
    lines = [
        f"- {s.kind} {s.spec}: {', '.join(s.skills) if s.skills else 'every skill'}{'' if s.enabled else ' (off)'}"
        for s in sources
    ]
    out = "\n".join(lines) if lines else "The user has no personal skill sources."
    pending = await _changes.pending(owner=user)
    if pending:
        out += "\n\nAwaiting the user's approval: " + ", ".join(f"{p.payload.op} {p.payload.spec}" for p in pending) + "."
    return ToolResult.ok(out)


@gate(_is_private)
@mcp.tool
async def user_skill_source_propose(
    kind: str, spec: str, skills: list[str], summary: str, ctx: ToolContext = ToolContextDep,
) -> ToolResult:
    """Ask the user to add a personal skill source to every workspace of theirs, or change which skills an existing one installs.

    Only after the user asked for it or agreed to it (see the scooter-skills skill).
    `kind` is `skills.sh` (what you would pass to `npx skills add`) or `github`
    (owner/repo[/path][@ref]). `skills` names the skills to install; empty installs all.
    `summary` is one or two plain sentences for the user on what it adds and why. It
    shows as a card the user approves; carry on, and tell them it is waiting.
    """
    user = await _acting(ctx)
    if user is None or _store is None:
        return ToolResult.error(_OUTSIDE)
    spec, summary, wanted = spec.strip(), summary.strip(), list(parse_filter(skills))
    try:
        validate(kind, spec, tuple(wanted))
    except InvalidSource as e:
        return _refused(str(e))
    if why := _bad_summary(summary):
        return _refused(why)
    current = await matching(_store, user, kind, spec)
    before = None if current is None else list(current.skills)
    if before == wanted and current is not None and current.enabled:
        return _refused(f"the source {spec} is already installed exactly like this")
    return await _propose(ctx, user, Proposed(PUT, kind, spec, summary, wanted, before))


@gate(_is_private)
@mcp.tool
async def user_skill_source_remove(kind: str, spec: str, summary: str, ctx: ToolContext = ToolContextDep) -> ToolResult:
    """Ask the user to remove one of their personal skill sources. `summary` says why, in a sentence or two.

    It shows as a card the user approves; carry on, and tell them it is waiting.
    """
    user = await _acting(ctx)
    if user is None or _store is None:
        return ToolResult.error(_OUTSIDE)
    spec, summary = spec.strip(), summary.strip()
    if why := _bad_summary(summary):
        return _refused(why)
    current = await matching(_store, user, kind, spec)
    if current is None:
        return _refused(f"the user has no {kind} source {spec}")
    return await _propose(ctx, user, Proposed(REMOVE, kind, spec, summary, [], list(current.skills)))


def _bad_summary(summary: str) -> str | None:
    if not summary:
        return "summary is required"
    if len(summary) > _MAX_SUMMARY:
        return f"summary must be at most {_MAX_SUMMARY} characters"
    return None


async def _propose(ctx: ToolContext, user: str, change: Proposed) -> ToolResult:
    assert _changes is not None
    conversation = ctx.identity.conversation_id
    # A newer proposal replaces this conversation's older one.
    for p in await _changes.pending(conversation_id=conversation, owner=user):
        if (p.payload.kind, p.payload.spec) == (change.kind, change.spec):
            await _changes.withdraw(p)
    try:
        await _changes.request(conversation, change, owner=user, summary=change.summary)
    except (TooManyPending, ConditionsUnmet) as e:
        return _refused(str(e))
    return ToolResult.ok(
        f"Proposed to {change.op} the personal skill source {change.spec}; it is waiting for the user's approval in this "
        "conversation and in their Approvals inbox, and applies only once they approve."
    )


def _refused(why: str) -> ToolResult:
    return ToolResult.error(f"refused: {why}. The user manages sources at {SETTINGS}.")


def skills_mcp_server() -> FastMCP:
    return mcp
