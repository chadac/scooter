"""`/otterwiki/*`: what it carries, as whom, and which requests ask first."""

from __future__ import annotations

import json
from dataclasses import replace

import httpx
import pytest
from fastapi import FastAPI

from scooter_broker_lib.owner import ConversationAccess
from scooter_broker_lib.permissions import Permissions
from scooter_broker_lib.types import Identity, Provider

from scooter_contrib_otterwiki.acting import API_HEADER, Wiki
from scooter_contrib_otterwiki.wiki_proxy import WikiProxy

PRIVATE = ConversationAccess(owner="chadac", visibility="private", author_users=("chadac",))
SHARED = ConversationAccess(owner="chadac", visibility="shared", author_users=("chadac",))
TAINTED = ConversationAccess(owner="chadac", visibility="private", author_users=("chadac", None))
API = "/-/api/v1"
# As contrib.nix renders them.
POLICY = {
    "capabilities": {
        "read": {"tools": ["wiki_read"], "match": [
            {"method": "GET", "path": f"{API}/**"},
            {"kind": "git", "method": "GET"},
            {"kind": "git", "git": {"service": "upload-pack"}},
        ]},
        "write": {"tools": ["wiki_write"], "match": [{"method": "PUT", "path": f"{API}/pages/**"}]},
        "rename": {"tools": ["wiki_rename"], "match": [{"method": "POST", "path": f"{API}/pages/**/rename"}]},
        "delete": {"tools": ["wiki_delete"], "match": [{"method": "DELETE", "path": f"{API}/pages/**"}]},
        "push": {"match": [{"kind": "git", "method": "POST", "git": {"service": "receive-pack"}}]},
    },
    "rules": {"read": {"effect": "allow", "requires": []}, "write": "allow", "rename": "ask", "delete": "ask", "push": "ask"},
    "defaultRequires": ["untainted"],
}
# A deployment letting any conversation write: `rules.write = { effect = "allow"; requires = [ ]; }`.
OPEN = {**POLICY, "rules": {**POLICY["rules"], "write": {"effect": "allow", "requires": []}}}


class FakeOwners:
    def __init__(self, found: ConversationAccess | None) -> None:
        self.found = found

    async def access(self, conversation_id: str) -> ConversationAccess | None:
        return self.found


class Wiki401:
    """Answers like Otter Wiki: 401 with a basic-auth challenge, else 200."""

    def __init__(self, status: int = 200) -> None:
        self.status = status
        self.seen: list[httpx.Request] = []

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        self.seen.append(request)
        headers = {"www-authenticate": 'Basic realm="Login Required"'} if self.status == 401 else {}
        return httpx.Response(self.status, content=b"ok", headers={**headers, "set-cookie": "session=owner"})


def _client(access: ConversationAccess | None, wiki: Wiki401, policy: dict = POLICY) -> httpx.AsyncClient:
    owners = FakeOwners(access)
    proxy = WikiProxy(
        upstream="http://otterwiki.wiki.svc:8080",
        wiki=Wiki(owners, "x-forwarded-user", "x-forwarded-email"),
        transport=httpx.MockTransport(wiki),
    )
    provider = Provider(name="otterwiki", transports=[proxy])
    provider.forge_policy = replace(Permissions.from_json("otterwiki", policy), owners=owners)

    async def authed() -> Identity:
        return Identity(conversation_id="conv-1", namespace="ns", service_account="sa")

    app = FastAPI()
    app.include_router(proxy.routes(provider, authed=authed), prefix="/otterwiki")
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://broker")


async def test_read_in_a_shared_conversation_acts_as_the_bot_and_drops_forged_identity():
    wiki = Wiki401()
    async with _client(SHARED, wiki) as c:
        r = await c.get(f"/otterwiki{API}/pages/Home", headers={
            "X-Forwarded-User": "admin", "x-forwarded-email": "a@b", API_HEADER: "1", "Cookie": "s=1",
        })
    assert r.status_code == 200 and "set-cookie" not in r.headers
    sent = wiki.seen[0].headers
    assert sent["x-forwarded-user"] == "scooter" and sent["x-forwarded-email"] == "bot@example.com"
    assert API_HEADER.lower() not in sent and "cookie" not in sent


@pytest.mark.parametrize("policy", [POLICY, OPEN])
async def test_page_write_in_the_owners_private_conversation_acts_as_the_owner(policy):
    wiki = Wiki401()
    async with _client(PRIVATE, wiki, policy) as c:
        r = await c.put(f"/otterwiki{API}/pages/Designs/X", json={"content": "x"})
    sent = wiki.seen[0].headers
    assert r.status_code == 200 and sent[API_HEADER] == "1"
    assert sent["x-forwarded-user"] == "chadac" and sent["x-forwarded-email"] == "chad@example.com"


@pytest.mark.parametrize("access,remedy", [(SHARED, "make_conversation_private"), (TAINTED, "request_untaint")])
async def test_page_write_refused_by_default_outside_the_owners_private_conversation(access, remedy):
    wiki = Wiki401()
    async with _client(access, wiki) as c:
        r = await c.put(f"/otterwiki{API}/pages/Designs/X", json={"content": "x"})
    assert r.status_code == 403 and remedy in r.json()["message"]
    assert wiki.seen == []


@pytest.mark.parametrize("access", [SHARED, TAINTED])
async def test_open_page_write_acts_as_the_bot(access):
    wiki = Wiki401()
    async with _client(access, wiki, OPEN) as c:
        r = await c.put(f"/otterwiki{API}/pages/Designs/X", json={"content": "x", "message": "Add X\n\nScooter-Conversation: c"})
    sent = wiki.seen[0].headers
    assert r.status_code == 200 and sent[API_HEADER] == "1"
    assert sent["x-forwarded-user"] == "scooter" and sent["x-forwarded-email"] == "bot@example.com"
    assert json.loads(wiki.seen[0].content)["message"] == (
        "Add X\n\nScooter-Conversation: c\nCo-authored-by: Chad <chad@example.com>"
    )


async def test_open_page_write_refused_without_a_bot_identity(no_bot):
    wiki = Wiki401()
    async with _client(SHARED, wiki, OPEN) as c:
        r = await c.put(f"/otterwiki{API}/pages/Designs/X", json={"content": "x"})
    assert r.status_code == 403 and "bot" in r.json()["message"] and wiki.seen == []


@pytest.mark.parametrize("method,path", [
    ("GET", "/.git/info/refs?service=git-upload-pack"),
    ("POST", "/.git/git-upload-pack"),
    # A push's discovery step only reads.
    ("GET", "/.git/info/refs?service=git-receive-pack"),
])
async def test_clone_and_pull_run(method, path):
    async with _client(SHARED, Wiki401()) as c:
        r = await c.request(method, f"/otterwiki{path}")
    assert r.status_code == 200


@pytest.mark.parametrize("method,path", [
    ("POST", "/.git/git-receive-pack"),
    ("POST", f"{API}/pages/A/rename"),
    ("DELETE", f"{API}/pages/A"),
])
@pytest.mark.parametrize("policy", [POLICY, OPEN])
async def test_push_rename_and_delete_ask_first(method, path, policy):
    wiki = Wiki401()
    async with _client(PRIVATE, wiki, policy) as c:
        r = await c.request(method, f"/otterwiki{path}")
    # No approvals in this test, so asking ends in a refusal.
    assert r.status_code == 403 and "approval" in r.json()["message"]
    assert wiki.seen == []


@pytest.mark.parametrize("path", ["/-/settings", "/Home/edit", "/.git/config", "/-/api/v2/x"])
async def test_other_wiki_paths_are_not_carried(path):
    wiki = Wiki401()
    async with _client(PRIVATE, wiki) as c:
        r = await c.get(f"/otterwiki{path}")
    assert r.status_code == 404 and wiki.seen == []


async def test_wiki_401_becomes_a_403_naming_the_permission():
    async with _client(SHARED, Wiki401(status=401)) as c:
        r = await c.get("/otterwiki/.git/info/refs?service=git-receive-pack")
    assert r.status_code == 403 and "www-authenticate" not in r.headers
    assert "UPLOAD" in r.json()["message"]
    assert "scooter" in r.json()["message"]



@pytest.mark.parametrize("method,path", [
    ("POST", "/.git/git-receive-pack"),
    ("POST", f"{API}/pages/A/rename"),
    ("DELETE", f"{API}/pages/A"),
])
async def test_open_writes_leave_push_rename_and_delete_to_the_owners_private_conversation(method, path):
    wiki = Wiki401()
    async with _client(SHARED, wiki, OPEN) as c:
        r = await c.request(method, f"/otterwiki{path}")
    assert r.status_code == 403 and "make_conversation_private" in r.json()["message"]
    assert wiki.seen == []
