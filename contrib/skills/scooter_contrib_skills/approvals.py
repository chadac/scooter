"""Proposed personal skill sources, which only the user's Approve adds to or removes from Settings.

A source is named by its kind and spec. `before` is the skill filter of the matching
source when the agent proposed it (None when there was none), and Approve refuses
once the installed source no longer matches it.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass

from scooter_broker_lib.approvals import ApprovalRequest, Approvals, Approver, Card, Decision

from .store import SkillSourceStore, Source

KIND = "skills.source"
SETTINGS = "Settings → Skills → Skill sources"

PUT, REMOVE = "put", "remove"


@dataclass(frozen=True)
class Proposed:
    op: str
    kind: str
    spec: str
    #: The agent's own words; shown first, never installed.
    summary: str
    #: Skill filter Approve writes; empty means every skill.
    skills: list[str]
    #: The source's filter when proposed, None if absent.
    before: list[str] | None = None


def card(req: ApprovalRequest[Proposed]) -> Card:
    """ui/SourceCard.tsx draws `data`."""
    p = req.payload
    verb = "remove" if p.op == REMOVE else ("change" if p.before is not None else "add")
    return Card(message=f"The agent proposes to {verb} the personal {p.kind} skill source {p.spec}: {p.summary}", data=asdict(p))


class Stale(Exception):
    """The source changed after the proposal."""


async def matching(store: SkillSourceStore, owner: str, kind: str, spec: str) -> Source | None:
    return next((s for s in await store.list(owner) if s.kind == kind and s.spec == spec), None)


def source_approvals(store: SkillSourceStore) -> Approvals[Proposed]:
    """The approvals whose Approve writes the change into `store`."""
    changes = Approvals(contrib="skills", kind=KIND, payload=Proposed, render=card, max_pending=10)

    @changes.on("approve")
    async def approve(req: ApprovalRequest[Proposed], who: Approver) -> Decision:
        p = req.payload
        current = await matching(store, req.owner, p.kind, p.spec)
        if (None if current is None else list(current.skills)) != p.before:
            raise Stale(f"the source {p.spec} changed after you proposed this; list it again and re-propose")
        if p.op == REMOVE:
            assert current is not None
            await store.delete(req.owner, current.id)
            return Decision(f"The user approved removing the personal skill source {p.spec}; its skills go from the next message.")
        if current is None:
            await store.create(req.owner, kind=p.kind, spec=p.spec, skills=tuple(p.skills))
        else:
            await store.update(req.owner, current.id, skills=tuple(p.skills), enabled=True)
        return Decision(
            f"The user approved the personal skill source {p.spec}; its skills are installed before their next message."
        )

    @changes.on("deny")
    async def deny(req: ApprovalRequest[Proposed], who: Approver) -> Decision:
        return Decision(
            f"The user denied your change to the personal skill source {req.payload.spec}. "
            f"Don't propose it again unless they ask; they manage sources at {SETTINGS}."
        )

    return changes
