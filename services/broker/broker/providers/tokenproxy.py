"""Providers declared in Nix as `contribs.<name>.type = "tokenproxy"`: one HTTP API and its token.

Each is built from TOKENPROXY_PROVIDERS at import, keyed by the contrib's name, and
re-reads its token from the mounted Secret on every request.
"""

from __future__ import annotations

import json
from pathlib import Path
from urllib.parse import urlsplit

from scooter_broker_lib.forge import ForgeHost, ForgeHosts, MethodAllowList
from scooter_broker_lib.registry import register_provider
from scooter_broker_lib.sources.custom import credential_source
from scooter_broker_lib.sources.file_token import FileTokenSource
from scooter_broker_lib.sources.refreshing import RefreshingTokenSource
from scooter_broker_lib.sources.static_token import StaticTokenSource
from scooter_broker_lib.transports.http_proxy import HttpProxy
from scooter_broker_lib.types import CredentialSource, Provider, Transport

from ..config import settings


def tokenproxy_provider(
    name: str, spec: dict, tokens_dir: str, agent_host_url: str = "", refresh: dict | None = None,
) -> Provider:
    url = str(spec["url"]).rstrip("/")
    cred = spec.get("credential") or {}
    kind = cred.get("kind", "bearer")
    path = Path(tokens_dir) / name / "token"
    credential: CredentialSource
    if kind == "none":
        credential = StaticTokenSource(token="", kind="none")
    elif refresh:
        credential = RefreshingTokenSource.from_settings(
            path, secret=refresh.get("name", ""), key=refresh.get("key", ""), kind=kind, header_name=cred.get("headerName"))
    else:
        credential = FileTokenSource(path, kind=kind, header_name=cred.get("headerName"))
    if cred.get("source"):
        credential = credential_source(cred["source"])(credential)
    transports: list[Transport] = [HttpProxy(upstream=url, agent_host_url=agent_host_url)]
    # The forge proxy intercepts TLS only, so a plain-http API is reached through agent-broker alone.
    parts = urlsplit(url)
    if parts.scheme == "https" and parts.hostname:
        transports.insert(0, ForgeHosts(hosts=[ForgeHost(parts.hostname, api_prefixes=tuple(spec["apiPrefixes"]))]))
    methods = spec.get("methods")
    policy = MethodAllowList(frozenset(methods), label=name) if methods is not None else None
    return Provider(name=name, credential=credential, transports=transports, forge_policy=policy)


def _register(name: str, spec: dict, refresh: dict | None) -> None:
    def factory() -> Provider:
        return tokenproxy_provider(name, spec, settings.tokenproxy_dir, settings.agent_host_url, refresh)

    # Its own key space, so a reload replaces it and it can never replace a built-in.
    factory.__name__ = f"tokenproxy:{name}"
    register_provider(factory)


_refresh = json.loads(settings.tokenproxy_refresh or "{}")
for _name, _spec in json.loads(settings.tokenproxy_providers or "{}").items():
    _register(_name, _spec, _refresh.get(_name))
