"""forge-proxy transport: the hosts a provider's credential is injected into by the broker's egress proxy.

Mounts no routes. The broker's ForgeProxy server (services/broker/broker/forge/)
collects every enabled provider's `ForgeHosts`, intercepts TLS for exactly those
hosts and injects the provider's credential, so `git`, `gh` and `glab` work against
the real hostnames while the token never enters the workspace.
"""

from __future__ import annotations

import base64
import hashlib
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

import httpx
from fastapi import APIRouter

from ..autolink import Link, LinkRule
from ..types import AuthDependency, Credential, Provider, Transport
from .parse import ForgeDialect, GenericDialect

if TYPE_CHECKING:
    from ..types import Identity
    from .policy import ForgeRequest, Via


@dataclass(frozen=True)
class ForgeHost:
    """One intercepted host: whether it serves git smart-HTTP, and which path prefixes are its API."""

    host: str
    git: bool = False
    # Paths that get the API credential; ("/",) for an API-only host.
    api_prefixes: tuple[str, ...] = ()
    # Upstream base URL; empty means https://<host>.
    upstream: str = ""
    # Own client for a private CA or client cert.
    client: httpx.AsyncClient | None = field(default=None, compare=False, hash=False)


# A GraphQL mutation's top-level field -> the created resource, from its `data` entry and the request's variables.
GraphQLLinkRule = Callable[[dict, dict], Link | None]


def message_body(status: int, message: str) -> dict:
    return {"message": message}


@dataclass
class ForgeHosts(Transport):
    hosts: list[ForgeHost] = field(default_factory=list)
    # Repo and GraphQL parsing for this forge's API.
    dialect: ForgeDialect = field(default_factory=GenericDialect)
    # The basic-auth username git smart-HTTP pairs with the token.
    git_username: str = "x-access-token"
    # Auto-linking for creates made through the proxy: REST rules match the path without its leading "/".
    link_rules: list[LinkRule] = field(default_factory=list)
    graphql_link_rules: dict[str, GraphQLLinkRule] = field(default_factory=dict)
    # The 403 message for upgrade requests (exec, websockets).
    upgrade_refusal: str = "the forge proxy does not carry upgraded connections"
    # The JSON body of a 403 the proxy writes itself, in the shape this API's clients read.
    error_body: Callable[[int, str], dict] = message_body
    # Client request headers never forwarded, matched by lowercase prefix.
    drop_header_prefixes: tuple[str, ...] = ()
    # False when the API reads parameters from the query only (Kubernetes), so bodies hold none.
    body_params: bool = True
    name: str = "forge-proxy"

    def routes(self, provider: Provider, authed: AuthDependency) -> APIRouter:
        return APIRouter()

    def inject_git(self, request: httpx.Request, cred: Credential) -> None:
        """git smart-HTTP and LFS take basic auth, whatever header the API wants."""
        if not cred.value.strip():
            return
        basic = base64.b64encode(f"{self.git_username}:{cred.value}".encode()).decode()
        request.headers["Authorization"] = f"Basic {basic}"


def find_forge_hosts(provider: Provider) -> ForgeHosts | None:
    return next((t for t in provider.transports if isinstance(t, ForgeHosts)), None)


def api_forge_request(
    provider: Provider,
    identity: "Identity",
    *,
    via: "Via",
    method: str,
    url: httpx.URL,
    body: bytes | None = None,
    content_type: str = "",
) -> "ForgeRequest | None":
    """The ForgeRequest for an API call the broker makes for a provider.

    None when the provider is neither a forge nor has a policy; a policy-only provider
    (a plain-http tokenproxy, say) gets a generic API request so its policy still runs.
    """
    from .parse import classify, is_graphql_path, parse_graphql_body
    from .policy import ForgeRequest, body_params

    forge = find_forge_hosts(provider)
    if forge is None:
        if provider.forge_policy is None:
            return None
        forge = ForgeHosts()
    path = url.raw_path.decode("ascii", "replace").split("?", 1)[0] or "/"
    query = url.query.decode("ascii", "replace")
    host = next((h for h in forge.hosts if h.host == url.host), None)
    c = classify(
        dialect=forge.dialect,
        git=host.git if host else False,
        api_prefixes=host.api_prefixes if host else ("/",),
        path=path,
        query=query,
    )
    graphql = graphql_body = None
    if is_graphql_path(forge.dialect, path):
        graphql_body = body or b""
        # Only POST bodies are parsed; others stay unread.
        graphql = parse_graphql_body(graphql_body) if method.upper() == "POST" else None
    return ForgeRequest(
        identity=identity,
        provider=provider.name,
        via=via,
        method=method.upper(),
        host=url.host,
        path=path,
        query=query,
        kind=c.kind,
        repo=c.repo,
        repo_path=c.repo_path,
        git_service=c.git_service,
        graphql=graphql,
        graphql_body=graphql_body,
        body_params=body_params(content_type, body) if forge.body_params else {},
        body_sha256=hashlib.sha256(body or b"").hexdigest(),
    )
