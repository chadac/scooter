"""The highlight card: a coachmark over one UI anchor, for the owner."""

from __future__ import annotations

from dataclasses import asdict, dataclass

from scooter_broker_lib.approvals import ApprovalRequest, Approvals, Approver, Card, Decision

from .guide import AFTER_NOT_FOUND, AFTER_SHOW

KIND = "tour.highlight"
MAX_TEXT = 600
MAX_LABEL = 30


@dataclass(frozen=True)
class Highlight:
    anchor: str
    label: str
    text: str
    next_label: str = "Got it"


def card(req: ApprovalRequest[Highlight]) -> Card:
    h = req.payload
    return Card(
        message=f"The agent is pointing at the {h.label}.\n\n{h.text}",
        data=asdict(h),
        options=[
            {"optionId": "ack", "name": h.next_label, "kind": "allow_once"},
            {"optionId": "not-found", "name": "I can't see it", "kind": "reject_once"},
        ],
    )


def tour_cards() -> Approvals[Highlight]:
    # One at a time: ui_highlight withdraws the last one first.
    highlights = Approvals(
        contrib="tour", kind=KIND, payload=Highlight, render=card,
        max_pending=1, gated=frozenset({"ack", "not-found"}),
    )

    @highlights.on("ack")
    async def ack(req: ApprovalRequest[Highlight], who: Approver) -> Decision:
        return Decision(
            f"The user pressed \"{req.payload.next_label}\" on the highlight of the {req.payload.label}. {AFTER_SHOW}"
        )

    @highlights.on("not-found")
    async def not_found(req: ApprovalRequest[Highlight], who: Approver) -> Decision:
        return Decision(
            f"The {req.payload.label} could not be shown on the user's screen, so nothing was highlighted. "
            f"Describe where it is in words instead. {AFTER_NOT_FOUND}"
        )

    return highlights
