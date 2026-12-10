"""The root connection and each profile, in the one `github` provider: a request goes to the connection for its host and owner."""

from __future__ import annotations

from dataclasses import dataclass, field

from scooter_broker_lib.forge import ForgeRequest
from scooter_broker_lib.types import Credential, CredentialSource, Identity

from .config import Connection
from .forge import forge_hosts
from .github_app import request_owner


@dataclass
class Route:
    connection: Connection
    source: CredentialSource
    hosts: frozenset[str] = field(init=False)

    def __post_init__(self) -> None:
        self.hosts = frozenset(h.host for h in forge_hosts(self.connection.host))


@dataclass
class Connections(CredentialSource):
    """Picks a request's connection: on its host, the one listing its owner, else the one listing none, else the first.

    A request naming no host (or one no connection serves) goes to the root connection.
    """

    routes: list[Route]

    def pick(self, request: ForgeRequest | None) -> Route:
        host = (getattr(request, "host", "") or "").lower()
        on_host = [r for r in self.routes if host in r.hosts]
        if not on_host:
            return self.routes[0]
        owner = request_owner(request)
        return (
            next((r for r in on_host if owner and owner in r.connection.owners), None)
            or next((r for r in on_host if not r.connection.owners), None)
            or on_host[0]
        )

    async def get(self, identity: Identity, request: ForgeRequest | None = None) -> Credential:
        return await self.pick(request).source.get(identity, request)

