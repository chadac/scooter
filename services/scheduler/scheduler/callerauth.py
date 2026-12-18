"""Who may call the /tasks API, which takes the task owner from a header the caller sets.

Two proofs are accepted: the relay key (RELAY_KEY), and a ServiceAccount token that a
TokenReview resolves to one of CALLER_SERVICE_ACCOUNTS. With neither configured the API
is open, which is for local runs only.
"""

from __future__ import annotations

import hmac

from fastapi import HTTPException, Security
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from scooter_lib.svcauth import Verifier, in_cluster_reviewer, parse_allowlist

from .config import settings

_bearer_scheme = HTTPBearer(auto_error=False)

_verifier: Verifier | None = None


def verifier() -> Verifier:
    """The TokenReview client, built on first use; tests set `_verifier` to a fake."""
    global _verifier
    if _verifier is None:
        _verifier = Verifier(in_cluster_reviewer(settings.caller_token_audience))
    return _verifier


async def require_caller(
    creds: HTTPAuthorizationCredentials | None = Security(_bearer_scheme),
) -> None:
    """Admit the relay key or an allowed ServiceAccount; pass when neither is configured."""
    token = creds.credentials if creds else ""
    if settings.relay_key and token and hmac.compare_digest(token, settings.relay_key):
        return
    allowed = parse_allowlist(settings.caller_service_accounts)
    if not allowed:
        if settings.relay_key:
            raise HTTPException(status_code=401, detail="invalid or missing API key")
        return
    if not token:
        raise HTTPException(status_code=401, detail="bearer token required")
    try:
        verdict = await verifier().verify(token)
    except Exception as exc:  # noqa: BLE001 — a review outage must not admit anyone
        raise HTTPException(status_code=503, detail=f"token review failed: {exc}") from exc
    if not verdict.ok or not verdict.username:
        raise HTTPException(status_code=401, detail="token not authenticated")
    if verdict.username not in allowed:
        raise HTTPException(status_code=403, detail=f"caller not allowed: {verdict.username}")
