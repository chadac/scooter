"""tour's agent tools: list the anchors, highlight one, clear it, and run the onboarding tour."""

from __future__ import annotations

import json

from fastmcp import FastMCP

from scooter_broker_lib.approvals import Approvals, ConditionsUnmet, TooManyPending
from scooter_broker_lib.mcp import ToolContext, ToolContextDep, ToolResult
from scooter_broker_lib.owner import OwnerResolver
from scooter_broker_lib.state import publish_state

from .cards import MAX_LABEL, MAX_TEXT, Highlight
from .guide import HOW, REHEARSAL
from .steps import Step, finished, statuses
from .store import STATUSES, TourStore

mcp = FastMCP(name="tour")

# Set by the provider factory.
_anchors: dict[str, dict[str, str]] = {}
_owners: OwnerResolver | None = None
_highlights: Approvals[Highlight] | None = None
_store: TourStore | None = None
_steps: list[Step] = []
_intro = ""
_teams: list[dict] = []
_agent_host_url = ""


def configure(anchors: dict[str, dict[str, str]], owners: OwnerResolver | None, highlights: Approvals[Highlight] | None) -> None:
    global _anchors, _owners, _highlights
    _anchors, _owners, _highlights = anchors, owners, highlights


def configure_onboarding(
    store: TourStore | None, steps: list[Step], intro: str, agent_host_url: str = "", teams: list[dict] | None = None,
) -> None:
    global _store, _steps, _intro, _agent_host_url, _teams
    _store, _steps, _intro, _agent_host_url, _teams = store, steps, intro, agent_host_url, teams or []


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


_PRIVATE_ONLY = (
    "The tour runs only in the user's own private conversation, with no one else's messages in it. "
    "If this one is shared, call make_conversation_private; if it's private but has others' messages "
    "(a bot's, say), call request_untaint so the owner can vouch for them. Otherwise point them at "
    "/getting-started."
)


@mcp.tool
async def tour_steps(ctx: ToolContext = ToolContextDep) -> ToolResult:
    """The onboarding tour for this conversation's owner: the deployment's intro, its teams
    (if it lists any), then each step in order with its status (todo, done or skipped), why it matters, and the settings
    tab or UI anchor that shows it. Only in the owner's own private conversation."""
    if _store is None:
        return ToolResult.error("the onboarding tour is not configured here")
    grant = await _owners.grant(ctx.identity) if _owners else None
    if grant is None:
        return ToolResult.error(_PRIVATE_ONLY)
    if not _steps:
        return ToolResult.ok("This deployment's tour has no steps.")
    return ToolResult.ok(json.dumps(await _overview(grant)))


async def _overview(grant) -> dict:
    assert _store is not None
    user = await _store.user(grant.user)
    rehearsal = bool(user and user.rehearsal)
    # A rehearsal plays a brand-new user, whatever this one has set up.
    status = {s.id: "todo" for s in _steps} if rehearsal else await statuses(_steps, _store, grant)
    return {
        "how": HOW,
        **({"rehearsal": REHEARSAL} if rehearsal else {}),
        "intro": _intro,
        "admin": bool(user and user.admin) and not rehearsal,
        **({"teams": _teams} if _teams else {}),
        "finished": finished(_steps, status),
        "steps": [
            {"id": s.id, "status": status[s.id], "title": s.title, "why": s.why, "optional": s.optional,
             **({"settings_tab": s.settings_tab} if s.settings_tab else {}),
             **({"anchor": s.anchor} if s.anchor else {})}
            for s in _steps
        ],
    }


@mcp.tool
async def tour_mark(step: str, status: str, ctx: ToolContext = ToolContextDep) -> ToolResult:
    """Record a tour step for this conversation's owner: "done" once they've set it up or
    seen it, "skipped" when they'd rather not, "todo" to undo either. The checklist in their
    sidebar updates. Only in the owner's own private conversation."""
    if _store is None:
        return ToolResult.error("the onboarding tour is not configured here")
    grant = await _owners.grant(ctx.identity) if _owners else None
    if grant is None:
        return ToolResult.error(_PRIVATE_ONLY)
    step = step.strip()
    if step not in {s.id for s in _steps}:
        return ToolResult.error(f'"{step}" is not a tour step; tour_steps lists them')
    status = status.strip().lower()
    if status not in (*STATUSES, "todo"):
        return ToolResult.error('status must be "done", "skipped" or "todo"')
    user = await _store.user(grant.user)
    if user and user.rehearsal:
        return ToolResult.ok(f"Rehearsal: {step} stays as it was. Carry on as if it were marked {status}.")
    await _store.mark(grant.user, step, None if status == "todo" else status)
    await publish_state(_agent_host_url, ctx.identity.conversation_id or "", "tour")
    now = await statuses(_steps, _store, grant)
    left = [s.id for s in _steps if now[s.id] == "todo"]
    return ToolResult.ok(f"Marked {step} {status}. " + (f"Still to do: {', '.join(left)}." if left else "Every step is done or skipped."))


@mcp.tool
async def tour_start(rehearse: bool = False, ctx: ToolContext = ToolContextDep) -> ToolResult:
    """Run the onboarding tour here: make this private conversation the owner's
    "Getting started" one, so their checklist opens it, and get the intro and steps as
    tour_steps does. Use it when the user asks for the tour in a conversation of their own.

    `rehearse` makes it a dry run, to try the tour out: it runs as for a brand-new user
    who isn't an admin, with every step to do, and saves nothing."""
    if _store is None:
        return ToolResult.error("the onboarding tour is not configured here")
    grant = await _owners.grant(ctx.identity) if _owners else None
    conversation = ctx.identity.conversation_id
    if grant is None or not conversation:
        return ToolResult.error(_PRIVATE_ONLY)
    await _store.set_conversation(grant.user, conversation, rehearsal=rehearse)
    await _store.dismiss(grant.user, False)
    await publish_state(_agent_host_url, conversation, "tour")
    return ToolResult.ok(json.dumps({"note": "This is now their Getting started conversation.", **await _overview(grant)}))


@mcp.tool
async def tour_reset(ctx: ToolContext = ToolContextDep) -> ToolResult:
    """Start the owner's tour over: forget every step they marked done or skipped, and
    show their checklist again. Steps a check finds already set up still count as done.
    Only when they ask, e.g. to rehearse or replay the tour."""
    if _store is None:
        return ToolResult.error("the onboarding tour is not configured here")
    grant = await _owners.grant(ctx.identity) if _owners else None
    if grant is None:
        return ToolResult.error(_PRIVATE_ONLY)
    await _store.reset(grant.user)
    await publish_state(_agent_host_url, ctx.identity.conversation_id or "", "tour")
    done = [step for step, s in (await statuses(_steps, _store, grant)).items() if s == "done"]
    return ToolResult.ok(
        "Cleared the tour's progress." + (f" Still done, because they're set up: {', '.join(done)}." if done else "")
    )
