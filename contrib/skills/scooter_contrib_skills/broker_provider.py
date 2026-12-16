"""The skills provider: the skill-source store, its routes, and the proposals agents make to it."""

from __future__ import annotations

from scooter_broker_lib.approvals import HostCards
from scooter_broker_lib.context import BrokerContext
from scooter_broker_lib.registry import register_provider
from scooter_broker_lib.transports.mcp_tools import McpTools
from scooter_broker_lib.types import Provider

from . import mcp_tools
from .approvals import source_approvals
from .config import SkillsSettings
from .store import SkillSourceStore
from .transport import SkillSources


@register_provider
def skills(ctx: BrokerContext) -> Provider:
    transport = SkillSources()
    tools = McpTools(server=mcp_tools.skills_mcp_server())
    settings = SkillsSettings()
    if not settings.skills_enabled or ctx.owners is None:
        return Provider(name="skills", transports=[transport, tools], enabled=False)
    store = SkillSourceStore(ctx.contrib_store_config("skills"))
    transport.store = store
    transport.owners = ctx.owners
    changes = source_approvals(store)
    changes.configure(ctx.store_config, HostCards(settings.agent_host_url) if settings.agent_host_url else None)
    mcp_tools.configure(store, ctx.owners, changes)
    return Provider(name="skills", transports=[transport, changes, tools], enabled=True)
