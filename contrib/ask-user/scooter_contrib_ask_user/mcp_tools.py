"""ask-user's agent tool: a checklist longer than AskUserQuestion allows."""

from __future__ import annotations

import json
import re

from fastmcp import FastMCP

from scooter_broker_lib.approvals import Approvals, ConditionsUnmet, TooManyPending
from scooter_broker_lib.mcp import ToolContext, ToolContextDep, ToolResult
from scooter_broker_lib.owner import OwnerResolver

from .cards import MAX_GROUPS, MAX_ITEMS, MAX_LABEL, MAX_TEXT, Checklist

mcp = FastMCP(name="ask-user")

# Set by the provider factory.
_owners: OwnerResolver | None = None
_checklists: Approvals[Checklist] | None = None

_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}")


def configure(owners: OwnerResolver | None, checklists: Approvals[Checklist] | None) -> None:
    global _owners, _checklists
    _owners, _checklists = owners, checklists


def _text(v: object, cap: int) -> str:
    return v.strip()[:cap] if isinstance(v, str) else ""


def parse_groups(groups: list) -> list[dict] | str:
    """The groups, cleaned; or what is wrong with them."""
    if not isinstance(groups, list) or not groups:
        return "give at least one group of items"
    if len(groups) > MAX_GROUPS:
        return f"keep it to {MAX_GROUPS} groups"
    out, seen = [], set()
    for g in groups:
        if not isinstance(g, dict) or not isinstance(g.get("items"), list) or not g["items"]:
            return "each group needs a non-empty `items` list"
        items = []
        for i in g["items"]:
            if not isinstance(i, dict):
                return "each item is an object with `id` and `label`"
            id, label = _text(i.get("id"), 64), _text(i.get("label"), MAX_LABEL)
            if not _ID.fullmatch(id) or not label:
                return f"item {i.get('id')!r} needs an id (letters, digits, '_', '.', '-') and a label"
            if id in seen:
                return f'the id "{id}" is used twice'
            seen.add(id)
            items.append({"id": id, "label": label, "description": _text(i.get("description"), MAX_TEXT),
                          "checked": i.get("checked") is True})
        out.append({"label": _text(g.get("label"), MAX_LABEL), "items": items})
    if len(seen) > MAX_ITEMS:
        return f"keep it to {MAX_ITEMS} items"
    return out


@mcp.tool
async def ask_checklist(question: str, groups: list, submit_label: str = "", ctx: ToolContext = ToolContextDep) -> ToolResult:
    """Ask the user to tick any number of items from a long list, as a card under the chat.
    Use it when AskUserQuestion's four options aren't enough, e.g. every feature they
    could turn on.

    `groups` is `[{label, items: [{id, label, description?, checked?}]}]`: headed groups
    of items, `checked` pre-ticking what you suggest. `submit_label` is the button,
    "Send" by default. You get a message with the ids they ticked and any note they
    typed when they send it. One checklist at a time; only the owner answers it.
    """
    if _checklists is None:
        return ToolResult.error("checklists are not configured here")
    conversation = ctx.identity.conversation_id
    if not conversation:
        return ToolResult.error("no conversation for this caller")
    question = _text(question, MAX_TEXT)
    if not question:
        return ToolResult.error("give the question shown above the list")
    parsed = parse_groups(groups)
    if isinstance(parsed, str):
        return ToolResult.error(parsed)
    access = await _owners.access(conversation) if _owners else None
    if access is None or not access.owner:
        return ToolResult.error("this conversation has no known owner to ask")
    try:
        req = await _checklists.request(
            conversation,
            Checklist(question=question, groups=parsed, submit_label=_text(submit_label, 30) or "Send"),
            owner=access.owner,
        )
    except (ConditionsUnmet, TooManyPending) as e:
        return ToolResult.error(f"checklist refused: {e}")
    return ToolResult.ok(json.dumps({
        **Approvals.pending_result(req),
        "note": "The checklist is under the chat. A message tells you what they ticked when they send it; "
        "end your turn and don't ask the same thing in chat.",
    }))
