"""The mcpservers provider: the server-list store, its routes, and the agent's proposals and tools."""

from __future__ import annotations

from scooter_broker_lib.approvals import HostCards
from scooter_broker_lib.context import BrokerContext
from scooter_broker_lib.registry import register_provider
from scooter_broker_lib.transports.mcp_tools import McpTools
from scooter_broker_lib.types import Provider

from . import mcp_tools
from .approvals import server_approvals
from .config import McpServersSettings
from .registry import RegistrySearch
from .store import McpServerStore
from .transport import McpServers


@register_provider
def mcpservers(ctx: BrokerContext) -> Provider:
    transport = McpServers()
    tools = McpTools(server=mcp_tools.mcpservers_mcp_server())
    settings = McpServersSettings()
    if not settings.mcpservers_enabled or ctx.owners is None:
        return Provider(name="mcpservers", transports=[transport, tools], enabled=False)
    store = McpServerStore(ctx.contrib_store_config("mcpservers"))
    proposals = server_approvals(store)
    proposals.configure(ctx.store_config, HostCards(settings.agent_host_url) if settings.agent_host_url else None)
    transport.store = store
    transport.owners = ctx.owners
    transport.registry = RegistrySearch(url=settings.mcpservers_registry_url)
    mcp_tools.configure(store, ctx.owners, proposals)
    return Provider(name="mcpservers", transports=[transport, proposals, tools], enabled=True)
