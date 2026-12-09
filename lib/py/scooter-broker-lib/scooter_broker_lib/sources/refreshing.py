"""A file token the broker asks the host to replace when it is missing, about to expire, or refused.

The protocol: POST `<refresh_url>/<secret>/<key>`. The host answers 2xx, gets a new value
(signing the user in through a browser if it must) and writes it to that Secret key; the
broker polls the mounted file until it changes. `scooter-local refresher` is one host.

Transports use it in two places: `get` refreshes a token that is missing or a JWT within
`expiry_margin` of its `exp` before the request goes out, and after an upstream 401 a
transport that can resend the request calls `refresh(stale)` and retries once.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import time
from dataclasses import dataclass, field
from urllib.parse import quote

import httpx

from scooter_lib.settings import ScooterBaseSettings

from ..types import Credential, Identity
from .file_token import FileTokenSource

logger = logging.getLogger(__name__)


class RefreshSettings(ScooterBaseSettings):
    """`scooter.broker.credentialRefresh`: one host endpoint for every refreshable credential."""

    credential_refresh_url: str = ""
    credential_refresh_timeout: float = 180


def _now() -> float:
    return time.monotonic()


async def _sleep(s: float) -> None:
    await asyncio.sleep(s)


def jwt_exp(token: str) -> float | None:
    """The unverified `exp` claim (epoch seconds) of a JWT; None for anything else, such as a PAT."""
    parts = token.split(".")
    if len(parts) != 3:
        return None
    try:
        claims = json.loads(base64.urlsafe_b64decode(parts[1] + "=" * (-len(parts[1]) % 4)))
        return float(claims["exp"])
    except (ValueError, KeyError, TypeError):
        return None


@dataclass
class RefreshingTokenSource(FileTokenSource):
    """A FileTokenSource for `<secret>/<key>` that asks the host for a new value; no `refresh_url` makes it a plain one."""

    secret: str = ""
    key: str = ""
    refresh_url: str = ""
    refresh_timeout: float = 180
    # Refresh a JWT this many seconds before its `exp`.
    expiry_margin: float = 60
    # After a refresh that failed, serve what is mounted for this long before asking again,
    # so a dismissed sign-in is not reopened for every queued request.
    backoff: float = 60
    poll_interval: float = 2.0
    client_factory: type[httpx.AsyncClient] = httpx.AsyncClient
    _lock: asyncio.Lock = field(default_factory=asyncio.Lock, init=False, repr=False)
    _failed_at: float | None = field(default=None, init=False, repr=False)

    @classmethod
    def from_settings(cls, path, secret: str, key: str, **kw) -> "RefreshingTokenSource":
        """One for `<secret>/<key>` mounted at `path`, refreshed through `scooter.broker.credentialRefresh`."""
        s = RefreshSettings()
        return cls(path, secret=secret, key=key, refresh_url=s.credential_refresh_url,
                   refresh_timeout=s.credential_refresh_timeout, **kw)

    @property
    def endpoint(self) -> str:
        """Where to POST, or "" when this source does not refresh."""
        if not (self.refresh_url and self.secret and self.key):
            return ""
        return f"{self.refresh_url.rstrip('/')}/{quote(self.secret, safe='')}/{quote(self.key, safe='')}"

    def _read(self) -> str:
        try:
            return self.path.read_text().strip()
        except OSError:
            return ""

    def _stale(self, token: str) -> bool:
        if not token:
            return True
        exp = jwt_exp(token)
        return exp is not None and exp - self.expiry_margin <= time.time()

    async def get(self, identity: Identity, request=None) -> Credential:
        if self.endpoint and self._stale(token := self._read()):
            await self.refresh(token)
        return await super().get(identity, request)

    async def refresh(self, stale: str) -> bool:
        """Ask for a value other than `stale` and wait for it; True once one is mounted."""
        if not self.endpoint:
            return False
        async with self._lock:
            # A request that waited on the lock may find another one already refreshed it.
            if (now := self._read()) and now != stale and not self._stale(now):
                return True
            if self._failed_at is not None and _now() - self._failed_at < self.backoff:
                return False
            ok = await self._ask_and_wait(now)
            self._failed_at = None if ok else _now()
            return ok

    async def _ask_and_wait(self, before: str) -> bool:
        target = f"{self.secret}/{self.key}"
        try:
            async with self.client_factory(timeout=httpx.Timeout(10)) as http:
                resp = await http.post(self.endpoint)
        except httpx.HTTPError as e:
            logger.warning("credential refresh request failed", extra={"credential": target, "error": repr(e)})
            return False
        if not resp.is_success:
            logger.warning("credential refresh refused", extra={"credential": target, "status": resp.status_code})
            return False
        logger.info("credential refresh requested; waiting for the new value", extra={"credential": target})
        deadline = _now() + self.refresh_timeout
        while _now() < deadline:
            await _sleep(self.poll_interval)
            if (now := self._read()) and now != before and not self._stale(now):
                return True
        logger.warning("no new credential arrived", extra={"credential": target, "timeout": self.refresh_timeout})
        return False
