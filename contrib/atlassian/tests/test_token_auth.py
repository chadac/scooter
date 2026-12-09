"""auth = "token": each product's site intercepted with its own token, Cloud (Basic) and Data Center (Bearer)."""

from __future__ import annotations

import base64
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Any

import httpx
import pytest

from scooter_broker_lib.forge import find_forge_hosts
from scooter_broker_lib.mcp import ToolContext
from scooter_broker_lib.transports.mcp_tools import McpTools
from scooter_broker_lib.types import Identity, Provider
from scooter_contrib_atlassian import confluence as tools
from scooter_contrib_atlassian.broker_provider import atlassian
from scooter_contrib_jira.broker_provider import jira

IDENT = Identity(conversation_id="c", namespace="ns", service_account="sa")


@dataclass
class FakeUpstream:
    responses: list[httpx.Response]
    calls: list[dict[str, Any]] = field(default_factory=list)

    async def request(self, method: str, path: str, **kw: Any) -> httpx.Response:
        self.calls.append({"method": method, "path": path, **kw})
        return self.responses.pop(0)


class NoLinks:
    async def list(self) -> list:
        return []


def _ctx(*responses: httpx.Response) -> ToolContext:
    return ToolContext(identity=IDENT, provider=Provider(name="atlassian", transports=[]),
                       upstream=FakeUpstream(list(responses)), links=NoLinks())


@pytest.fixture
def tokens(tmp_path, monkeypatch):
    for product, tok in {"jira": "jira-pat\n", "confluence": "wiki-pat"}.items():
        (tmp_path / product).mkdir()
        (tmp_path / product / "token").write_text(tok)
    for k in ("ATLASSIAN_CLIENT_ID", "ATLASSIAN_CLIENT_SECRET", "ATLASSIAN_CLOUD_ID", "ATLASSIAN_SITE_URL", "ATLASSIAN_EMAIL"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("ATLASSIAN_AUTH", "token")
    monkeypatch.setenv("ATLASSIAN_TOKENS_DIR", str(tmp_path))
    monkeypatch.setenv("ATLASSIAN_PRODUCTS", "jira confluence")
    return monkeypatch


@pytest.fixture
def dc(tokens):
    tokens.setenv("ATLASSIAN_JIRA_SITE_URL", "https://jira.corp.example.com/")
    tokens.setenv("ATLASSIAN_JIRA_FLAVOR", "dc")
    tokens.setenv("ATLASSIAN_CONFLUENCE_SITE_URL", "https://corp.example.com/confluence")
    tokens.setenv("ATLASSIAN_CONFLUENCE_FLAVOR", "dc")
    return tokens


@pytest.fixture
def cloud(tokens):
    tokens.setenv("ATLASSIAN_EMAIL", "me@acme.com")
    for p in ("JIRA", "CONFLUENCE"):
        tokens.setenv(f"ATLASSIAN_{p}_SITE_URL", "https://acme.atlassian.net")
        tokens.setenv(f"ATLASSIAN_{p}_FLAVOR", "cloud")
    return tokens


def _req(host: str):
    return SimpleNamespace(host=host)


async def _auth(source, host: str | None) -> str:
    cred = await source.get(IDENT, _req(host) if host else None)
    r = httpx.Request("GET", f"https://{host or 'x'}/")
    cred.inject(r)
    return r.headers.get("authorization", "")


async def test_dc_intercepts_each_site_with_its_own_bearer_pat(dc):
    p = atlassian()
    assert p.enabled
    hosts = {h.host: h.api_prefixes for h in find_forge_hosts(p).hosts}
    assert hosts == {"jira.corp.example.com": ("/rest/",), "corp.example.com": ("/confluence/rest/",)}
    assert await _auth(p.credential, "jira.corp.example.com") == "Bearer jira-pat"
    assert await _auth(p.credential, "corp.example.com") == "Bearer wiki-pat"
    # A host it doesn't serve never gets either token; a tool call off the forge path is Confluence's.
    assert await _auth(p.credential, "evil.example.com") == ""
    assert await _auth(p.credential, None) == "Bearer wiki-pat"
    (mcp,) = [t for t in p.transports if isinstance(t, McpTools)]
    assert mcp.upstream == "https://corp.example.com/confluence"


async def test_cloud_shares_one_host_with_basic_email_token(cloud):
    p = atlassian()
    (h,) = find_forge_hosts(p).hosts
    assert (h.host, h.api_prefixes) == ("acme.atlassian.net", ("/rest/", "/wiki/"))
    auth = await _auth(p.credential, "acme.atlassian.net")
    assert auth.startswith("Basic ") and base64.b64decode(auth[6:]).decode() == "me@acme.com:jira-pat"


async def test_a_missing_token_file_sends_no_auth(dc, tmp_path):
    (tmp_path / "jira" / "token").unlink()
    assert await _auth(atlassian().credential, "jira.corp.example.com") == ""


def test_a_product_without_a_site_is_off(dc):
    dc.delenv("ATLASSIAN_CONFLUENCE_SITE_URL")
    p = atlassian()
    assert [h.host for h in find_forge_hosts(p).hosts] == ["jira.corp.example.com"]
    assert not [t for t in p.transports if isinstance(t, McpTools)]


def test_no_sites_disables_the_provider(tokens):
    assert not atlassian().enabled


def test_dc_link_rules_follow_the_context_path(dc):
    rules = find_forge_hosts(atlassian()).link_rules
    assert any(r.matches("POST", "rest/api/2/issue") for r in rules)
    page = [r for r in rules if r.matches("POST", "confluence/rest/api/content")]
    assert page and not any(r.matches("POST", "wiki/api/v2/pages") for r in rules)
    link = page[0].extract({"type": "page", "title": "T", "_links": {"webui": "/display/ENG/T"}})
    assert link.url == "https://corp.example.com/confluence/display/ENG/T"


async def test_jira_tools_call_the_site_with_its_token(dc):
    p = jira()
    assert p.enabled
    (t,) = p.transports
    assert t.upstream == "https://jira.corp.example.com"
    assert await _auth(p.credential, None) == "Bearer jira-pat"


def test_jira_tools_off_without_a_site(tokens):
    assert not jira().enabled


# --- the Confluence tools on Data Center: v1 at the site root ---

async def test_dc_get_reads_v1_content(dc):
    ctx = _ctx(httpx.Response(200, json={
        "id": "42", "title": "Runbook", "version": {"number": 3},
        "body": {"storage": {"value": "<p>hi</p>"}}, "_links": {"webui": "/display/ENG/Runbook"},
    }))
    out = await tools.confluence_get_page("42", ctx=ctx)
    assert ctx.upstream.calls[0]["path"] == "rest/api/content/42"
    assert "https://corp.example.com/confluence/display/ENG/Runbook" in out.text


async def test_dc_create_posts_v1_with_the_space_key_and_parent(dc, monkeypatch):
    async def post_link(*a):
        pass

    monkeypatch.setattr(tools, "post_link", post_link)
    ctx = _ctx(httpx.Response(200, json={"id": "7", "type": "page", "title": "T", "_links": {"webui": "/x"}}))
    await tools.confluence_create_page("ENG", "T", "hi", parent="5", ctx=ctx)
    (call,) = ctx.upstream.calls
    assert (call["method"], call["path"]) == ("POST", "rest/api/content")
    assert call["json"]["space"] == {"key": "ENG"} and call["json"]["ancestors"] == [{"id": "5"}]
    assert call["json"]["body"]["storage"]["representation"] == "storage"


async def test_dc_update_and_comment_use_v1(dc):
    page = httpx.Response(200, json={"id": "42", "title": "R", "version": {"number": 3},
                                     "body": {"storage": {"value": "<p>a</p>"}}, "_links": {}})
    ctx = _ctx(page, httpx.Response(200, json={"_links": {}}))
    await tools.confluence_update_page("42", body="b", ctx=ctx)
    put = ctx.upstream.calls[1]
    assert (put["method"], put["path"], put["json"]["version"]) == ("PUT", "rest/api/content/42", {"number": 4})

    ctx = _ctx(httpx.Response(200, json={}))
    await tools.confluence_comment("hi", page="42", ctx=ctx)
    (call,) = ctx.upstream.calls
    assert call["path"] == "rest/api/content" and call["json"]["container"] == {"id": "42", "type": "page"}


async def test_dc_search_has_no_wiki_prefix(dc):
    ctx = _ctx(httpx.Response(200, json={"results": []}))
    await tools.confluence_search("title ~ x", ctx=ctx)
    assert ctx.upstream.calls[0]["path"] == "rest/api/search"
