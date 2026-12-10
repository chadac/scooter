"""`ask`: the approval it raises, the grant an approval leaves, and who may give it."""

from __future__ import annotations

from dataclasses import replace

import pytest

from scooter_broker_lib.approvals import Approver
from scooter_broker_lib.authz import EntryAuthorizer
from scooter_broker_lib.forge import ForgeRequest
from scooter_broker_lib.permission_asks import PermissionAsks, fga_object
from scooter_broker_lib.permissions import Permissions
from scooter_broker_lib.testing import create_schema, sqlite_config
from scooter_broker_lib.types import Identity
from scooter_schema.broker import Base

IDENT = Identity(conversation_id="c1", namespace="ns", service_account="system:serviceaccount:ns:sandbox-c1")
OWNER = "alice"

DOC = {
    "capabilities": {
        "read": {"match": [{"method": "GET"}]},
        "merge": {"description": "Merge pull requests.", "match": [{"method": "PUT", "path": "/merge"}],
                  "tools": ["merge_tool"]},
        "admin": {"match": [{"method": "DELETE"}]},
    },
    "rules": {
        "read": "allow",
        "merge": {"effect": "ask", "ttl": 600},
        "admin": {"effect": "ask", "approvers": ["role:admins"], "selfApprove": False},
    },
}


class _Owners:
    async def access(self, conversation_id):
        return type("A", (), {"owner": OWNER})()


class _Roles:
    def __init__(self, members: dict[str, set[str]]) -> None:
        self.members = members

    async def has(self, principal: str, role: str) -> bool:
        return principal in self.members.get(role, set())


class _Cards:
    def __init__(self) -> None:
        self.raised: list[dict] = []

    async def raise_(self, conversation_id, contrib, card):
        self.raised.append(card)

    async def withdraw(self, conversation_id, contrib, request_id):
        pass


_ENGINES: list = []


@pytest.fixture(autouse=True)
async def _dispose_engines():
    # aiosqlite's worker threads outlive the loop unless each engine is closed.
    yield
    while _ENGINES:
        await _ENGINES.pop().dispose()


async def _setup(members: dict[str, set[str]] | None = None):
    cards = _Cards()
    authz = EntryAuthorizer(_Roles(members or {}))
    asks = PermissionAsks.build(sqlite_config(), _Owners(), authz, cards)
    _ENGINES.append(asks.approvals._engine)
    await create_schema(asks.approvals, Base)
    perms = replace(Permissions.from_json("gh", DOC), asker=asks)
    await asks.sync_approvers([perms])
    return asks, perms, cards


def req(method: str, path: str, **kw) -> ForgeRequest:
    return ForgeRequest(identity=IDENT, provider="gh", via="http-proxy", method=method, host="h",  # type: ignore[arg-type]
                        path=path, kind="api", **kw)  # type: ignore[arg-type]


async def test_ask_raises_one_card_until_approved_then_allows_for_the_ttl():
    asks, perms, cards = await _setup()
    d = await perms.check(req("PUT", "/merge"))
    assert not d.allowed and d.reason.startswith("ask:") and "gh:merge needs approval for PUT /merge" in d.reason
    # A retry before anyone answers raises no second card.
    again = await perms.check(req("PUT", "/merge"))
    assert again.reason.split()[0] == d.reason.split()[0] and len(cards.raised) == 1
    assert "Merge pull requests" in cards.raised[0]["message"] and "for 10m" in cards.raised[0]["message"]
    request_id = d.reason.split()[0][len("ask:"):]
    answer = await asks.approvals.answer(request_id, "approve", Approver(id=OWNER))
    assert answer["status"] == "approve" and "Retry PUT /merge" in answer["agent_message"]
    assert (await perms.check(req("PUT", "/merge"))).allowed
    # The grant is per conversation.
    other = replace(req("PUT", "/merge"), identity=replace(IDENT, conversation_id="c2"))
    assert not (await perms.check(other)).allowed


async def test_an_approval_expires_with_its_ttl(monkeypatch):
    asks, perms, _ = await _setup()
    d = await perms.check(req("PUT", "/merge"))
    await asks.approvals.answer(d.reason.split()[0][len("ask:"):], "approve", Approver(id=OWNER))
    import scooter_broker_lib.permission_asks as mod

    real = mod.time.time
    monkeypatch.setattr(mod.time, "time", lambda: real() + 601)
    assert not (await perms.check(req("PUT", "/merge"))).allowed


async def test_with_no_approvers_the_owner_approves():
    asks, perms, _ = await _setup()
    d = await perms.check(req("PUT", "/merge"))
    pending = (await asks.approvals.pending(conversation_id="c1"))[0]
    assert pending.id in d.reason
    assert await asks.may_approve(pending, Approver(id=OWNER))
    assert not await asks.may_approve(pending, Approver(id="mallory"))


async def test_listed_approvers_are_checked_and_self_approval_can_be_off():
    asks, perms, _ = await _setup({"admins": {"bob@x", OWNER}})
    await perms.check(req("DELETE", "/repo"))
    pending = (await asks.approvals.pending(conversation_id="c1"))[0]
    assert pending.payload.capability == "admin"
    assert await asks.may_approve(pending, Approver(id="bob", email="bob@x"))
    assert not await asks.may_approve(pending, Approver(id="carol", email="carol@x"))
    # The owner is an admin, but selfApprove = false.
    assert not await asks.may_approve(pending, Approver(id=OWNER, email=OWNER))
    assert await asks.authorizer.read(relation="approver", object_type="permission") == [
        ("role:admins#member", "approver", fga_object("gh", "admin")),
    ]


async def test_a_tool_bound_to_an_ask_capability_asks_too():
    _, perms, cards = await _setup()
    assert perms.tool_effect("merge_tool").effect == "ask"
    d = await perms.check_tool("merge_tool", IDENT)
    assert d.reason.startswith("ask:") and "the merge_tool tool" in d.reason and len(cards.raised) == 1


async def test_without_an_asker_ask_is_denied():
    perms = Permissions.from_json("gh", DOC)
    d = await perms.check(req("PUT", "/merge"))
    assert not d.allowed and d.reason.endswith("but approvals are not configured")


async def test_deny_beats_ask_and_ask_beats_allow():
    perms = Permissions.from_json("gh", {
        "capabilities": {"a": {"match": [{"method": "PUT"}]}, "b": {"match": [{"path": "/x"}]},
                         "c": {"match": [{"path": "/x"}]}},
        "rules": {"a": "allow", "b": {"effect": "ask"}, "c": "deny"},
    })
    assert perms.effect(req("PUT", "/x")).effect == "deny"
    perms = replace(perms, rules={**perms.rules, "c": perms.rules["a"]})
    out = perms.effect(req("PUT", "/x"))
    assert (out.effect, out.capabilities) == ("ask", ("b",))
