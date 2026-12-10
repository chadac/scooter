"""GitHub provider: a GitHub App (or PAT fallback) credential source, an http-proxy to api.github.com, the forge-proxy hosts, and the agent tool."""

from __future__ import annotations

import logging

from scooter_broker_lib import ssh_keys
from scooter_broker_lib.autolink import Link, rule
from scooter_broker_lib.commit_identity import Person, register_commit_identity
from scooter_broker_lib.context import BrokerContext
from scooter_broker_lib.forge import ForgeHosts, load_policy
from scooter_broker_lib.identity_links import IdentityLinks
from scooter_broker_lib.registry import register_provider
from scooter_broker_lib.types import CredentialSource, Provider
from scooter_broker_lib.sources.static_token import StaticTokenSource
from scooter_broker_lib.sources.user_first import UserFirstSource
from scooter_broker_lib.transports.http_proxy import HttpProxy
from scooter_broker_lib.transports.mcp_tools import McpTools

from .config import Connection, GitHubSettings
from .forge import GitHubDialect, api_base, forge_hosts
from .github_app import GitHubAppSource
from .connections import Connections, Route
from .mcp_tools import github_mcp_server
from . import user_auth

logger = logging.getLogger(__name__)

# Auto-link the PRs and issues an agent creates via the proxy; the create responses carry `html_url` and `title`.
_GITHUB_LINK_RULES = [
    rule(
        "POST", r"^(?:api/v3/)?repos/[^/]+/[^/]+/pulls/?$",
        lambda r: Link(source="github", resource_type="pr", url=r.get("html_url", ""), title=r.get("title")),
    ),
    rule(
        "POST", r"^(?:api/v3/)?repos/[^/]+/[^/]+/issues/?$",
        lambda r: Link(source="github", resource_type="issue", url=r.get("html_url", ""), title=r.get("title")),
    ),
]


# The same creates made by `gh` through the forge proxy, which uses GraphQL for most of them.
def _graphql_link(field: str, resource_type: str):
    def link(data: dict, variables: dict) -> Link | None:
        node = (data or {}).get(field) or {}
        url = node.get("url")
        # gh's create response has no title; the input does.
        title = node.get("title") or (variables.get("input") or {}).get("title")
        return Link(source="github", resource_type=resource_type, url=url, title=title) if url else None
    return link


_GITHUB_GRAPHQL_LINK_RULES = {
    "createPullRequest": _graphql_link("pullRequest", "pr"),
    "createIssue": _graphql_link("issue", "issue"),
}

@register_provider
def github(ctx: BrokerContext | None = None) -> Provider:
    # Read at build time, like every provider factory.
    settings = GitHubSettings()
    upstream = api_base(settings.host)
    root, *profiles = settings.connections()
    credential = _source(root)

    transports: list = []
    bot = user_auth.GitHubBot(credential, settings.host) if isinstance(credential, GitHubAppSource) else None
    auth = _user_auth(settings, ctx) if root.enabled else None
    if auth is not None:
        credential = UserFirstSource(resolver=ctx.owners, user_credential=auth.credential, fallback=credential)
        transports.append(auth)
    routes = [Route(root, credential)]
    for profile in profiles:
        if profile.enabled:
            routes.append(Route(profile, _source(profile)))
        else:
            logger.warning("contribs.github.profiles.%s: no App key or token; leaving it out", profile.name)
    connections = Connections(routes)
    enabled = any(r.connection.enabled for r in routes)
    if root.enabled:
        fixed = Person(settings.github_commit_name, settings.github_commit_email) \
            if settings.github_commit_name and settings.github_commit_email else None
        _register_commit_identity(bot, auth, fixed)

    return Provider(
        name="github",
        credential=connections if len(routes) > 1 else credential,
        transports=transports + [
            HttpProxy(
                upstream=upstream,
                link_rules=_GITHUB_LINK_RULES,
                agent_host_url=settings.agent_host_url,
            ),
            # The agent tool shares the proxy's upstream so the two cannot drift.
            McpTools(server=github_mcp_server(), upstream=upstream),
            ForgeHosts(
                hosts=[h for host in dict.fromkeys(r.connection.host for r in routes) for h in forge_hosts(host)],
                dialect=GitHubDialect(),
                git_username="x-access-token",
                link_rules=_GITHUB_LINK_RULES,
                graphql_link_rules=_GITHUB_GRAPHQL_LINK_RULES,
            ),
        ],
        enabled=enabled,
        # Every connection's; contribs.github.permissions tells them apart.
        forge_policy=load_policy(settings.github_forge_policy),
    )


def _source(c: Connection) -> CredentialSource:
    """The connection's App, else its token; an empty token when it has neither."""
    if c.uses_app:
        return GitHubAppSource(
            app_id=c.app_id, private_key=c.private_key, installation_id=c.installation_id,
            owners=c.owners, api_base=api_base(c.host),
        )
    return StaticTokenSource(token=c.token)


def _user_auth(settings: GitHubSettings, ctx: BrokerContext | None) -> user_auth.UserAuth | None:
    """User auth when enabled and the broker supplies what it needs, else None."""
    if not settings.github_user_auth_enabled or ctx is None or ctx.owners is None or ctx.user_secrets is None:
        return None
    users = user_auth.GitHubUsers(
        host=settings.host,
        client_id=settings.github_app_client_id,
        client_secret=settings.github_app_client_secret,
    )
    auth = user_auth.build(
        ctx.contrib_store_config("github"),
        ctx.user_secrets,
        users,
        settings.github_oauth_redirect_url,
        IdentityLinks(settings.agent_host_url) if settings.agent_host_url else None,
    )

    @ssh_keys.on_ssh_key_change
    async def _on_key_change(change: ssh_keys.SshKeyChange) -> None:
        await user_auth.on_key_change(auth, users, change)

    return auth


def _register_commit_identity(
    bot: user_auth.GitHubBot | None, auth: user_auth.UserAuth | None, fixed: Person | None = None
) -> None:
    @register_commit_identity
    async def _github_identity(user: str | None) -> Person | None:
        if user is None:
            if fixed is not None:
                return fixed
            return await bot.person() if bot is not None else None
        profile = await auth.profile(user) if auth is not None else None
        return Person(profile.name, profile.email) if profile else None
