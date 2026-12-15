"""`/otterwiki/*`: what it carries, as whom, and which requests ask first."""

from __future__ import annotations

from dataclasses import replace

import httpx
import pytest
from fastapi import FastAPI

from scooter_broker_lib import commit_identity
from scooter_broker_lib.commit_identity import Person
from scooter_broker_lib.owner import ConversationAccess
from scooter_broker_lib.permissions import Permissions
from scooter_broker_lib.types import Identity, Provider

from scooter_contrib_otterwiki.acting import API_HEADER, Wiki
from scooter_contrib_otterwiki.wiki_proxy import WikiProxy

PRIVATE = ConversationAccess(owner="chadac", visibility="private", author_users=("chadac",))
SHARED = ConversationAccess(owner="chadac", visibility="shared", author_users=("chadac",))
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
    "rules": {"read": "allow", "write": "allow", "rename": "ask", "delete": "ask", "push": "ask"},
}


class FakeOwners:
    def __init__(self, found: ConversationAccess | None) -> None:
        self.found = found

    async def access(self, conversation_id: str) -> ConversationAccess | None:
        return self.found


@pytest.fixture(autouse=True)
def identity_of_chad():
    async def chosen(user: str) -> Person | None:
        return Person("Chad", "chad@example.com") if user == "chadac" else None

    commit_identity.provide_chosen(chosen)
    yield
    commit_identity.provide_chosen(None)


class Wiki401:
    """Answers like Otter Wiki: 401 with a basic-auth challenge, else 200."""

    def __init__(self, status: int = 200) -> None:
        self.status = status
        self.seen: list[httpx.Request] = []

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        self.seen.append(request)
        headers = {"www-authenticate": 'Basic realm="Login Required"'} if self.status == 401 else {}
        return httpx.Response(self.status, content=b"ok", headers={**headers, "set-cookie": "session=owner"})


def _client(access: ConversationAccess | None, wiki: Wiki401) -> httpx.AsyncClient:
    owners = FakeOwners(access)
    proxy = WikiProxy(
        upstream="http://otterwiki.wiki.svc:8080",
        wiki=Wiki(owners, "x-forwarded-user", "x-forwarded-email"),
        transport=httpx.MockTransport(wiki),
    )
    provider = Provider(name="otterwiki", transports=[proxy])
    provider.forge_policy = replace(Permissions.from_json("otterwiki", POLICY), owners=owners)

    async def authed() -> Identity:
        return Identity(conversation_id="conv-1", namespace="ns", service_account="sa")

    app = FastAPI()
    app.include_router(proxy.routes(provider, authed=authed), prefix="/otterwiki")
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://broker")


async def test_read_carries_the_owner_and_drops_forged_identity():
    wiki = Wiki401()
    async with _client(SHARED, wiki) as c:
        r = await c.get(f"/otterwiki{API}/pages/Home", headers={
            "X-Forwarded-User": "admin", "x-forwarded-email": "a@b", API_HEADER: "1", "Cookie": "s=1",
        })
    assert r.status_code == 200 and "set-cookie" not in r.headers
    sent = wiki.seen[0].headers
    assert sent["x-forwarded-user"] == "chadac" and sent["x-forwarded-email"] == "chad@example.com"
    assert API_HEADER.lower() not in sent and "cookie" not in sent


async def test_page_write_in_the_owners_private_conversation():
    wiki = Wiki401()
    async with _client(PRIVATE, wiki) as c:
        r = await c.put(f"/otterwiki{API}/pages/Designs/X", json={"content": "x"})
    assert r.status_code == 200 and wiki.seen[0].headers[API_HEADER] == "1"


async def test_page_write_refused_in_a_shared_conversation():
    wiki = Wiki401()
    async with _client(SHARED, wiki) as c:
        r = await c.put(f"/otterwiki{API}/pages/Designs/X", json={"content": "x"})
    assert r.status_code == 403 and "private conversation" in r.json()["message"]
    assert wiki.seen == []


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
async def test_push_rename_and_delete_ask_first(method, path):
    wiki = Wiki401()
    async with _client(PRIVATE, wiki) as c:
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
