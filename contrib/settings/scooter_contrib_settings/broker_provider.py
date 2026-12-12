"""The settings provider: the card's approvals, their routes and the agent tools."""

from __future__ import annotations

import json

from scooter_broker_lib.approvals import HostCards
from scooter_broker_lib.context import BrokerContext
from scooter_broker_lib.registry import register_provider
from scooter_broker_lib.transports.mcp_tools import McpTools
from scooter_broker_lib.types import Provider

from . import mcp_tools
from .cards import settings_cards
from .config import settings


@register_provider(name="settings")
def settings_provider(ctx: BrokerContext) -> Provider:
    shows = settings_cards()
    tools = McpTools(server=mcp_tools.mcp)
    if not settings.settings_enabled:
        return Provider(name="settings", transports=[shows, tools], enabled=False)

    shows.configure(ctx.store_config, HostCards(settings.agent_host_url) if settings.agent_host_url else None)
    tabs = {t["id"]: t["label"] for t in json.loads(settings.settings_tabs)}
    mcp_tools.configure(tabs, ctx.owners, shows)
    return Provider(name="settings", transports=[shows, tools], enabled=True)
