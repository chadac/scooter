"""The agent's tools for `ask`: request a capability ahead of time, and list what is approved."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

from .approvals import Approvals
from .mcp import ToolContext, ToolContextDep, ToolResult
from .permission_grants import iso
from .transports.mcp_tools import McpTools

if TYPE_CHECKING:
    from .permission_asks import PermissionAsks


def tools(asks: "PermissionAsks") -> McpTools:
    from fastmcp import FastMCP

    from .permission_asks import AskError

    mcp = FastMCP(name="permissions")

    @mcp.tool
    async def permissions_request(provider: str, capability: str, scope: dict[str, str | list[str]], minutes: int,
                                  reason: str, summary: str = "", ctx: ToolContext = ToolContextDep) -> ToolResult:
        """Ask ahead for an `ask` capability, so the requests it covers run without a card each.

        `scope` names every one of the capability's scope keys (a denial that asks for
        approval says which); each value is a glob, or a list of globs, e.g.
        {"namespace": "payments", "name": ["db-*"]}. `minutes` is at most the
        capability's ttl. A person approves it in the conversation; a message tells you
        the outcome.

        `summary` describes the task in a sentence or two (300 characters at most). Approvers
        outside a private conversation see only it and `reason`, so make it stand alone."""
        try:
            req = await asks.request(ctx.identity, provider, capability, scope, minutes, reason, summary)
        except AskError as e:
            return ToolResult.error(str(e))
        return ToolResult.ok(json.dumps(Approvals.pending_result(req)))

    @mcp.tool
    async def permissions_grants(ctx: ToolContext = ToolContextDep) -> ToolResult:
        """This conversation's live permission grants: capability, scope and expiry."""
        cid = ctx.identity.conversation_id
        out = [
            {"provider": g.provider, "capability": g.capability, "scope": g.scope,
             "expires_at": iso(g.expires_at), "once": g.once is not None}
            for p in asks.perms for g in (await asks.store.live(cid, p) if cid else [])
        ]
        return ToolResult.ok(json.dumps(out, indent=1) if out else "No live permission grants.")

    return McpTools(server=mcp)
