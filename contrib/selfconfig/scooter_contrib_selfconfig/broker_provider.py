"""The selfconfig provider: proposals for the user's personal skills, and the tools that make them."""

from __future__ import annotations

from scooter_broker_lib.approvals import HostCards
from scooter_broker_lib.context import BrokerContext
from scooter_broker_lib.registry import register_provider
from scooter_broker_lib.transports.mcp_tools import McpTools
from scooter_broker_lib.types import Provider

from . import mcp_tools
from .approvals import change_approvals
from .config import SelfconfigSettings
from .host import HostSkills


@register_provider
def selfconfig(ctx: BrokerContext) -> Provider:
    tools = McpTools(server=mcp_tools.selfconfig_mcp_server())
    settings = SelfconfigSettings()
    # Personal skills live on the agent-host.
    if not settings.selfconfig_enabled or ctx.owners is None or not settings.agent_host_url:
        return Provider(name="selfconfig", transports=[tools], enabled=False)

    skills = HostSkills(settings.agent_host_url)
    changes = change_approvals(skills)
    changes.configure(ctx.store_config, HostCards(settings.agent_host_url))
    mcp_tools.configure(skills, ctx.owners, changes)
    return Provider(name="selfconfig", transports=[changes, tools], enabled=True)
