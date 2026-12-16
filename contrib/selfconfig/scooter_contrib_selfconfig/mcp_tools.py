"""selfconfig's agent tools, listed only in the owner's private, untainted conversation.

The user is always the conversation's acting user, never an argument. Every write is a
proposal: it raises a card, and only the user's Approve changes their settings.
"""

from __future__ import annotations

import re

from fastmcp import FastMCP

from scooter_broker_lib.approvals import Approvals, ConditionsUnmet, TooManyPending
from scooter_broker_lib.mcp import ToolContext, ToolContextDep, ToolResult, gate
from scooter_broker_lib.owner import OwnerResolver

from .approvals import PUT, REMOVE, SKILLS, Proposed, installed
from .host import HostSkills

mcp = FastMCP(name="selfconfig")

# Mirrors agent-host limits; it re-checks on Approve.
_NAME = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
_MAX_BODY = 32 * 1024
_MAX_SUMMARY = 300

# Set by the provider factory.
_skills: HostSkills | None = None
_owners: OwnerResolver | None = None
_changes: Approvals[Proposed] | None = None


def configure(
    skills: HostSkills | None, owners: OwnerResolver | None, changes: Approvals[Proposed] | None = None,
) -> None:
    global _skills, _owners, _changes
    _skills, _owners, _changes = skills, owners, changes


async def _acting(ctx: ToolContext) -> str | None:
    if _skills is None or _owners is None or _changes is None:
        return None
    return await _owners.acting_user(ctx.identity)


async def _is_private(ctx: ToolContext) -> bool:
    return await _acting(ctx) is not None


_OUTSIDE = "personal skills can be changed only from the owner's private, untainted conversation"


@gate(_is_private)
@mcp.tool
async def user_skills_list(ctx: ToolContext = ToolContextDep) -> ToolResult:
    """The user's personal skills (Settings → Skills): name, on/off and description, plus changes awaiting approval.

    These follow the user into every conversation. Read one before proposing a change to it.
    """
    user = await _acting(ctx)
    if user is None or _skills is None or _changes is None:
        return ToolResult.error(_OUTSIDE)
    skills, builtin = await _skills.list(user)
    lines = [f"- {s.name}{'' if s.enabled else ' (off)'}: {s.description}" for s in skills]
    out = "\n".join(lines) if lines else "The user has no personal skills."
    if builtin:
        out += f"\n\nDeployment skills, which win over a personal skill of the same name: {', '.join(builtin)}."
    pending = await _changes.pending(owner=user)
    if pending:
        out += "\n\nAwaiting the user's approval: " + ", ".join(f"{p.payload.op} {p.payload.name}" for p in pending) + "."
    return ToolResult.ok(out)


@gate(_is_private)
@mcp.tool
async def user_skill_get(name: str, ctx: ToolContext = ToolContextDep) -> ToolResult:
    """One personal skill's description and full body."""
    user = await _acting(ctx)
    if user is None or _skills is None:
        return ToolResult.error(_OUTSIDE)
    skill = await _skills.get(user, name)
    if skill is None:
        return ToolResult.error(f"the user has no personal skill named {name}")
    return ToolResult.ok(f"name: {skill.name}\ndescription: {skill.description}\nenabled: {skill.enabled}\n\n{skill.body}")


@gate(_is_private)
@mcp.tool
async def user_skill_propose(
    name: str, description: str, body: str, summary: str, ctx: ToolContext = ToolContextDep,
) -> ToolResult:
    """Ask the user to add a personal skill, or replace the one with this name, in every conversation of theirs.

    Only after the user asked for it or agreed to it (see the scooter-self-config skill).
    `description` says when the skill applies; `body` is its markdown, no frontmatter.
    `summary` is one or two plain sentences for the user on what it does and why you
    propose it. It shows as a card the user approves; carry on, and tell them it is waiting.
    """
    user = await _acting(ctx)
    if user is None or _skills is None:
        return ToolResult.error(_OUTSIDE)
    description, summary = description.strip(), summary.strip()
    if why := _invalid(name, description, body, summary):
        return _refused(why)
    before = installed(await _skills.get(user, name))
    after = {"description": description, "body": body}
    if before == after:
        return _refused(f"the skill {name} is already installed exactly like this")
    return await _propose(ctx, user, Proposed(PUT, name, summary, after=after, before=before))


@gate(_is_private)
@mcp.tool
async def user_skill_remove(name: str, summary: str, ctx: ToolContext = ToolContextDep) -> ToolResult:
    """Ask the user to delete one of their personal skills. `summary` says why, in a sentence or two.

    It shows as a card the user approves; carry on, and tell them it is waiting.
    """
    user = await _acting(ctx)
    if user is None or _skills is None:
        return ToolResult.error(_OUTSIDE)
    summary = summary.strip()
    if not summary:
        return _refused("summary is required")
    before = installed(await _skills.get(user, name))
    if before is None:
        return _refused(f"the user has no personal skill named {name}")
    return await _propose(ctx, user, Proposed(REMOVE, name, summary, before=before))


def _invalid(name: str, description: str, body: str, summary: str) -> str | None:
    if not _NAME.match(name):
        return "name must be lowercase letters, digits and dashes, at most 64 characters"
    if not description:
        return "description is required: it is what the agent matches on"
    if not body.strip():
        return "body is required"
    if len(body.encode()) > _MAX_BODY:
        return f"body must be at most {_MAX_BODY} bytes"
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
        if p.payload.name == change.name:
            await _changes.withdraw(p)
    try:
        await _changes.request(conversation, change, owner=user, summary=change.summary)
    except (TooManyPending, ConditionsUnmet) as e:
        return _refused(str(e))
    return ToolResult.ok(
        f"Proposed to {change.op} the personal skill {change.name}; it is waiting for the user's approval "
        "in this conversation and in their Approvals inbox, and applies only once they approve."
    )


def _refused(why: str) -> ToolResult:
    return ToolResult.error(f"refused: {why}. The user edits personal skills at {SKILLS}.")


def selfconfig_mcp_server() -> FastMCP:
    return mcp
