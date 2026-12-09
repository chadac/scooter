"""The MCP tools' upstream caller: relative paths, and absolute URLs only on the upstream's origin or the provider's forge API hosts."""

from __future__ import annotations

import pytest

from broker.mcp.routes import _Upstream
from scooter_broker_lib.forge import ForgeHost, ForgeHosts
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


TWO_HOSTS = _Upstream(
    Provider(
        name="github",
        credential=_NoCredential(),
        transports=[ForgeHosts(hosts=[
            ForgeHost("github.com", git=True),
            ForgeHost("api.github.com", api_prefixes=("/",)),
            ForgeHost("GHE.example.com", git=True, api_prefixes=("/api/",)),
            ForgeHost("cluster.example.com", api_prefixes=("/",), upstream="https://10.0.0.1:6443"),
        ])],
    ),
    IDENT,
    "https://api.github.com",
)


def test_a_forge_api_host_of_the_provider_is_used_as_is():
    assert TWO_HOSTS._url("https://ghe.example.com/api/graphql") == "https://ghe.example.com/api/graphql"
    assert TWO_HOSTS._url("https://api.github.com/graphql") == "https://api.github.com/graphql"


@pytest.mark.parametrize("url", [
    # git-only: no API credential goes there.
    "https://github.com/o/r",
    # Its own upstream: the URL is not where the request would go.
    "https://cluster.example.com/api/v1/pods",
    "http://ghe.example.com/api/graphql",
    "https://other.example.com/api/graphql",
])
async def test_other_hosts_are_still_refused(url):
    with pytest.raises(ValueError, match="or its forge hosts"):
        await TWO_HOSTS.request("POST", url, json={})
