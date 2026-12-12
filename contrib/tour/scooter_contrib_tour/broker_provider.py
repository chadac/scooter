"""The tour provider: highlight cards, the onboarding tour's progress, their routes and the agent tools."""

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
from .steps import Step
from .store import TourStore
from .transport import Onboarding


@register_provider(name="tour")
def tour(ctx: BrokerContext) -> Provider:
    highlights = tour_cards()
    onboarding = Onboarding()
    tools = McpTools(server=mcp_tools.mcp)
    transports = [highlights, onboarding, tools]
    if not settings.tour_enabled:
        return Provider(name="tour", transports=transports, enabled=False)

    highlights.configure(ctx.store_config, HostCards(settings.agent_host_url) if settings.agent_host_url else None)
    mcp_tools.configure(json.loads(settings.tour_anchors), ctx.owners, highlights)
    onboarding.store = TourStore(ctx.contrib_store_config("tour"))
    onboarding.steps = [Step.parse(s) for s in json.loads(settings.tour_steps)]
    onboarding.intro = settings.tour_intro
    onboarding.owners = ctx.owners
    onboarding.roles = ctx.roles
    mcp_tools.configure_onboarding(
        onboarding.store, onboarding.steps, onboarding.intro, settings.agent_host_url, json.loads(settings.tour_teams),
    )
    return Provider(name="tour", transports=transports, enabled=True)
