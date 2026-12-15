"""The otterwiki provider: `wiki_*` tools calling the wiki's scooter-api plugin."""

from __future__ import annotations

from scooter_broker_lib.context import BrokerContext
from scooter_broker_lib.registry import register_provider
from scooter_broker_lib.transports.mcp_tools import McpTools
from scooter_broker_lib.types import Provider

from . import mcp_tools
from .config import OtterwikiSettings


@register_provider
def otterwiki(ctx: BrokerContext) -> Provider:
    settings = OtterwikiSettings()
    url = settings.otterwiki_url.rstrip("/")
    mcp_tools.configure(
        mcp_tools.Wiki(
            owners=ctx.owners,
            user_header=settings.otterwiki_user_header,
            email_header=settings.otterwiki_email_header,
            public_url=settings.otterwiki_public_url.rstrip("/"),
        )
    )
    tools = McpTools(server=mcp_tools.otterwiki_mcp_server(), upstream=f"{url}/-/api/v1" if url else "")
    return Provider(name="otterwiki", transports=[tools], enabled=bool(url))
