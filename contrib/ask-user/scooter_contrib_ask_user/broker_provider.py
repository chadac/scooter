"""The ask-user provider: the checklist card's approvals, their routes and the agent tool."""

from __future__ import annotations

from scooter_broker_lib.approvals import HostCards
from scooter_broker_lib.context import BrokerContext
from scooter_broker_lib.registry import register_provider
from scooter_broker_lib.transports.mcp_tools import McpTools
from scooter_broker_lib.types import Provider

from . import mcp_tools
from .cards import checklist_cards
from .config import settings


@register_provider(name="ask-user")
def ask_user(ctx: BrokerContext) -> Provider:
    checklists = checklist_cards()
    tools = McpTools(server=mcp_tools.mcp)
    if not settings.ask_user_enabled:
        return Provider(name="ask-user", transports=[checklists, tools], enabled=False)

    checklists.configure(ctx.store_config, HostCards(settings.agent_host_url) if settings.agent_host_url else None)
    mcp_tools.configure(ctx.owners, checklists)
    return Provider(name="ask-user", transports=[checklists, tools], enabled=True)
