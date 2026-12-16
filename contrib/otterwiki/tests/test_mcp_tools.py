"""The wiki tools: who they act as, and how wiki replies come back."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

import httpx
import pytest

from scooter_broker_lib.mcp import ToolContext
from scooter_broker_lib.owner import ConversationAccess
from scooter_broker_lib.types import Identity, Provider

from scooter_contrib_otterwiki import mcp_tools as wiki

PRIVATE = ConversationAccess(owner="chadac", visibility="private", author_users=("chadac",))
SHARED = ConversationAccess(owner="chadac", visibility="shared", author_users=("chadac",))
TAINTED = ConversationAccess(owner="chadac", visibility="private", author_users=("chadac", None))


@dataclass
class FakeOwners:
    found: ConversationAccess | None

    async def access(self, conversation_id: str) -> ConversationAccess | None:
        return self.found


@dataclass
class FakeUpstream:
    response: httpx.Response
    calls: list[dict[str, Any]] = field(default_factory=list)

    async def request(self, method: str, path: str, **kw: Any) -> httpx.Response:
        self.calls.append({"method": method, "path": path, **kw})
        return self.response


class FakeLinks:
    async def list(self) -> list[dict[str, Any]]:
        return []


def _ctx(access: ConversationAccess | None, status: int = 200, body: Any = None) -> tuple[ToolContext, FakeUpstream]:
    wiki.configure(wiki.Wiki(FakeOwners(access), "x-forwarded-user", "x-forwarded-email", "https://wiki.example"))
    up = FakeUpstream(httpx.Response(status, json=body if body is not None else {}))
    ctx = ToolContext(
        identity=Identity(conversation_id="conv-1", namespace="ns", service_account="sa"),
        provider=Provider(name="otterwiki", transports=[]),
        upstream=up,
        links=FakeLinks(),
    )
    return ctx, up


async def test_read_sends_owner_and_identity_email():
    ctx, up = _ctx(PRIVATE, body={"page": "Designs/Wiki", "revision": "abc", "content": "# hi\n"})
    r = await wiki.wiki_read("Designs/Wiki", ctx=ctx)
    assert not r.is_error and "revision: abc" in r.text and "https://wiki.example/Designs/Wiki" in r.text
    call = up.calls[0]
    assert call["path"] == "pages/Designs/Wiki"
    assert call["headers"]["x-forwarded-user"] == "chadac"
    assert call["headers"]["x-forwarded-email"] == "chad@example.com"
    assert wiki.API_HEADER not in call["headers"]


async def test_write_in_private_conversation_acts_as_the_owner():
    ctx, up = _ctx(PRIVATE, body={"page": "Notes", "revision": "def", "changed": True})
    r = await wiki.wiki_write("Notes", "x", "Add notes", base_revision="abc", ctx=ctx)
    assert not r.is_error and "Saved Notes at revision def" in r.text
    call = up.calls[0]
    assert call["method"] == "PUT" and call["headers"][wiki.API_HEADER] == "1"
    assert call["headers"]["x-forwarded-user"] == "chadac"
    assert call["headers"]["x-forwarded-email"] == "chad@example.com"
    assert call["json"]["base_revision"] == "abc"
    assert call["json"]["message"] == "Add notes\n\nScooter-Conversation: conv-1"


@pytest.mark.parametrize("access", [SHARED, TAINTED])
async def test_write_elsewhere_acts_as_the_bot_crediting_the_owner(access):
    ctx, up = _ctx(access, body={"page": "Notes", "revision": "def", "changed": True})
    r = await wiki.wiki_write("Notes", "x", "Add notes", ctx=ctx)
    assert not r.is_error
    call = up.calls[0]
    assert call["headers"]["x-forwarded-user"] == "scooter"
    assert call["headers"]["x-forwarded-email"] == "bot@example.com"
    assert call["json"]["message"] == (
        "Add notes\n\nScooter-Conversation: conv-1\nCo-authored-by: Chad <chad@example.com>"
    )


async def test_rename_and_delete_elsewhere_credit_the_owner_too():
    ctx, up = _ctx(SHARED, body={"page": "B", "revision": "r"})
    await wiki.wiki_rename("A", "B", ctx=ctx)
    await wiki.wiki_delete("B", "gone", ctx=ctx)
    assert all(c["json"]["message"].endswith("\nCo-authored-by: Chad <chad@example.com>") for c in up.calls)


async def test_write_without_an_owner_is_refused():
    ctx, up = _ctx(None)
    r = await wiki.wiki_write("Notes", "x", "msg", ctx=ctx)
    assert r.is_error and "no known owner" in r.text and up.calls == []


async def test_write_elsewhere_needs_a_bot_identity(no_bot):
    ctx, up = _ctx(SHARED)
    r = await wiki.wiki_write("Notes", "x", "msg", ctx=ctx)
    assert r.is_error and "bot" in r.text and up.calls == []


async def test_owners_write_needs_their_commit_identity():
    ctx, up = _ctx(ConversationAccess(owner="dana", visibility="private", author_users=("dana",)))
    r = await wiki.wiki_write("Notes", "x", "msg", ctx=ctx)
    assert r.is_error and "commit_identity_get" in r.text and up.calls == []


async def test_read_without_identity_uses_placeholder_email():
    ctx, up = _ctx(ConversationAccess(owner="dana", visibility="private", author_users=("dana",)), body={"pages": []})
    await wiki.wiki_list(ctx=ctx)
    assert up.calls[0]["headers"]["x-forwarded-email"] == "dana@users.scooter.invalid"


async def test_wiki_403_names_the_wiki_user():
    ctx, _ = _ctx(SHARED, status=403, body={"error": "Forbidden"})
    r = await wiki.wiki_write("Notes", "x", "msg", ctx=ctx)
    assert r.is_error and "scooter lacks the role" in r.text


async def test_conflict_passes_the_wiki_detail_through():
    ctx, _ = _ctx(PRIVATE, status=409, body={"error": "Conflict", "detail": "Notes changed since abc; now at def"})
    r = await wiki.wiki_write("Notes", "x", "msg", base_revision="abc", ctx=ctx)
    assert r.is_error and "now at def" in r.text


async def test_page_paths_are_quoted():
    ctx, up = _ctx(SHARED, body={"history": []})
    await wiki.wiki_history("/Designs/Wiki sync/", ctx=ctx)
    assert up.calls[0]["path"] == "pages/Designs/Wiki%20sync/history"
