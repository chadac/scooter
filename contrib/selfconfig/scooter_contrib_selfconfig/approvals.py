"""Proposed changes to the user's own settings, which only the user's Approve applies.

One kind, `selfconfig.change`: `op` says whether a personal skill is written or
removed. `before` is what was installed when the agent proposed it, so the card
can show a diff, and Approve refuses once the installed skill no longer matches it.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any

from scooter_broker_lib.approvals import ApprovalRequest, Approvals, Approver, Card, Decision

from .host import HostSkills, Skill

KIND = "selfconfig.change"
SKILLS = "Settings → Skills"

PUT, REMOVE = "put", "remove"


@dataclass(frozen=True)
class Proposed:
    op: str
    name: str
    #: The agent's own words; shown first, never installed.
    summary: str
    #: What Approve writes, None for a removal.
    after: dict[str, Any] | None = None
    #: What was installed when proposed, None when nothing was.
    before: dict[str, Any] | None = None


def card(req: ApprovalRequest[Proposed]) -> Card:
    """ui/ChangeCard.tsx draws `data`."""
    p = req.payload
    verb = "remove" if p.op == REMOVE else ("update" if p.before else "add")
    return Card(message=f"The agent proposes to {verb} your personal skill {p.name}: {p.summary}", data=asdict(p))


class Stale(Exception):
    """The installed skill changed after the proposal, so its diff no longer holds."""


def change_approvals(skills: HostSkills) -> Approvals[Proposed]:
    """The approvals whose Approve writes the change through `skills`."""
    changes = Approvals(contrib="selfconfig", kind=KIND, payload=Proposed, render=card, max_pending=10)

    @changes.on("approve")
    async def approve(req: ApprovalRequest[Proposed], who: Approver) -> Decision:
        p = req.payload
        current = await skills.get(req.owner, p.name)
        if installed(current) != p.before:
            raise Stale(f"the skill {p.name} changed after you proposed this; read it again and re-propose")
        if p.op == REMOVE:
            await skills.delete(req.owner, p.name)
            return Decision(f"The user approved removing their personal skill {p.name}; it is gone.")
        assert p.after is not None
        await skills.put(req.owner, p.name, p.after["description"], p.after["body"])
        return Decision(
            f"The user approved their personal skill {p.name}; it is offered in their conversations "
            "from the next one on."
        )

    @changes.on("deny")
    async def deny(req: ApprovalRequest[Proposed], who: Approver) -> Decision:
        return Decision(
            f"The user denied your change to their personal skill {req.payload.name}. "
            f"Don't propose it again unless they ask; they can edit skills at {SKILLS}."
        )

    return changes


def installed(skill: Skill | None) -> dict[str, Any] | None:
    """A skill as `before` records it."""
    return None if skill is None else {"description": skill.description, "body": skill.body}
