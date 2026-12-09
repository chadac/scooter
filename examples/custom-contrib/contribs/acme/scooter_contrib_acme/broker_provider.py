"""Acme provider: the API behind the forge proxy and at agent-broker acme/…, read-only."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

from scooter_broker_lib.forge import ForgeHost, ForgeHosts
from scooter_broker_lib.forge.policy import Decision, ForgeRequest
from scooter_broker_lib.registry import register_provider
from scooter_broker_lib.sources.file_token import FileTokenSource
from scooter_broker_lib.transports.http_proxy import HttpProxy
from scooter_broker_lib.types import Provider

from .config import AcmeSettings

READS = frozenset({"GET", "HEAD", "OPTIONS"})


@dataclass(frozen=True)
class ReadOnly:
    """Reads pass; anything else is the user's to do."""

    async def check(self, request: ForgeRequest) -> Decision:
        if request.method.upper() in READS:
            return Decision.allow("read")
        return Decision.deny(f"Acme is read-only here ({request.method} {request.path}); ask the user")


@register_provider
def acme() -> Provider:
    s = AcmeSettings()
    url = s.acme_url.strip().rstrip("/")
    host = urlsplit(url).hostname or ""
    return Provider(
        name="acme",
        credential=FileTokenSource(Path(s.acme_token_file)),
        transports=[
            ForgeHosts(hosts=[ForgeHost(host, api_prefixes=("/",))]),
            HttpProxy(upstream=url, agent_host_url=s.agent_host_url),
        ] if host else [],
        enabled=bool(host),
        forge_policy=ReadOnly(),
    )
