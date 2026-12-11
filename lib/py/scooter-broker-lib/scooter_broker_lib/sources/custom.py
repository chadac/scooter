"""Credential sources a contrib registers by name, for a tokenproxy's `credential.source`.

For auth no shipped `kind` covers. The factory gets the tokenproxy's mounted-Secret
source (a `RefreshingTokenSource` when refresh is on) and returns the one to use. A
source may define `refused(response)` to say what counts as a turned-down credential,
which a `refresh` then replaces before the request is sent once more. Register it in a
module the `agent_broker.providers` entry point imports, so it exists before tokenproxy
providers are built.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable

import httpx

from ..types import Credential, CredentialSource, Identity, RefreshableSource, refused

CredentialSourceFactory = Callable[[CredentialSource], CredentialSource]

_SOURCES: dict[str, CredentialSourceFactory] = {}


def register_credential_source(name: str) -> Callable[[CredentialSourceFactory], CredentialSourceFactory]:
    """Register `factory` as `credential.source = name`."""

    def register(factory: CredentialSourceFactory) -> CredentialSourceFactory:
        if name in _SOURCES and _SOURCES[name] is not factory:
            raise ValueError(f"credential source {name!r} is already registered")
        _SOURCES[name] = factory
        return factory

    return register


def credential_source(name: str) -> CredentialSourceFactory:
    """The factory registered as `name`."""
    try:
        return _SOURCES[name]
    except KeyError:
        known = ", ".join(sorted(_SOURCES)) or "none"
        raise LookupError(f"no credential source {name!r} is registered (registered: {known}); "
                          "is the contrib that provides it enabled?") from None


@dataclass
class DelegatingSource:
    """Passes `get`, `refresh` and `refused` to `inner`; subclass it to change one of them."""

    inner: CredentialSource

    async def get(self, identity: Identity, request=None) -> Credential:
        return await self.inner.get(identity, request)

    async def refresh(self, stale: str) -> bool:
        return isinstance(self.inner, RefreshableSource) and await self.inner.refresh(stale)

    def refused(self, response: httpx.Response) -> bool:
        return refused(self.inner, response)
