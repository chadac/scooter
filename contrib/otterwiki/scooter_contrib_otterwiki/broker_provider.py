"""The otterwiki provider: `wiki_*` tools, and `/otterwiki/*` for the API and git."""

from __future__ import annotations

from scooter_broker_lib.context import BrokerContext
from scooter_broker_lib.registry import register_provider
from scooter_broker_lib.transports.mcp_tools import McpTools
from scooter_broker_lib.types import Provider

from . import mcp_tools
from .acting import Wiki
from .config import OtterwikiSettings
from .wiki_proxy import WikiProxy


@register_provider
def otterwiki(ctx: BrokerContext) -> Provider:
    settings = OtterwikiSettings()
    url = settings.otterwiki_url.rstrip("/")
    wiki = Wiki(
        owners=ctx.owners,
        user_header=settings.otterwiki_user_header,
        email_header=settings.otterwiki_email_header,
        public_url=settings.otterwiki_public_url.rstrip("/"),
        bot_user=settings.otterwiki_bot_user,
    )
    mcp_tools.configure(wiki)
    tools = McpTools(server=mcp_tools.otterwiki_mcp_server(), upstream=f"{url}/-/api/v1" if url else "")
    return Provider(name="otterwiki", transports=[tools, WikiProxy(upstream=url, wiki=wiki)], enabled=bool(url))
