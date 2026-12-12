"""The checklist card: a long multiple-choice list, drawn under the chat for the owner."""

from __future__ import annotations

from dataclasses import asdict, dataclass

from scooter_broker_lib.approvals import ApprovalRequest, Approvals, Approver, Card, Decision

KIND = "ask-user.checklist"
MAX_GROUPS = 12
MAX_ITEMS = 60
MAX_TEXT = 300
MAX_LABEL = 80


@dataclass(frozen=True)
class Checklist:
    question: str
    # [{label, items: [{id, label, description, checked}]}]
    groups: list
    submit_label: str = "Send"


def card(req: ApprovalRequest[Checklist]) -> Card:
    c = req.payload
    return Card(
        message=c.question,
        data=asdict(c),
        options=[{"optionId": "submit", "name": c.submit_label, "kind": "allow_once"}],
    )


def labels(c: Checklist) -> dict[str, str]:
    """Each item's id -> label."""
    return {i["id"]: i["label"] for g in c.groups for i in g["items"]}


def chosen_of(c: Checklist, result: dict | None) -> list[str]:
    """The ids the user ticked, in the checklist's order; unknown ids are dropped."""
    raw = (result or {}).get("chosen")
    picked = {x for x in raw if isinstance(x, str)} if isinstance(raw, list) else set()
    return [id for id in labels(c) if id in picked]


def submit_text(c: Checklist, chosen: list[str], note: str) -> str:
    """What the agent hears when the owner sends the checklist."""
    names = labels(c)
    head = (f"The user answered the checklist \"{c.question}\" with: "
            + ", ".join(f"{names[id]} ({id})" for id in chosen) + "."
            if chosen else f"The user sent the checklist \"{c.question}\" with nothing ticked.")
    return head + (f"\nThey added: {note}" if note else "")


def checklist_cards() -> Approvals[Checklist]:
    checklists = Approvals(
        contrib="ask-user", kind=KIND, payload=Checklist, render=card,
        max_pending=1, gated=frozenset({"submit"}),
    )

    @checklists.on("submit")
    async def submit(req: ApprovalRequest[Checklist], who: Approver) -> Decision:
        note = (req.result or {}).get("note")
        note = note.strip()[:MAX_TEXT] if isinstance(note, str) else ""
        return Decision(submit_text(req.payload, chosen_of(req.payload, req.result), note))

    return checklists
