"""tour's agent tools: list the anchors, highlight one, clear it."""

from __future__ import annotations

import json

from fastmcp import FastMCP

from scooter_broker_lib.approvals import Approvals, ConditionsUnmet, TooManyPending
from scooter_broker_lib.mcp import ToolContext, ToolContextDep, ToolResult
from scooter_broker_lib.owner import OwnerResolver

from .cards import MAX_LABEL, MAX_TEXT, Highlight

mcp = FastMCP(name="tour")

# Set by the provider factory.
_anchors: dict[str, dict[str, str]] = {}
_owners: OwnerResolver | None = None
_highlights: Approvals[Highlight] | None = None


def configure(anchors: dict[str, dict[str, str]], owners: OwnerResolver | None, highlights: Approvals[Highlight] | None) -> None:
    global _anchors, _owners, _highlights
    _anchors, _owners, _highlights = anchors, owners, highlights


@mcp.tool
async def ui_anchors() -> ToolResult:
    """The parts of the app you can point at, as `id: label. description` lines.
    Use them to explain the app, and pass an id to ui_highlight."""
    if not _anchors:
        return ToolResult.ok("This deployment lists no parts of the app to point at.")
    return ToolResult.ok("\n".join(
        f"{id}: {a['label']}." + (f" {a['description']}" if a.get("description") else "")
        for id, a in sorted(_anchors.items())
    ))


async def _clear(conversation: str) -> int:
    assert _highlights is not None
    open_ = await _highlights.pending(conversation_id=conversation)
    for req in open_:
        await _highlights.withdraw(req)
    return len(open_)


@mcp.tool
async def ui_highlight(anchor: str, text: str, next_label: str = "", ctx: ToolContext = ToolContextDep) -> ToolResult:
    """Point the user at one part of the app: dim the rest of the screen and show `text`
    (short markdown) beside it. It opens the page, drawer or tab the part is on first.

    `anchor` is an id from ui_anchors. `next_label` is the button's text, "Got it" by
    default. It replaces any highlight already showing. You get a message when the user
    presses the button, or if the part couldn't be shown. Only the conversation's owner
    sees it, and it can't click or type anything.
    """
    if _highlights is None:
        return ToolResult.error("highlights are not configured here")
    conversation = ctx.identity.conversation_id
    if not conversation:
        return ToolResult.error("no conversation for this caller")
    a = _anchors.get(anchor.strip())
    if a is None:
        return ToolResult.error(f'"{anchor}" is not an anchor here; ui_anchors lists them')
    text = text.strip()
    if not text:
        return ToolResult.error("give the text to show beside it")
    if len(text) > MAX_TEXT:
        return ToolResult.error(f"keep the text under {MAX_TEXT} characters; it sits in a small callout")
    access = await _owners.access(conversation) if _owners else None
    if access is None or not access.owner:
        return ToolResult.error("this conversation has no known owner to show it to")
    await _clear(conversation)
    label = next_label.strip()[:MAX_LABEL] or "Got it"
    try:
        req = await _highlights.request(
            conversation, Highlight(anchor=anchor.strip(), label=a["label"], text=text, next_label=label),
            owner=access.owner,
        )
    except (ConditionsUnmet, TooManyPending) as e:
        return ToolResult.error(f"highlight refused: {e}")
    return ToolResult.ok(json.dumps({
        "status": "showing",
        "request_id": req.id,
        "note": "The highlight is on the user's screen. A message tells you when they press the button.",
    }))


@mcp.tool
async def ui_clear(ctx: ToolContext = ToolContextDep) -> ToolResult:
    """Remove the highlight ui_highlight is showing, if any."""
    if _highlights is None:
        return ToolResult.error("highlights are not configured here")
    conversation = ctx.identity.conversation_id
    if not conversation:
        return ToolResult.error("no conversation for this caller")
    n = await _clear(conversation)
    return ToolResult.ok("Cleared the highlight." if n else "No highlight was showing.")
