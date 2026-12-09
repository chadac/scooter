"""Atlassian API-token credentials, the alternative to the OAuth app: one token per product site, re-read on every request.

A Cloud API token goes upstream as Basic `email:token`; a Data Center personal access
token, with no email, as Bearer. contrib/atlassian's deployment half mounts each
product's token at `<tokens dir>/<product>/token`.
"""

from __future__ import annotations

import base64
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

from scooter_broker_lib.sources.file_token import FileTokenSource
from scooter_broker_lib.types import Credential, CredentialSource, Identity


# Sends no Authorization at all; the upstream's own 401 explains.
NO_TOKEN = FileTokenSource(Path("/dev/null"))


@dataclass
class AtlassianTokenSource(CredentialSource):
    """One product's token file; Basic with `email`, else Bearer."""

    path: Path
    email: str = ""

    async def get(self, identity: Identity, request=None) -> Credential:
        cred = await FileTokenSource(self.path).get(identity, request)
        if cred.kind == "none" or not self.email:
            return cred
        return Credential(kind="basic", value=base64.b64encode(f"{self.email}:{cred.value}".encode()).decode())


@dataclass
class SiteTokenSource(CredentialSource):
    """The token of the site a request is for, by host; `default` when the request is unknown (a tool call off the forge path)."""

    by_host: dict[str, CredentialSource]
    default: CredentialSource = field(default_factory=lambda: NO_TOKEN)

    async def get(self, identity: Identity, request=None) -> Credential:
        if request is None:
            return await self.default.get(identity, request)
        # A host this provider doesn't serve gets nothing, never another site's token.
        return await self.by_host.get(request.host.lower(), NO_TOKEN).get(identity, request)


def site_host(url: str) -> str:
    return (urlsplit(url).hostname or "").lower()


def site_path(url: str) -> str:
    """The site's context path with a trailing slash ("/" at the root, "/jira/" under one)."""
    return urlsplit(url).path.rstrip("/") + "/"


def token_path(tokens_dir: str, product: str) -> Path:
    return Path(tokens_dir) / product / "token"
