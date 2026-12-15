"""`ask`: the approval it raises, the grant an approval leaves, and who may give it."""

from __future__ import annotations

import hashlib
from dataclasses import replace

import pytest

from scooter_broker_lib.approvals import Approver
from scooter_broker_lib.authz import EntryAuthorizer
from scooter_broker_lib.forge import ForgeRequest
from scooter_broker_lib.permission_asks import AskError, PermissionAsks, _payload, fga_object
from scooter_broker_lib.permission_grants import PermissionGrantSource, covers
from scooter_broker_lib.permissions import AskHooks, Permissions, Rule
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
    assert "Merge pull requests" in cards.raised[0]["message"] and "for up to 10m" in cards.raised[0]["message"]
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
    import scooter_broker_lib.permission_grants as mod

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
    assert [n.capability for n in pending.payload.asking] == ["admin"]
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


KUBE = {
    "capabilities": {
        "write": {"description": "Change objects.", "match": [{"method": "PUT", "path": "/ns/{namespace}/**"}]},
        "secret": {"match": [{"method": "GET", "path": "/ns/{namespace}/secrets/{name}"}]},
        "exec": {"match": [{"method": "POST", "path": "/ns/{namespace}/exec"}], "scope": ["argv"]},
    },
    "rules": {"write": {"effect": "ask", "ttl": 3600}, "secret": {"effect": "ask", "ttl": 600},
              "exec": {"effect": "ask", "ttl": 600}},
}


class _Hooks(AskHooks):
    def __init__(self) -> None:
        self.fail = False

    async def scope(self, req, capability, scope):
        if self.fail:
            raise RuntimeError("pod is gone")
        return {**scope, "argv": req.query.split(",")} if capability == "exec" else scope

    def covers(self, capability, key, approved, actual):
        # argv: element by element, "*" any one element.
        if key != "argv":
            return None
        return len(approved) == len(actual) and all(a in ("*", b) for a, b in zip(approved, actual))

    async def detail(self, req, needs):
        return f"diff for {req.path}"


async def _kube(hooks: AskHooks | None = None):
    asks, _, cards = await _setup()
    perms = replace(Permissions.from_json("k8s", KUBE), asker=asks, hooks=hooks)
    asks.perms = {"k8s": perms}
    return asks, perms, cards


def kreq(method: str, path: str, body: bytes = b"", query: str = "") -> ForgeRequest:
    return ForgeRequest(identity=IDENT, provider="k8s", via="forge-proxy", method=method, host="k",  # type: ignore[arg-type]
                        path=path, query=query, kind="api", body_sha256=hashlib.sha256(body).hexdigest())


def _id(d) -> str:
    return d.reason.split()[0][len("ask:"):]


async def test_an_approval_covers_the_scope_the_request_was_at():
    asks, perms, cards = await _kube()
    d = await perms.check(kreq("PUT", "/ns/pay/deploy/x"))
    assert "at namespace = \"pay\"" in cards.raised[0]["message"]
    assert [o["optionId"] for o in cards.raised[0]["options"]] == ["approve-once", "approve", "deny"]
    assert cards.raised[0]["options"][1]["name"] == "Allow for 1h"
    await asks.approvals.answer(_id(d), "approve", Approver(id=OWNER))
    assert (await perms.check(kreq("PUT", "/ns/pay/svc/y"))).allowed
    assert not (await perms.check(kreq("PUT", "/ns/web/svc/y"))).allowed


async def test_allow_once_covers_one_retry_of_the_same_request():
    asks, perms, cards = await _kube()
    d = await perms.check(kreq("PUT", "/ns/pay/deploy/x", b"v1"))
    answer = await asks.approvals.answer(_id(d), "approve-once", Approver(id=OWNER))
    assert "works one time" in answer["agent_message"]
    # Another body is another request.
    assert not (await perms.check(kreq("PUT", "/ns/pay/deploy/x", b"v2"))).allowed
    assert (await perms.check(kreq("PUT", "/ns/pay/deploy/x", b"v1"))).allowed
    assert not (await perms.check(kreq("PUT", "/ns/pay/deploy/x", b"v1"))).allowed


async def test_an_unread_body_offers_no_allow_once():
    _, perms, cards = await _kube()
    await perms.check(replace(kreq("PUT", "/ns/pay/deploy/x"), body_sha256=None))
    assert [o["optionId"] for o in cards.raised[0]["options"]] == ["approve", "deny"]


async def test_one_card_per_request_however_many_capabilities_it_needs():
    asks, _, cards = await _kube()
    perms = Permissions.from_json("k8s", {**KUBE, "capabilities": {
        **KUBE["capabilities"], "secret": {"match": [{"path": "/ns/{namespace}/**"}]}}})
    perms = replace(perms, asker=asks)
    d = await perms.check(kreq("PUT", "/ns/pay/x"))
    assert "k8s:write,secret needs approval" in d.reason and len(cards.raised) == 1
    await perms.check(kreq("PUT", "/ns/pay/x"))
    assert len(cards.raised) == 1
    await asks.approvals.answer(_id(d), "approve", Approver(id=OWNER))
    assert (await perms.check(kreq("PUT", "/ns/pay/x"))).allowed


async def test_the_requests_of_one_tool_call_share_one_card_and_one_allow_once():
    asks, perms, cards = await _kube()
    call = [kreq("PUT", "/ns/pay/deploy/x", b"a"), kreq("PUT", "/ns/web/svc/y", b"b"), kreq("GET", "/ns/web/pods")]
    d = await perms.check_all(call, "k8s_apply")
    assert len(cards.raised) == 1 and "pay" in cards.raised[0]["message"] and "web" in cards.raised[0]["message"]
    await asks.approvals.answer(_id(d), "approve-once", Approver(id=OWNER))
    # Once covers this call as a whole, not one of its requests alone.
    assert not (await perms.check(call[0])).allowed
    assert (await perms.check_all(call, "k8s_apply")).allowed
    assert not (await perms.check_all(call, "k8s_apply")).allowed


async def test_any_denied_request_denies_the_whole_call():
    _, perms, cards = await _kube()
    perms = replace(perms, rules={**perms.rules, "secret": Rule("deny")})
    d = await perms.check_all([kreq("PUT", "/ns/pay/deploy/x"), kreq("GET", "/ns/pay/secrets/db")], "k8s_apply")
    assert not d.allowed and "k8s:secret is denied" in d.reason and not cards.raised


async def test_asking_ahead_takes_globs_and_is_capped_at_the_ttl():
    asks, perms, cards = await _kube()
    with pytest.raises(AskError, match="scoped by"):
        await asks.request(IDENT, "k8s", "secret", {"namespace": "pay"}, 5, "debug")
    with pytest.raises(AskError, match="from 1 to 10"):
        await asks.request(IDENT, "k8s", "secret", {"namespace": "pay", "name": "db-*"}, 11, "debug")
    with pytest.raises(AskError, match="not a capability"):
        await asks.request(IDENT, "k8s", "nope", {}, 5, "debug")
    req_ = await asks.request(IDENT, "k8s", "secret", {"namespace": "pay", "name": ["db-*", "redis"]}, 5, "debug")
    # The same ask again finds the pending card.
    assert (await asks.request(IDENT, "k8s", "secret", {"namespace": "pay", "name": ["db-*", "redis"]}, 5, "x")).id == req_.id
    assert "Why: debug" in cards.raised[0]["message"] and "Allow for 5m" in str(cards.raised[0]["options"])
    await asks.approvals.answer(req_.id, "approve", Approver(id=OWNER))
    assert (await perms.check(kreq("GET", "/ns/pay/secrets/db-main"))).allowed
    assert (await perms.check(kreq("GET", "/ns/pay/secrets/redis"))).allowed
    assert not (await perms.check(kreq("GET", "/ns/pay/secrets/api-key"))).allowed
    [g] = await asks.store.live("c1", "k8s")
    assert g.expires_at - g.created_at == 300_000


async def test_asking_ahead_for_an_allowed_or_denied_capability_is_refused():
    asks, perms, _ = await _kube()
    asks.perms["k8s"] = replace(perms, rules={**perms.rules, "write": Rule("allow"), "secret": Rule("deny")})
    with pytest.raises(AskError, match="already allowed"):
        await asks.request(IDENT, "k8s", "write", {"namespace": "*"}, 5, "")
    with pytest.raises(AskError, match="denied"):
        await asks.request(IDENT, "k8s", "secret", {"namespace": "*", "name": "*"}, 5, "")


async def test_hooks_add_scope_match_it_and_describe_the_card():
    hooks = _Hooks()
    asks, perms, cards = await _kube(hooks)
    d = await perms.check(kreq("POST", "/ns/pay/exec", query="psql,-c,select"))
    assert "diff for /ns/pay/exec" in cards.raised[0]["message"]
    assert '"argv" = ["psql", "-c", "select"]' not in cards.raised[0]["message"]
    assert 'argv = ["psql", "-c", "select"]' in cards.raised[0]["message"]
    await asks.approvals.answer(_id(d), "deny", Approver(id=OWNER))
    ahead = await asks.request(IDENT, "k8s", "exec", {"namespace": "pay", "argv": ["psql", "-c", "*"]}, 5, "")
    await asks.approvals.answer(ahead.id, "approve", Approver(id=OWNER))
    assert (await perms.check(kreq("POST", "/ns/pay/exec", query="psql,-c,anything"))).allowed
    assert not (await perms.check(kreq("POST", "/ns/pay/exec", query="sh,-c,anything"))).allowed
    hooks.fail = True
    d = await perms.check(kreq("POST", "/ns/pay/exec", query="psql,-c,anything"))
    assert not d.allowed and "pod is gone" in d.reason


async def test_grants_extend_no_further_than_the_ttl_and_can_be_revoked_and_revived():
    asks, perms, _ = await _kube()
    d = await perms.check(kreq("GET", "/ns/pay/secrets/db"))
    await asks.approvals.answer(_id(d), "approve", Approver(id=OWNER))
    source = PermissionGrantSource(asks.store, asks.approvals, asks.perms)
    [view] = await source.list("c1")
    assert view.status == "active" and 'name = "db", namespace = "pay"' in view.scope
    assert [v.verb for v in view.verbs] == ["extend", "revoke"] and view.verbs[0].presets_minutes == [10]
    assert not await source.may_act(view, "revoke", Approver(id="mallory"))
    extended = (await source.act(view, "extend", Approver(id=OWNER), 10)).grant
    assert extended.expires_at <= view.granted_at + 600_000 + 5_000
    revoked = (await source.act(view, "revoke", Approver(id=OWNER), None)).grant
    assert revoked.status == "revoked" and not (await perms.check(kreq("GET", "/ns/pay/secrets/db"))).allowed
    revived = (await source.act(revoked, "revive", Approver(id=OWNER), 5)).grant
    assert revived.parent_id == view.id and (await perms.check(kreq("GET", "/ns/pay/secrets/db"))).allowed


async def test_a_card_stored_before_scopes_still_loads():
    old = _payload(provider="gh", capability="merge", description="", what="PUT /merge", ttl=600,
                   approvers=["role:a"], self_approve=False)
    assert old.asking[0].approvers == ["role:a"] and not old.asking[0].self_approve and old.once is None


async def test_asking_ahead_is_refused_where_the_rule_could_never_hold():
    from scooter_broker_lib.owner import OwnerResolver

    async def shared(_cid):
        return {"owner": OWNER, "visibility": "shared", "authors": [{"user": OWNER}]}
    asks, perms, cards = await _kube()
    doc = {**KUBE, "rules": {**KUBE["rules"], "write": {"effect": "ask", "ttl": 3600, "requires": ["private"]}}}
    asks.perms = {"k8s": replace(Permissions.from_json("k8s", doc), asker=asks, owners=OwnerResolver(shared))}
    with pytest.raises(AskError, match="make_conversation_private"):
        await asks.request(IDENT, "k8s", "write", {"namespace": "pay"}, 5, "deploy")
    assert not cards.raised


def test_an_approval_scope_ignores_case():
    assert covers(None, "repo.write", {"repo": "acme/x"}, {"repo": "ACME/X"})
    assert not covers(None, "repo.write", {"repo": "acme/x"}, {"repo": "acme/y"})


async def test_asking_ahead_keeps_the_task_summary_for_approvers():
    asks, _, _ = await _kube()
    req_ = await asks.request(IDENT, "k8s", "secret", {"namespace": "pay", "name": "db-*"}, 5, "debug",
                              summary="Rotating the payments DB password.")
    assert (await asks.approvals.get(req_.id)).summary == "Rotating the payments DB password."
