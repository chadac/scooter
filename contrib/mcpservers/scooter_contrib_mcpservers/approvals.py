"""Agent proposals for MCP servers; only the user's Approve writes."""

from __future__ import annotations

import shlex
from dataclasses import dataclass, field

from scooter_broker_lib.approvals import ApprovalRequest, Approvals, Approver, Card, Decision

from .store import McpServerStore, Server, command

KIND = "mcpservers.server"
SETTINGS = "Settings → MCP servers"
SET, REMOVE = "set", "remove"


@dataclass(frozen=True)
class Proposed:
    """`action` set creates or replaces `name`; remove deletes it. `installed` is what it replaces."""

    action: str
    name: str
    summary: str
    kind: str = ""
    spec: str = ""
    args: list[str] = field(default_factory=list)
    # Its {kind, spec, args} when proposed; None if not installed.
    installed: dict | None = None

    def command(self) -> str:
        return shlex.join(command(self.kind, self.spec, self.args))


def snapshot(srv: Server | None) -> dict | None:
    return None if srv is None else {"kind": srv.kind, "spec": srv.spec, "args": list(srv.args)}


def _changes(p: Proposed) -> list[dict]:
    """Each field the proposal changes, for an update's diff."""
    if p.installed is None or p.action != SET:
        return []
    after = {"kind": p.kind, "spec": p.spec, "args": p.args}
    return [
        {"field": k, "before": p.installed[k], "after": after[k]}
        for k in ("kind", "spec", "args")
        if p.installed[k] != after[k]
    ]


def _verb(p: Proposed) -> str:
    if p.action == REMOVE:
        return "remove"
    return "change" if p.installed is not None else "add"


def card(req: ApprovalRequest[Proposed]) -> Card:
    """ui/ProposalCard.tsx draws `data`."""
    p = req.payload
    installed = p.installed
    data = {
        "action": _verb(p),
        "name": p.name,
        "summary": p.summary,
        "command": p.command() if p.action == SET else None,
        "installed_command": (
            shlex.join(command(installed["kind"], installed["spec"], installed["args"])) if installed else None
        ),
        "changes": _changes(p),
    }
    return Card(message=f"The agent proposes to {data['action']} your MCP server {p.name}: {p.summary}", data=data)


class Stale(Exception):
    """The server changed after the proposal, so the card no longer shows what Approve would do."""


def server_approvals(store: McpServerStore) -> Approvals[Proposed]:
    """The approvals whose Approve writes the change into `store`."""
    proposals = Approvals(contrib="mcpservers", kind=KIND, payload=Proposed, render=card)

    @proposals.on("approve")
    async def approve(req: ApprovalRequest[Proposed], who: Approver) -> Decision:
        p = req.payload
        current = await store.named(req.owner, p.name)
        if snapshot(current) != p.installed:
            raise Stale(f"{p.name} changed after you proposed this, so nothing was done; propose it again if needed")
        if p.action == REMOVE:
            assert current is not None
            await store.delete(req.owner, current.id)
            return Decision(f"The user approved removing their MCP server {p.name}; workspaces stop it on their next sync.")
        fields = {"kind": p.kind, "spec": p.spec, "args": tuple(p.args), "description": p.summary}
        if current is None:
            srv = await store.create(req.owner, name=p.name, **fields)
        else:
            srv = await store.update(req.owner, current.id, **fields)
        assert srv is not None
        return Decision(
            f"The user approved their MCP server {p.name} ({p.command()}). Run `scooter-mcp-servers sync` to start it "
            f"now; its tools reach you as mcp__workspace-{p.name}__<tool> from the next message.",
            body={"server": srv.payload()},
        )

    @proposals.on("deny")
    async def deny(req: ApprovalRequest[Proposed], who: Approver) -> Decision:
        p = req.payload
        return Decision(
            f"The user denied your proposal to {_verb(p)} their MCP server {p.name}. "
            f"Don't propose it again unless they ask; they manage servers at {SETTINGS}."
        )

    return proposals
