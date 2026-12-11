"""Credential sources a contrib registers for a tokenproxy's `credential.source`."""

from __future__ import annotations

import asyncio

import httpx
import pytest

from scooter_broker_lib.sources import custom
from scooter_broker_lib.sources.custom import DelegatingSource, credential_source, register_credential_source
from scooter_broker_lib.sources.static_token import StaticTokenSource
from scooter_broker_lib.types import Identity, RefreshableSource, refused

IDENT = Identity(conversation_id="c", namespace="ns", service_account="sa")


@pytest.fixture(autouse=True)
def _empty(monkeypatch):
    monkeypatch.setattr(custom, "_SOURCES", {})


class Refreshing(StaticTokenSource):
    def __init__(self) -> None:
        super().__init__(token="old")
        self.refreshes: list[str] = []

    async def refresh(self, stale: str) -> bool:
        self.refreshes.append(stale)
        return True


def test_a_registered_source_is_found_by_name():
    @register_credential_source("signed")
    def signed(inner):
        return DelegatingSource(inner)

    assert credential_source("signed") is signed


def test_an_unknown_source_names_the_registered_ones():
    register_credential_source("signed")(DelegatingSource)
    with pytest.raises(LookupError, match=r"'cookie'.*registered: signed"):
        credential_source("cookie")


def test_two_sources_cannot_share_a_name():
    register_credential_source("signed")(DelegatingSource)
    with pytest.raises(ValueError, match="already registered"):
        register_credential_source("signed")(lambda inner: inner)


def test_delegating_passes_get_and_refresh_through():
    inner = Refreshing()
    src = DelegatingSource(inner)
    assert asyncio.run(src.get(IDENT)).value == "old"
    assert isinstance(src, RefreshableSource) and asyncio.run(src.refresh("old")) is True
    assert inner.refreshes == ["old"]


def test_delegating_over_a_source_that_cannot_refresh_does_not_retry():
    assert asyncio.run(DelegatingSource(StaticTokenSource(token="t")).refresh("t")) is False


def test_a_subclass_decides_what_counts_as_refused():
    class SignIn(DelegatingSource):
        def refused(self, response: httpx.Response) -> bool:
            return response.status_code == 302 or super().refused(response)

    src = SignIn(Refreshing())
    assert refused(src, httpx.Response(302)) and refused(src, httpx.Response(401))
    assert not refused(src, httpx.Response(200)) and not refused(DelegatingSource(Refreshing()), httpx.Response(302))
