"""The MCP tools' upstream caller: relative paths, and absolute URLs only on the upstream's origin."""

from __future__ import annotations

import pytest

from broker.mcp.routes import _Upstream
from scooter_broker_lib.types import Identity, Provider

IDENT = Identity(conversation_id="c", namespace="ns", service_account="sa")


class _NoCredential:
    async def get(self, identity, forge_req=None):
        raise AssertionError("the credential was fetched for a refused URL")


GHES = _Upstream(
    Provider(name="github", credential=_NoCredential(), transports=[]), IDENT, "https://ghe.example.com/api/v3/"
)


def test_a_path_is_under_the_upstream():
    assert GHES._url("repos/o/r") == "https://ghe.example.com/api/v3/repos/o/r"
    assert GHES._url("/repos/o/r") == "https://ghe.example.com/api/v3/repos/o/r"


def test_an_absolute_url_on_the_upstream_origin_is_used_as_is():
    assert GHES._url("https://ghe.example.com/api/graphql") == "https://ghe.example.com/api/graphql"
    assert GHES._url("https://GHE.example.com/api/graphql") == "https://GHE.example.com/api/graphql"


@pytest.mark.parametrize("url", [
    "https://evil.example.com/api/graphql",
    "http://ghe.example.com/api/graphql",
    "https://ghe.example.com:8443/api/graphql",
    "https://ghe.example.com.evil.com/api/graphql",
    "https://ghe.example.com@evil.com/api/graphql",
])
async def test_another_origin_is_refused_before_the_credential_is_fetched(url):
    with pytest.raises(ValueError, match="not on github's upstream"):
        await GHES.request("POST", url, json={})
