"""The tour provider: the highlight card's approvals, their routes and the agent tools."""

from __future__ import annotations

import json

from scooter_broker_lib.approvals import HostCards
from scooter_broker_lib.context import BrokerContext
from scooter_broker_lib.registry import register_provider
from scooter_broker_lib.transports.mcp_tools import McpTools
from scooter_broker_lib.types import Provider

from . import mcp_tools
from .cards import tour_cards
from .config import settings


@register_provider(name="tour")
def tour(ctx: BrokerContext) -> Provider:
    highlights = tour_cards()
    tools = McpTools(server=mcp_tools.mcp)
    if not settings.tour_enabled:
        return Provider(name="tour", transports=[highlights, tools], enabled=False)

    highlights.configure(ctx.store_config, HostCards(settings.agent_host_url) if settings.agent_host_url else None)
    mcp_tools.configure(json.loads(settings.tour_anchors), ctx.owners, highlights)
    return Provider(name="tour", transports=[highlights, tools], enabled=True)
