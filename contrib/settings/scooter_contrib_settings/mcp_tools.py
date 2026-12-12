"""settings' agent tools: list the tabs, and open one as a card."""

from __future__ import annotations

import json

from fastmcp import FastMCP

from scooter_broker_lib.approvals import Approvals, ConditionsUnmet, TooManyPending
from scooter_broker_lib.mcp import ToolContext, ToolContextDep, ToolResult
from scooter_broker_lib.owner import OwnerResolver

from .cards import Show

mcp = FastMCP(name="settings")

# Set by the provider factory.
_tabs: dict[str, str] = {}
_owners: OwnerResolver | None = None
_shows: Approvals[Show] | None = None


def configure(tabs: dict[str, str], owners: OwnerResolver | None, shows: Approvals[Show] | None) -> None:
    global _tabs, _owners, _shows
    _tabs, _owners, _shows = tabs, owners, shows


@mcp.tool
async def settings_list() -> ToolResult:
    """The user's settings tabs that settings_show can open, as `id: label` lines."""
    if not _tabs:
        return ToolResult.ok("No settings tab can be shown in chat on this deployment.")
    return ToolResult.ok("\n".join(f"{id}: {label}" for id, label in _tabs.items()))


@mcp.tool
async def settings_show(tab: str, reason: str, focus: str = "", ctx: ToolContext = ToolContextDep) -> ToolResult:
    """Draw one of the user's settings tabs (SSH key, commit identity, ...) as a card in
    THIS conversation, so they fill it in without leaving the chat.

    `tab` is an id from settings_list. `reason` is shown on the card. `focus` names a
    section of the tab to scroll to, if the tab has one.

    You never see what the user types. When they press Done you get a message with
    short summaries of what changed, such as "replaced the SSH key". Only in a sealed
    conversation: otherwise it fails and names the tool to call first.
    """
    if _shows is None:
        return ToolResult.error("settings cards are not configured here")
    conversation = ctx.identity.conversation_id
    if not conversation:
        return ToolResult.error("no conversation for this caller")
    label = _tabs.get(tab.strip())
    if label is None:
        return ToolResult.error(f'"{tab}" is not a settings tab here; settings_list names them')
    reason = reason.strip()
    if not reason:
        return ToolResult.error("give a reason; the user reads it on the card")
    access = await _owners.access(conversation) if _owners else None
    if access is None or not access.owner:
        return ToolResult.error("this conversation has no known owner, so there are no settings to show")
    try:
        req = await _shows.request(
            conversation, Show(tab=tab.strip(), label=label, reason=reason, focus=focus.strip() or None),
            owner=access.owner,
        )
    except (ConditionsUnmet, TooManyPending) as e:
        return ToolResult.error(f"settings card refused: {e}")
    return ToolResult.ok(json.dumps({
        **Approvals.pending_result(req),
        "note": "The card is in the conversation. A message tells you what the tab reported "
        "when the user presses Done. Don't ask for the same thing in chat.",
    }))
