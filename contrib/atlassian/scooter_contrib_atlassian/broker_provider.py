"""Atlassian provider: a credential injected by the forge proxy into the enabled products' API paths, and Confluence's tools.

With the OAuth app, requests to `api.atlassian.com/ex/<product>/<cloud id>/` get its
token. With API tokens (`auth = "token"`), each product's own site is intercepted and
gets that product's token, so `curl https://<site>/rest/...` works from the workspace.
Any other path is forwarded with none. The Confluence tools call through the same
provider, so `forgePolicy` covers them too.
"""

from __future__ import annotations

import logging
import re

from scooter_broker_lib.autolink import Link, rule
from scooter_broker_lib.forge import ForgeHost, ForgeHosts, load_policy
from scooter_broker_lib.registry import register_provider
from scooter_broker_lib.transports.mcp_tools import McpTools
from scooter_broker_lib.types import Provider
from scooter_contrib_jira.atlassian_oauth import AtlassianOAuthSource
from scooter_contrib_jira.atlassian_token import (
    NO_TOKEN,
    AtlassianTokenSource,
    SiteTokenSource,
    site_host,
    site_path,
    token_path,
)

from . import confluence
from .config import API_HOST, PRODUCTS, AtlassianSettings

logger = logging.getLogger(__name__)


@register_provider
def atlassian() -> Provider:
    # Read at build time, once per create_app().
    settings = AtlassianSettings()
    cloud_id = settings.atlassian_cloud_id
    try:
        products = settings.products
    except ValueError as e:
        logger.error("%s; atlassian provider disabled", e)
        products = []
    if settings.token_auth:
        return _token_provider(settings, products)
    configured = bool(settings.atlassian_client_id and settings.atlassian_client_secret and cloud_id)
    if not configured:
        # Normal when unconfigured: published images ship this contrib everywhere.
        logger.info("Atlassian OAuth client or cloud id not set; atlassian provider disabled")
    return Provider(
        name="atlassian",
        credential=AtlassianOAuthSource(
            client_id=settings.atlassian_client_id,
            client_secret=settings.atlassian_client_secret,
            cloud_id=cloud_id,
        ),
        transports=[ForgeHosts(
            hosts=[ForgeHost(API_HOST, api_prefixes=tuple(PRODUCTS[p].format(cloud_id=cloud_id) for p in products))],
            link_rules=_link_rules(settings.atlassian_site_url, products),
        )] + ([McpTools(
            server=confluence.confluence_mcp_server(),
            upstream=f"https://{API_HOST}/ex/confluence/{cloud_id}",
        )] if "confluence" in products else []),
        enabled=configured and bool(products),
        forge_policy=load_policy(settings.atlassian_forge_policy),
    )


# The API paths under a site's context path that get the token.
_TOKEN_PREFIXES = {
    ("jira", "cloud"): ("rest/",),
    ("jira", "dc"): ("rest/",),
    ("confluence", "cloud"): ("wiki/",),
    ("confluence", "dc"): ("rest/",),
}


def _token_provider(settings: AtlassianSettings, products: list[str]) -> Provider:
    """One ForgeHost per site host (two products on one host share it), each host with its product's token."""
    products = [p for p in products if site_host(settings.site(p))]
    email = settings.atlassian_email.strip()
    sources = {p: AtlassianTokenSource(token_path(settings.atlassian_tokens_dir, p), email) for p in products}
    prefixes: dict[str, list[str]] = {}
    by_host = {}
    for p in products:
        site = settings.site(p)
        host = site_host(site)
        prefixes.setdefault(host, []).extend(
            site_path(site) + x for x in _TOKEN_PREFIXES[(p, settings.flavor(p))]
        )
        # Nix refuses two products on one host with different tokens, so either source is that host's.
        by_host.setdefault(host, sources[p])
    if not products:
        logger.info("no Atlassian site has a URL; atlassian provider disabled")
    confluence_on = "confluence" in products
    return Provider(
        name="atlassian",
        credential=SiteTokenSource(
            by_host=by_host,
            # A Confluence tool's call off the forge path is for the Confluence site.
            default=sources.get("confluence", NO_TOKEN),
        ),
        transports=[ForgeHosts(
            hosts=[ForgeHost(h, api_prefixes=tuple(dict.fromkeys(ps))) for h, ps in prefixes.items()],
            link_rules=_token_link_rules(settings, products),
        )] + ([McpTools(server=confluence.confluence_mcp_server(), upstream=settings.site("confluence"))]
              if confluence_on else []),
        enabled=bool(products),
        forge_policy=load_policy(settings.atlassian_forge_policy),
    )


def _token_link_rules(settings: AtlassianSettings, products: list[str]) -> list:
    rules = []
    if "jira" in products:
        site = settings.site("jira")
        rules.append(rule("POST", rf"^{re.escape(site_path(site).lstrip('/'))}rest/api/[23]/issue/?$", _issue(site)))
    if "confluence" in products:
        site, flavor = settings.site("confluence"), settings.flavor("confluence")
        root = re.escape(site_path(site).lstrip("/"))

        def v1_page(r: dict) -> Link | None:
            return confluence.page_link(r, site, flavor) if r.get("type") == "page" else None

        if flavor == "dc":
            rules.append(rule("POST", rf"^{root}rest/api/content/?$", v1_page))
        else:
            rules += [
                rule("POST", rf"^{root}wiki/api/v2/pages/?$", lambda r: confluence.page_link(r, site)),
                rule("POST", rf"^{root}wiki/rest/api/content/?$", v1_page),
            ]
    return rules


def _issue(site: str):
    def issue(r: dict) -> Link | None:
        # Create returns {id, key, self}; /browse/{key} is the page.
        key = r.get("key")
        if not key:
            return None
        url = f"{site}/browse/{key}" if site else r.get("self", "")
        return Link(source="jira", resource_type="issue", url=url, title=key)

    return issue


def _link_rules(site_url: str, products: list[str]) -> list:
    site = site_url.rstrip("/")
    issue = _issue(site)

    def v1_page(r: dict) -> Link | None:
        # v1 /content also creates blog posts, comments and attachments.
        return confluence.page_link(r, site) if r.get("type") == "page" else None

    rules = []
    if "jira" in products:
        # /issue/bulk is excluded.
        rules.append(rule("POST", r"^ex/jira/[^/]+/rest/api/[23]/issue/?$", issue))
    if "confluence" in products:
        rules += [
            rule("POST", r"^ex/confluence/[^/]+/wiki/api/v2/pages/?$", lambda r: confluence.page_link(r, site)),
            rule("POST", r"^ex/confluence/[^/]+/wiki/rest/api/content/?$", v1_page),
        ]
    return rules
