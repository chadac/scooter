"""Long idle keep-alive, so a client's next poll skips reconnecting and DNS."""

from __future__ import annotations

from starlette.types import ASGIApp, Message, Receive, Scope, Send

# Outlives the 15 s contrib panel polls.
KEEP_ALIVE_SECONDS = 75

_HEADER = (b"keep-alive", f"timeout={KEEP_ALIVE_SECONDS}".encode())


class KeepAliveHint:
    """ASGI middleware adding `Keep-Alive: timeout=KEEP_ALIVE_SECONDS` to every HTTP response."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def hinted(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = list(message.get("headers", []))
                if not any(k.lower() == b"keep-alive" for k, _ in headers):
                    headers.append(_HEADER)
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, hinted)
