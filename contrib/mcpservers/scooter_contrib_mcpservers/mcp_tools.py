"""Agent MCP server tools, for the owner's private conversation only."""

from __future__ import annotations

import json

from fastmcp import FastMCP

from scooter_broker_lib.approvals import Approvals, ConditionsUnmet, TooManyPending
from scooter_broker_lib.mcp import ToolContext, ToolContextDep, ToolResult, gate
from scooter_broker_lib.owner import OwnerResolver

from .approvals import REMOVE, SET, SETTINGS, Proposed, snapshot
from .store import InvalidServer, McpServerStore, MAX_SERVERS, clean_description, validate

mcp = FastMCP(name="mcpservers")

# Set by the provider factory.
_store: McpServerStore | None = None
_owners: OwnerResolver | None = None
_proposals: Approvals[Proposed] | None = None


def configure(
    store: McpServerStore | None, owners: OwnerResolver | None, proposals: Approvals[Proposed] | None = None,
) -> None:
    global _store, _owners, _proposals
    _store, _owners, _proposals = store, owners, proposals


async def _acting(ctx: ToolContext) -> str | None:
    if _store is None or _owners is None or _proposals is None:
        return None
    return await _owners.acting_user(ctx.identity)


async def _is_private(ctx: ToolContext) -> bool:
    return await _acting(ctx) is not None


_OUTSIDE = "a user's own MCP servers are managed only in the owner's private conversation"


@gate(_is_private)
@mcp.tool
async def user_mcp_servers_list(ctx: ToolContext = ToolContextDep) -> ToolResult:
    """The user's own MCP servers (Settings → MCP servers; not workspace or deployment ones), with each one's last state in this workspace and any pending proposals."""
    user = await _acting(ctx)
    if user is None or _store is None or _proposals is None:
        return ToolResult.error(_OUTSIDE)
    last = await _store.status(ctx.identity.conversation_id)
    states = {x["name"]: x["state"] for x in last[0]["servers"]} if last else {}
    servers = [
        {
            **srv.workspace_payload(), "enabled": srv.enabled, "description": srv.description,
            "state": states.get(srv.name) if srv.enabled else "disabled",
        }
        for srv in await _store.list(user)
    ]
    pending = [
        {"action": p.payload.action, "name": p.payload.name, "request_id": p.id}
        for p in await _proposals.pending(owner=user)
    ]
    return ToolResult.ok(json.dumps({
        "servers": servers, "pending_proposals": pending,
        "last_report": last[1] if last else None, "error": last[0]["error"] if last else None,
    }, indent=1))


@gate(_is_private)
@mcp.tool
async def user_mcp_server_propose(
    name: str, source: str, package: str, args: list[str], summary: str, ctx: ToolContext = ToolContextDep,
) -> ToolResult:
    """Ask the user to add to their own MCP servers, or replace theirs with this name.

    `source` is npm (run with `npx -y`), pypi (`uv tool run`) or nixpkgs (`nix run`);
    `package` is the package spec or attribute, optionally pinned (`@scope/pkg@1.2.0`,
    `pkg==1.2`). `summary` is one or two plain sentences on what the server does and
    why you propose it; the user reads it on the card above the command that will run.
    Nothing changes until the user approves it in Approvals. Do not wait on it: carry
    on, and tell the user it is waiting there.
    These are the user's personal servers, started in every workspace of theirs; this
    does not touch this workspace's `mcpServers` or the deployment's MCP servers.
    """
    user = await _acting(ctx)
    if user is None or _store is None or _proposals is None:
        return ToolResult.error(_OUTSIDE)
    name, package = name.strip(), package.strip()
    try:
        validate(name, source, package, tuple(args))
        why = _summary(summary)
    except InvalidServer as e:
        return _refused(str(e))
    current = await _store.named(user, name)
    if current is None and len(await _store.list(user)) >= MAX_SERVERS:
        return _refused(f"the user already has {MAX_SERVERS} of their own MCP servers")
    if current is not None and snapshot(current) == {"kind": source, "spec": package, "args": list(args)}:
        return _refused(f"{name} is already installed exactly like this")
    return await _propose(ctx, user, Proposed(SET, name, why, source, package, list(args), snapshot(current)))


@gate(_is_private)
@mcp.tool
async def user_mcp_server_remove(name: str, summary: str, ctx: ToolContext = ToolContextDep) -> ToolResult:
    """Ask the user to remove one of their own MCP servers; `summary` says why, in a sentence or two.

    Nothing changes until the user approves it in Approvals.
    """
    user = await _acting(ctx)
    if user is None or _store is None or _proposals is None:
        return ToolResult.error(_OUTSIDE)
    try:
        why = _summary(summary)
    except InvalidServer as e:
        return _refused(str(e))
    current = await _store.named(user, name.strip())
    if current is None:
        return _refused(f"the user has no MCP server of their own named {name!r}")
    return await _propose(ctx, user, Proposed(REMOVE, current.name, why, installed=snapshot(current)))


def _summary(text: str) -> str:
    why = clean_description(text)
    if why is None:
        raise InvalidServer("a summary is required: what the server does and why you propose it")
    return why


async def _propose(ctx: ToolContext, user: str, p: Proposed) -> ToolResult:
    """File `p`, retiring this conversation's earlier proposal for the same server."""
    assert _proposals is not None
    conversation = ctx.identity.conversation_id
    for old in await _proposals.pending(conversation_id=conversation, owner=user):
        if old.payload.name == p.name:
            await _proposals.withdraw(old)
    try:
        req = await _proposals.request(conversation, p, owner=user)
    except (TooManyPending, ConditionsUnmet) as e:
        return _refused(str(e))
    verb = "removing" if p.action == REMOVE else "changing" if p.installed else "adding"
    return ToolResult.ok(json.dumps({
        **Approvals.pending_result(req),
        "proposal": f"{verb} the user's MCP server {p.name}; it waits in the user's Approvals and applies once they approve.",
    }))


def _refused(why: str) -> ToolResult:
    return ToolResult.error(f"refused: {why}. The user can also manage servers at {SETTINGS}.")


def mcpservers_mcp_server() -> FastMCP:
    return mcp
