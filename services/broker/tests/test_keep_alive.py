"""The broker tells its clients how long it keeps an idle connection."""

from __future__ import annotations

from fastapi import FastAPI, Response
from fastapi.testclient import TestClient

from broker.core.keep_alive import KEEP_ALIVE_SECONDS, KeepAliveHint


def _app() -> FastAPI:
    app = FastAPI()
    app.add_middleware(KeepAliveHint)

    @app.get("/plain")
    async def plain() -> dict:
        return {"ok": True}

    @app.get("/own")
    async def own() -> Response:
        return Response("x", headers={"Keep-Alive": "timeout=1"})

    return app


def test_every_response_carries_the_keep_alive_hint():
    res = TestClient(_app()).get("/plain")
    assert res.headers["keep-alive"] == f"timeout={KEEP_ALIVE_SECONDS}"


def test_a_route_that_sets_its_own_hint_keeps_it():
    res = TestClient(_app()).get("/own")
    assert res.headers.get_list("keep-alive") == ["timeout=1"]

