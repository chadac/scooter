"""databricks: one provider per workspace, the intercepted host, and the per-request token file."""

from __future__ import annotations

import importlib

import httpx

import pytest

from scooter_broker_lib import registry
from scooter_broker_lib.forge import find_forge_hosts
from scooter_broker_lib.transports.http_proxy import HttpProxy
from scooter_broker_lib.types import Identity

IDENT = Identity(conversation_id="c", namespace="ns", service_account="sa")


@pytest.fixture
def mod(monkeypatch, tmp_path):
    monkeypatch.setenv("DATABRICKS_WORKSPACES", '{"dev": "https://dev.cloud.databricks.com/", "uat": "https://uat.cloud.databricks.com"}')
    monkeypatch.setenv("DATABRICKS_TOKENS_DIR", str(tmp_path))
    monkeypatch.setenv("DATABRICKS_APPS", '{"uat": ["https://App-1.aws.databricksapps.com/", " "]}')
    import scooter_contrib_databricks.broker_provider as m
    return importlib.reload(m), tmp_path


def test_a_factory_per_workspace_plus_a_disabled_placeholder(mod):
    m, _ = mod
    assert {"databricks_dev", "databricks_uat"} <= set(registry._REGISTRY)
    assert m.databricks().enabled is False
    dev = registry._REGISTRY["databricks_dev"]()
    assert dev.enabled and dev.name == "databricks-dev"
    (h,) = find_forge_hosts(dev).hosts
    assert (h.host, h.api_prefixes) == ("dev.cloud.databricks.com", ("/api/", "/serving-endpoints/"))
    (proxy,) = [t for t in dev.transports if isinstance(t, HttpProxy)]
    assert proxy.upstream == "https://dev.cloud.databricks.com"


async def test_token_is_reread_on_every_request(mod):
    _, d = mod
    p = registry._REGISTRY["databricks_uat"]()
    missing = await p.credential.get(IDENT)
    req = httpx.Request("GET", "https://uat.cloud.databricks.com/api/2.0/x")
    missing.inject(req)
    assert "authorization" not in req.headers
    (d / "uat").write_text("tok1\n")
    assert (await p.credential.get(IDENT)).value == "tok1"
    (d / "uat").write_text("tok2")
    cred = await p.credential.get(IDENT)
    assert (cred.kind, cred.value) == ("bearer", "tok2")


def test_apps_are_forge_hosts_of_their_workspace(mod):
    uat = registry._REGISTRY["databricks_uat"]()
    hosts = {h.host: h.api_prefixes for h in find_forge_hosts(uat).hosts}
    assert hosts == {"uat.cloud.databricks.com": ("/api/", "/serving-endpoints/"),
                     "app-1.aws.databricksapps.com": ("/",)}


def test_path_only_workspace_is_not_a_forge_host(monkeypatch, tmp_path):
    host = "https://shared.cloud.databricks.com"
    monkeypatch.setenv("DATABRICKS_WORKSPACES", f'{{"user": "{host}", "sp": "{host}"}}')
    monkeypatch.setenv("DATABRICKS_TOKENS_DIR", str(tmp_path))
    monkeypatch.setenv("DATABRICKS_PATH_ONLY", '["sp"]')
    import scooter_contrib_databricks.broker_provider as m
    importlib.reload(m)
    sp = registry._REGISTRY["databricks_sp"]()
    assert sp.enabled and find_forge_hosts(sp) is None
    (proxy,) = [t for t in sp.transports if isinstance(t, HttpProxy)]
    assert proxy.upstream == host
    (h,) = find_forge_hosts(registry._REGISTRY["databricks_user"]()).hosts
    assert h.host == "shared.cloud.databricks.com"


def _apps_api(pages, seen=None):
    def handler(req: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.append((req.url.path, req.url.params.get("page_token"), req.headers.get("authorization")))
        return httpx.Response(200, json=pages[req.url.params.get("page_token", "")])
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


async def test_discover_apps_follows_pages(mod):
    m, _ = mod
    seen = []
    client = _apps_api({"": {"apps": [{"url": "https://A-1.aws.databricksapps.com"}, {"name": "no-url"}],
                             "next_page_token": "p2"},
                        "p2": {"apps": [{"url": "https://b-2.aws.databricksapps.com/"}]}}, seen)
    assert await m.discover_apps("https://w.cloud.databricks.com/", "tok", client) == [
        "a-1.aws.databricksapps.com", "b-2.aws.databricksapps.com"]
    assert seen == [("/api/2.0/apps", None, "Bearer tok"), ("/api/2.0/apps", "p2", "Bearer tok")]


def _wildcard(monkeypatch, tmp_path, apps='{"uat": ["*", "https://app-1.aws.databricksapps.com"]}', workspaces=None):
    monkeypatch.setenv("DATABRICKS_WORKSPACES", workspaces or '{"uat": "https://uat.cloud.databricks.com"}')
    monkeypatch.setenv("DATABRICKS_TOKENS_DIR", str(tmp_path))
    monkeypatch.setenv("DATABRICKS_APPS", apps)
    (tmp_path / "uat").write_text("tok\n")
    import scooter_contrib_databricks.broker_provider as m
    return importlib.reload(m)


async def test_wildcard_apps_are_discovered_at_startup(monkeypatch, tmp_path):
    m = _wildcard(monkeypatch, tmp_path)

    async def discover(host_url, token, client=None):
        assert (host_url, token) == ("https://uat.cloud.databricks.com", "tok")
        return ["app-1.aws.databricksapps.com", "app-2.aws.databricksapps.com", "app-2.aws.databricksapps.com"]
    monkeypatch.setattr(m, "discover_apps", discover)
    uat = registry._REGISTRY["databricks_uat"]()
    assert [h.host for h in find_forge_hosts(uat).hosts] == ["uat.cloud.databricks.com", "app-1.aws.databricksapps.com"]
    await uat.on_startup()
    assert [(h.host, h.api_prefixes) for h in find_forge_hosts(uat).hosts][1:] == [
        ("app-1.aws.databricksapps.com", ("/",)), ("app-2.aws.databricksapps.com", ("/",))]


async def test_discovery_leaves_apps_other_workspaces_claim(monkeypatch, tmp_path):
    m = _wildcard(monkeypatch, tmp_path, apps='{"uat": ["*"], "prd": ["*", "https://mine.aws.databricksapps.com"]}',
                  workspaces='{"uat": "https://uat.cloud.databricks.com", "prd": "https://prd.cloud.databricks.com"}')
    (tmp_path / "prd").write_text("tok")

    async def discover(host_url, token, client=None):
        return ["mine.aws.databricksapps.com", "shared.aws.databricksapps.com"]
    monkeypatch.setattr(m, "discover_apps", discover)
    uat, prd = registry._REGISTRY["databricks_uat"](), registry._REGISTRY["databricks_prd"]()
    await uat.on_startup()
    await prd.on_startup()
    assert [h.host for h in find_forge_hosts(uat).hosts] == ["uat.cloud.databricks.com", "shared.aws.databricksapps.com"]
    assert [h.host for h in find_forge_hosts(prd).hosts] == ["prd.cloud.databricks.com", "mine.aws.databricksapps.com"]


async def test_failed_discovery_keeps_the_listed_hosts(monkeypatch, tmp_path):
    m = _wildcard(monkeypatch, tmp_path)

    async def discover(host_url, token, client=None):
        raise httpx.ConnectError("down")
    monkeypatch.setattr(m, "discover_apps", discover)
    uat = registry._REGISTRY["databricks_uat"]()
    await uat.on_startup()
    assert len(find_forge_hosts(uat).hosts) == 2


def test_no_discovery_without_wildcard_or_when_path_only(mod, monkeypatch, tmp_path):
    assert registry._REGISTRY["databricks_uat"]().on_startup is None
    monkeypatch.setenv("DATABRICKS_PATH_ONLY", '["uat"]')
    _wildcard(monkeypatch, tmp_path)
    assert registry._REGISTRY["databricks_uat"]().on_startup is None


def test_local_refresh_asks_the_host_for_the_workspace_key(mod, monkeypatch):
    from scooter_broker_lib.sources.refreshing import RefreshingTokenSource

    _, d = mod
    monkeypatch.setenv("CREDENTIAL_REFRESH_URL", "http://host.example.com:47321")
    monkeypatch.setenv("DATABRICKS_TOKENS_SECRET", "dbx-tokens")
    assert type(registry._REGISTRY["databricks_dev"]().credential).__name__ == "FileTokenSource"
    monkeypatch.setenv("CREDENTIAL_REFRESH_CONTRIBS", '["sso", "databricks"]')
    uat = registry._REGISTRY["databricks_uat"]()
    assert isinstance(uat.credential, RefreshingTokenSource) and uat.credential.path == d / "uat"
    assert uat.credential.endpoint == "http://host.example.com:47321/dbx-tokens/uat"
    # No refresh URL: it never asks, like a plain file.
    monkeypatch.delenv("CREDENTIAL_REFRESH_URL")
    assert registry._REGISTRY["databricks_dev"]().credential.endpoint == ""


def test_a_pat_workspace_never_asks_the_host(mod, monkeypatch):
    monkeypatch.setenv("CREDENTIAL_REFRESH_URL", "http://host.example.com:47321")
    monkeypatch.setenv("CREDENTIAL_REFRESH_CONTRIBS", '["databricks"]')
    monkeypatch.setenv("DATABRICKS_PAT", '["dev"]')
    assert type(registry._REGISTRY["databricks_dev"]().credential).__name__ == "FileTokenSource"
    assert registry._REGISTRY["databricks_uat"]().credential.endpoint.endswith("/databricks-tokens/uat")
