"""`/otterwiki/*`: the wiki's API and git server, reached as `acting` says.

Only the plugin's API (`/-/api/v1/`) and git smart-HTTP (`/.git/`) pass. Every request
is classified for `contribs.otterwiki.permissions`, so git push can ask a person while
clone and pull run. The client's own identity headers are dropped, so only the broker
says who is asking.
"""

from __future__ import annotations

import logging
import json
import re
from dataclasses import dataclass
from urllib.parse import parse_qs

import httpx
from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import JSONResponse

from scooter_broker_lib.forge.policy import DENY_HEADER, ForgeRequest, body_params, denial_message, enforce
from scooter_broker_lib.types import AuthDependency, Identity, Provider, Transport

from .acting import Acting, Refused, Wiki

logger = logging.getLogger(__name__)

API_PREFIX = "/-/api/v1/"
_GIT = re.compile(r"^/\.git/(info/refs|git-upload-pack|git-receive-pack)$")
# Request headers a client may send; everything else, identity headers included, is dropped.
_FORWARD = frozenset({"accept", "content-type", "content-encoding", "git-protocol", "user-agent"})
# Never returned: hop-by-hop, re-framed, or the owner's wiki session.
_HIDE = frozenset({
    "connection", "transfer-encoding", "content-encoding", "content-length", "set-cookie", "www-authenticate",
})


def classify(
    identity: Identity, provider: str, host: str, method: str, path: str, query: str,
    content_type: str, body: bytes,
) -> ForgeRequest | None:
    """The request as the permission rules see it, None for a path the proxy doesn't carry."""
    common = dict(identity=identity, provider=provider, via="http-proxy", method=method.upper(),
                  host=host, path=path, query=query)
    if git := _GIT.match(path):
        rest = git.group(1)
        service = parse_qs(query).get("service", [None])[0] if rest == "info/refs" else rest
        if service not in ("git-upload-pack", "git-receive-pack"):
            return None
        return ForgeRequest(**common, kind="git", git_service=service)
    if path.startswith(API_PREFIX):
        return ForgeRequest(**common, kind="api", body_params=body_params(content_type, body))
    return None


def credit(body: bytes, content_type: str, acting: Acting) -> bytes:
    """A JSON body with its commit `message` credited; any other body as it came."""
    if acting.co_author is None or "json" not in content_type:
        return body
    try:
        data = json.loads(body)
    except ValueError:
        return body
    if not isinstance(data, dict) or not isinstance(data.get("message"), str):
        return body
    return json.dumps({**data, "message": acting.credit(data["message"])}).encode()


def _error(status: int, message: str, **headers: str) -> JSONResponse:
    return JSONResponse({"message": message}, status_code=status, headers=headers)


@dataclass
class WikiProxy(Transport):
    upstream: str
    wiki: Wiki
    name: str = "http-proxy"
    timeout: float = 60
    # Tests answer in place of the wiki.
    transport: httpx.AsyncBaseTransport | None = None

    def routes(self, provider: Provider, authed: AuthDependency) -> APIRouter:
        router = APIRouter()
        upstream = httpx.URL(self.upstream.rstrip("/"))

        @router.api_route("/{path:path}", methods=["GET", "POST", "PUT", "DELETE"])
        async def proxy(path: str, request: Request, identity: Identity = Depends(authed)) -> Response:
            body = await request.body()
            req = classify(identity, provider.name, upstream.host, request.method, f"/{path}",
                           request.url.query, request.headers.get("content-type", ""), body)
            if req is None:
                return _error(404, f"the wiki proxy carries only {API_PREFIX} and /.git/, not /{path}")
            decision = await enforce(provider.forge_policy, req)
            if not decision.allowed:
                return _error(403, denial_message(decision), **{DENY_HEADER: decision.reason or "denied"})
            try:
                acting = await self.wiki.acting(identity.conversation_id, write=req.is_mutation)
            except Refused as e:
                return _error(403, str(e))
            if req.kind == "api":
                body = credit(body, request.headers.get("content-type", ""), acting)
            forwarded = {k: v for k, v in request.headers.items() if k.lower() in _FORWARD}
            async with httpx.AsyncClient(timeout=self.timeout, transport=self.transport) as client:
                try:
                    resp = await client.request(
                        request.method, f"{upstream}/{path}", content=body or None,
                        params=request.query_params.multi_items(), headers={**forwarded, **acting.headers},
                    )
                except httpx.TransportError as e:
                    logger.warning("wiki proxy upstream failed", extra={"path": path, "error": type(e).__name__})
                    status = 504 if isinstance(e, httpx.TimeoutException) else 502
                    return _error(status, f"the wiki did not answer: {type(e).__name__}")
            if resp.status_code == 401:
                # The wiki's basic-auth fallback would only make git prompt for a password.
                need = "UPLOAD permission, which push needs" if req.git_service == "git-receive-pack" else "READ permission"
                return _error(403, f"the wiki refused {acting.headers[self.wiki.user_header]}: they lack its {need}")
            shown = {k: v for k, v in resp.headers.items() if k.lower() not in _HIDE}
            return Response(content=resp.content, status_code=resp.status_code, headers=shown)

        return router
