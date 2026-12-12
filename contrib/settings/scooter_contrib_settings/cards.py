"""The settings card: one settings tab, drawn in the thread for the owner.

The request, its routes at /settings/approvals and the card are
scooter_broker_lib.approvals; this module is the prose and the Done verb.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass

from scooter_broker_lib.approvals import ApprovalRequest, Approvals, Approver, Card, Decision

KIND = "settings.show"
MAX_PENDING = 3
# Caps on the tab's change summaries that reach the agent.
MAX_CHANGES = 20
MAX_SUMMARY = 120


@dataclass(frozen=True)
class Show:
    tab: str
    label: str
    reason: str
    # A section of the tab to scroll to.
    focus: str | None = None


def card(req: ApprovalRequest[Show]) -> Card:
    s = req.payload
    return Card(
        message=f"The agent opened your {s.label} settings here. Press Done when you're finished.\n\n"
        f"The agent's reason: {s.reason}",
        data=asdict(s),
        options=[{"optionId": "done", "name": "Done", "kind": "allow_once"}],
    )


def changes_of(result: dict | None) -> list[str]:
    """The tab's change summaries from the card's result, capped."""
    raw = (result or {}).get("changed")
    if not isinstance(raw, list):
        return []
    return [c.strip()[:MAX_SUMMARY] for c in raw if isinstance(c, str) and c.strip()][:MAX_CHANGES]


def done_text(label: str, changes: list[str]) -> str:
    """What the agent hears when the owner presses Done."""
    if not changes:
        return f"The user pressed Done on the {label} settings card. The tab reported no changes."
    lines = "\n".join(f"- {c}" for c in changes)
    return f"The user pressed Done on the {label} settings card. The tab reported:\n{lines}"


def settings_cards() -> Approvals[Show]:
    shows = Approvals(
        contrib="settings", kind=KIND, payload=Show, render=card,
        max_pending=MAX_PENDING, gated=frozenset({"done"}),
    )

    @shows.on("done")
    async def done(req: ApprovalRequest[Show], who: Approver) -> Decision:
        return Decision(done_text(req.payload.label, changes_of(req.result)))

    return shows
