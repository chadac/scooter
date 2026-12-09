"""Jira provider: the agent's Jira tools, calling the REST API with the Atlassian OAuth app's token or the site's API token.

Raw API access goes through contrib/atlassian's forge proxy, which also links
issues the agent creates.
"""

from __future__ import annotations

from scooter_broker_lib.registry import register_provider
from scooter_broker_lib.transports.mcp_tools import McpTools
from scooter_broker_lib.types import Provider

from .atlassian_oauth import AtlassianOAuthSource
from .atlassian_token import AtlassianTokenSource, token_path
from .config import JiraSettings
from .mcp_tools import jira_mcp_server


@register_provider
def jira() -> Provider:
    # Read at build time, like every provider factory.
    settings = JiraSettings()
    if settings.atlassian_auth == "token":
        site = settings.atlassian_jira_site_url.strip().rstrip("/")
        return Provider(
            name="jira",
            credential=AtlassianTokenSource(
                token_path(settings.atlassian_tokens_dir, "jira"), settings.atlassian_email.strip(),
            ),
            transports=[McpTools(server=jira_mcp_server(), upstream=site)],
            enabled=bool(site),
        )
    cloud_id = settings.atlassian_cloud_id
    return Provider(
        name="jira",
        credential=AtlassianOAuthSource(
            client_id=settings.atlassian_client_id,
            client_secret=settings.atlassian_client_secret,
            cloud_id=cloud_id,
        ),
        transports=[
            McpTools(server=jira_mcp_server(), upstream=f"https://api.atlassian.com/ex/jira/{cloud_id}"),
        ],
        enabled=bool(settings.atlassian_client_id and cloud_id),
    )
