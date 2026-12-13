"""Permissions: classifying requests into capabilities, then strictest-wins over their rules."""

from __future__ import annotations

import hashlib
import threading
from dataclasses import replace

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from scooter_broker_lib.forge import DENY_HEADER, ForgeRequest, GraphQLOperation, RefUpdate, body_params
from scooter_broker_lib.permissions import Permissions, await_permission_files, glob_match
from scooter_broker_lib.transports.http_proxy import HttpProxy
from scooter_broker_lib.types import Identity, Provider

IDENT = Identity(conversation_id="c1", namespace="ns", service_account="system:serviceaccount:ns:sandbox-c1")

SLACK = {
    "read.channels": {"match": [{"method": "GET|POST", "path": "/api/conversations.{history,replies}"}]},
    "read.dms": {"match": [{"path": "/api/conversations.{history,replies}", "params": {"channel": ["D*", "G*"]}}]},
    "post": {"match": [{"method": "POST", "path": "/api/chat.{postMessage,update}"}]},
    "post.as-other": {"match": [{"method": "POST", "path": "/api/chat.postMessage", "params": {"username": "*"}}]},
}
STANDARD = {"read.channels": "allow", "post": "allow", "read.dms": "deny", "post.as-other": "deny"}


def perms(rules: dict | None = None, unclassified: str = "allow", caps: dict = SLACK) -> Permissions:
    return Permissions.from_json("slack", {"capabilities": caps, "rules": rules or {}, "unclassified": unclassified})


def req(method: str, path: str, query: str = "", *, via: str = "http-proxy", kind: str = "api", **kw) -> ForgeRequest:
    return ForgeRequest(identity=IDENT, provider="slack", via=via, method=method, host="slack.com",  # type: ignore[arg-type]
                        path=path, query=query, kind=kind, **kw)  # type: ignore[arg-type]


@pytest.mark.parametrize(("pattern", "value", "want"), [
    ("/repos/*", "/repos/a", True),
    ("/repos/*", "/repos/a/b", False),
    ("/repos/**", "/repos/a/b", True),
    ("/api/chat.{postMessage,update}", "/api/chat.update", True),
    ("/api/chat.{postMessage,update}", "/api/chat.delete", False),
    ("/a?c", "/abc", True),
    ("/a.c", "/abc", False),
])
def test_globs(pattern, value, want):
    assert glob_match(pattern, value) is want


async def test_a_dm_read_matches_both_capabilities_and_the_strictest_wins():
    p = perms(STANDARD)
    dm = req("GET", "/api/conversations.history", "channel=D123")
    assert p.classify(dm) == ["read.channels", "read.dms"]
    d = await p.check(dm)
    assert not d.allowed and d.reason == "slack:read.dms is denied (contribs.slack.permissions)"
    assert (await p.check(req("GET", "/api/conversations.history", "channel=C123"))).allowed


async def test_params_match_the_query():
    p = perms(STANDARD)
    assert not (await p.check(req("POST", "/api/chat.postMessage", "username=ceo"))).allowed
    assert (await p.check(req("POST", "/api/chat.postMessage", "channel=C1"))).allowed


async def test_params_match_a_form_or_json_body():
    p = perms(STANDARD)
    form = body_params("application/x-www-form-urlencoded", b"channel=D123&limit=5")
    assert not (await p.check(req("POST", "/api/conversations.history", body_params=form))).allowed
    as_json = body_params("application/json; charset=utf-8", b'{"channel": "C1", "username": "ceo"}')
    d = await p.check(req("POST", "/api/chat.postMessage", body_params=as_json))
    assert d.reason == "slack:post.as-other is denied (contribs.slack.permissions)"


@pytest.mark.parametrize(("query", "params"), [
    # Which channel the upstream reads is unknown.
    ("channel=C1", {"channel": ("D1",)}),
    ("channel=C1&channel=D1", {}),
    ("", None),
])
async def test_parameters_a_matcher_cannot_read_are_ambiguous(query, params):
    d = await perms(STANDARD).check(req("POST", "/api/conversations.history", query, body_params=params))
    assert not d.allowed and "is ambiguous" in d.reason


async def test_an_unread_body_only_matters_to_a_params_matcher():
    # chat.delete is matched by no params matcher, so its unreadable body is fine.
    assert (await perms(STANDARD).check(req("POST", "/api/chat.delete", body_params=None))).allowed


def test_body_params_reads_only_form_and_json_objects():
    assert body_params("application/json", b'{"n": 1, "ok": true, "to": ["a", "b"]}') == {
        "n": ("1",), "ok": ("true",), "to": ("a", "b")}
    assert body_params("", b"") == {}
    assert body_params("multipart/form-data; boundary=x", b"--x") is None
    assert body_params("application/json", b"[1]") is None
    assert body_params("application/x-www-form-urlencoded", b"\xff") is None


async def test_unclassified_decides_requests_matching_nothing():
    assert (await perms().check(req("GET", "/api/users.list"))).allowed
    d = await perms(unclassified="deny").check(req("GET", "/api/users.list"))
    assert d.reason == ("slack: GET /api/users.list matches no capability, "
                        "and unclassified requests are denied (contribs.slack.permissions)")


async def test_a_capability_without_a_rule_counts_as_unclassified():
    p = perms({"read.channels": "allow"}, "deny")
    assert not (await p.check(req("POST", "/api/chat.update"))).allowed


async def test_via_limits_where_an_allow_holds():
    p = perms({"post": {"effect": "allow", "via": ["mcp"]}}, "deny")
    d = await p.check(req("POST", "/api/chat.update"))
    assert not d.allowed and "allowed only via mcp, not http-proxy" in d.reason
    assert (await p.check(req("POST", "/api/chat.update", via="mcp"))).allowed


async def test_an_ambiguous_path_is_denied_even_when_unclassified_allows():
    d = await perms().check(req("POST", "/api%2fchat.postMessage"))
    assert not d.allowed and "is ambiguous" in d.reason


FORGE = {
    "repo.read": {"match": [{"kind": "git", "git": {"service": "upload-pack"}}, {"method": "GET", "path": "/repos/**"}]},
    "repo.push": {"match": [{"kind": "git", "git": {"service": "receive-pack"}}]},
    "repo.push.release": {"match": [{"kind": "git", "git": {"service": "receive-pack", "ref": "refs/heads/release/*"}}]},
    "infra.write": {"match": [{"method": "POST|PATCH|PUT|DELETE", "repo": "acme/terraform-*"}]},
    "pr.create": {"match": [{"graphql": {"type": "mutation", "field": "createPullRequest"}}]},
}


async def test_forge_fields():
    p = perms({"repo.read": "allow", "repo.push": "allow"}, "deny", FORGE)
    push = dict(kind="git", git_service="git-receive-pack")
    feature = RefUpdate("0" * 40, "a" * 40, "refs/heads/feature")
    release = RefUpdate("b" * 40, "a" * 40, "refs/heads/release/1.2")
    assert (await p.check(req("POST", "/acme/x.git/git-receive-pack", **push, ref_updates=(feature,)))).allowed
    d = await p.check(req("POST", "/acme/x.git/git-receive-pack", **push, ref_updates=(feature, release)))
    assert d.reason.startswith("slack:repo.push.release is denied")
    assert not (await p.check(req("PATCH", "/repos/acme/terraform-aws", repo="acme/terraform-aws"))).allowed
    assert (await p.check(req("GET", "/repos/acme/terraform-aws", repo="acme/terraform-aws"))).allowed
    gql = req("POST", "/graphql", graphql=(GraphQLOperation("mutation", None, ("createPullRequest",)),))
    assert p.classify(gql) == ["pr.create"]
    assert p.classify(req("POST", "/graphql", graphql=(GraphQLOperation("query", None, ("repository",)),))) == []


@pytest.mark.parametrize(("bad", "msg"), [
    ({"capabilities": {"x": {"match": [{"body": {}}]}}}, "unknown match field"),
    ({"capabilities": {"x": {"match": [{"git": {"service": "push"}}]}}}, "git.service"),
    ({"capabilities": {"x": {"match": [{"path": "/{a"}]}}}, "unbalanced"),
    ({"rules": {"x": "allow"}}, "unknown capabilities"),
    ({"capabilities": {"x": {}}, "rules": {"x": "maybe"}}, "effect must be"),
    ({"capabilities": {"x": {}}, "rules": {"x": {"effect": "allow", "ttl": 60}}}, "are for ask"),
    ({"capabilities": {"x": {}}, "rules": {"x": {"effect": "ask", "ttl": 0}}}, "ttl must be"),
    ({"capabilities": {"x": {}}, "rules": {"x": {"effect": "allow", "via": ["ssh"]}}}, "via must"),
    ({"unclassified": "ask"}, "unclassified must be"),
    ({"capabilities": {"x": {}}, "rules": {"x": {"effect": "allow", "priority": "10"}}}, "priority must be an integer"),
])
def test_bad_documents_fail_to_load(bad, msg):
    with pytest.raises(ValueError, match=msg):
        Permissions.from_json("p", bad)


def test_the_http_proxy_returns_403_naming_the_capability(monkeypatch):
    seen = []

    def handler(r: httpx.Request) -> httpx.Response:
        seen.append(r.url.path)
        return httpx.Response(200, json={"ok": True})

    real = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler), **kw))
    proxy = HttpProxy(upstream="https://slack.com")
    provider = Provider(name="slack", credential=None, transports=[proxy], forge_policy=perms({"post": "deny"}))
    app = FastAPI()
    app.include_router(proxy.routes(provider, lambda: IDENT), prefix="/slack")
    client = TestClient(app)

    r = client.post("/slack/api/chat.postMessage")
    assert r.status_code == 403
    assert r.headers[DENY_HEADER] == "slack:post is denied (contribs.slack.permissions)"
    assert client.get("/slack/api/conversations.list").status_code == 200
    assert seen == ["/api/conversations.list"]


TOOLS = {**SLACK, "post": {**SLACK["post"], "tools": ["slack_respond"]}, "search": {"tools": ["slack_search"]}}


async def test_a_tool_is_checked_by_the_capabilities_it_is_bound_to():
    p = perms({"post": {"effect": "allow", "via": ["mcp"]}, "search": "deny"}, unclassified="deny", caps=TOOLS)
    assert (await p.check_tool("slack_respond", IDENT)).allowed
    assert (await p.check_tool("slack_search", IDENT)).reason == "slack:search is denied (contribs.slack.permissions)"
    # Unbound tools run; the requests they make are still checked.
    assert (await p.check_tool("slack_react", IDENT)).allowed
    # A tool's requests count as its bound capability.
    assert (await p.check(req("GET", "/api/search.messages", via="mcp", tool="slack_search"))).reason.startswith(
        "slack:search is denied")
    assert (await p.check(req("POST", "/api/reactions.add", via="mcp", tool="slack_respond"))).allowed
    assert not (await p.check(req("POST", "/api/reactions.add", via="mcp", tool="slack_react"))).allowed


WRITES = {
    "write": {"match": [{"method": "POST", "path": "/api/**"}]},
    "post": {"match": [{"method": "POST", "path": "/api/chat.postMessage"}], "tools": ["slack_respond"]},
}


async def test_a_matching_capability_outranks_the_broad_ones_below_it():
    p = perms({"write": "ask", "post": {"effect": "allow", "priority": 10}}, caps=WRITES)
    o = p.effect(req("POST", "/api/chat.postMessage"))
    assert (o.effect, o.capabilities, o.outranked) == ("allow", ("post",), ("write",))
    assert p.effect(req("POST", "/api/chat.delete")).effect == "ask"


async def test_a_pinned_deny_holds_against_a_lower_carve_out():
    p = perms({"write": {"effect": "deny", "priority": 100}, "post": {"effect": "allow", "priority": 10}}, caps=WRITES)
    assert p.effect(req("POST", "/api/chat.postMessage")).effect == "deny"
    p = perms({"write": {"effect": "deny", "priority": 100}, "post": {"effect": "allow", "priority": 200}}, caps=WRITES)
    assert p.effect(req("POST", "/api/chat.postMessage")).effect == "allow"


async def test_a_tool_binding_alone_outranks_nothing():
    p = perms({"write": "ask", "post": {"effect": "allow", "priority": 10}}, caps=WRITES)
    o = p.effect(req("POST", "/api/reactions.add", via="mcp", tool="slack_respond"))
    assert (o.effect, o.capabilities, o.outranked) == ("ask", ("write",), ())


async def test_an_outranked_via_restriction_no_longer_denies():
    p = perms({"write": {"effect": "allow", "via": ["mcp"]}, "post": {"effect": "allow", "priority": 10}}, caps=WRITES)
    assert p.effect(req("POST", "/api/chat.postMessage")).effect == "allow"
    assert p.effect(req("POST", "/api/chat.delete")).effect == "deny"


def test_the_outcome_with_priorities_doesnt_depend_on_catalog_order():
    caps = {**WRITES, "post.as-other": {"match": [{"method": "POST", "path": "/api/chat.postMessage", "params": {"username": "*"}}]}}
    rules = {"write": "ask", "post": {"effect": "allow", "priority": 10}, "post.as-other": {"effect": "deny", "priority": 100}}
    requests = [req("POST", "/api/chat.postMessage", q) for q in ("channel=C1", "username=ceo")] + [req("POST", "/api/x")]
    seen = set()
    for order in (list(caps), list(reversed(caps)), ["post", "post.as-other", "write"]):
        p = perms(rules, caps={k: caps[k] for k in order})
        seen.add(tuple((o.effect, tuple(sorted(o.capabilities)), tuple(sorted(o.outranked)))
                       for o in map(p.effect, requests)))
    assert seen == {(("allow", ("post",), ("write",)), ("deny", ("post.as-other",), ("post", "write")), ("ask", ("write",), ()))}


def test_attach_combines_permissions_with_the_providers_policy(tmp_path):
    from scooter_broker_lib.forge import AllOf, MethodAllowList
    from scooter_broker_lib.permissions import attach_permissions

    (tmp_path / "slack.json").write_text('{"unclassified": "deny"}')
    (tmp_path / "bad.json").write_text('{"unclassified": "maybe"}')
    legacy = MethodAllowList(frozenset({"GET"}), label="slack")
    out = attach_permissions(
        [Provider(name="slack", transports=[], forge_policy=legacy), Provider(name="bad", transports=[]),
         Provider(name="files", transports=[])],
        str(tmp_path), ["slack", "bad", "gone"],
    )
    # An unloadable document drops the provider, never unrestricts it.
    assert [p.name for p in out] == ["slack", "files"]
    slack, files = out
    assert isinstance(slack.forge_policy, AllOf) and slack.forge_policy.policies[0] is legacy
    assert slack.permissions is slack.forge_policy.policies[1]
    assert files.permissions is None and files.forge_policy is None


async def test_all_of_takes_the_first_denial():
    from scooter_broker_lib.forge import AllOf, MethodAllowList

    both = AllOf((MethodAllowList(frozenset({"GET", "POST"}), label="slack"), perms(STANDARD)))
    assert (await both.check(req("GET", "/api/conversations.history", "channel=C1"))).allowed
    assert not (await both.check(req("DELETE", "/api/chat.delete"))).allowed
    assert (await both.check(req("GET", "/api/conversations.history", "channel=D1"))).reason.startswith("slack:read.dms")


REPO_CAPS = {
    "pulls.write": {"match": [{"method": "POST|PATCH", "repoPath": "/pulls{,/**}"}]},
    "admin": {"match": [{"method": "DELETE", "repoPath": ""}]},
    "search": {"match": [{"path": "/search/**"}]},
}


def forge_req(method: str, path: str, repo: str | None, below: str | None) -> ForgeRequest:
    return req(method, path, repo=repo, repo_path=below)


async def test_repo_path_matches_below_the_repo_whatever_its_prefix():
    p = perms({"pulls.write": "deny", "admin": "deny"}, caps=REPO_CAPS)
    for path in ("/repos/o/r/pulls/1", "/api/v3/repos/o/r/pulls/1"):
        assert p.classify(forge_req("PATCH", path, "o/r", "/pulls/1")) == ["pulls.write"]
    assert p.classify(forge_req("DELETE", "/repos/o/r", "o/r", "")) == ["admin"]
    # Outside any repo, a repoPath matcher matches nothing.
    assert p.classify(forge_req("POST", "/search/pulls", None, None)) == ["search"]


async def test_an_encoded_repo_segment_stays_one_segment():
    gitlab = forge_req("POST", "/api/v4/projects/g%2Fp/pulls", "g/p", "/pulls")
    p = perms({"pulls.write": "deny"}, caps=REPO_CAPS)
    assert p.classify(gitlab) == ["pulls.write"]
    # A path matcher sees the id as the one segment GitLab reads.
    p = perms(caps={"one": {"match": [{"path": "/api/v4/projects/*/pulls"}]}})
    assert p.classify(gitlab) == ["one"]
    # Below the repo, an encoded separator is still ambiguous to everyone.
    below = forge_req("POST", "/repos/o/r/pulls%2F1", "o/r", "/pulls%2F1")
    assert "is ambiguous" in (await perms(caps=REPO_CAPS).check(below)).reason


KUBE = {
    "write": {"match": [{"method": "POST|PUT|PATCH|DELETE", "path": "/api/v1/namespaces/{namespace}/**",
                         "exceptParams": {"dryRun": "All"}}]},
    "secret": {"match": [{"method": "GET", "path": "/api/v1/namespaces/{namespace}/secrets/{name}"}]},
    "exec": {"match": [{"path": "/api/v1/namespaces/{namespace}/pods/*/exec"}], "scope": ["argv"]},
}


async def test_a_capture_names_the_scope_a_request_is_at():
    p = perms(caps=KUBE)
    assert p.scopes(req("GET", "/api/v1/namespaces/pay/secrets/db")) == {"secret": {"namespace": "pay", "name": "db"}}
    assert p.scopes(req("DELETE", "/api/v1/namespaces/pay/pods/x")) == {"write": {"namespace": "pay"}}
    assert p.capability("secret").scope == ("name", "namespace")
    # Hook keys come after the captured ones.
    assert p.capability("exec").scope == ("namespace", "argv")


async def test_except_params_takes_a_request_out_of_a_shape_only_when_its_value_is_known():
    p = perms(caps=KUBE)
    path = "/api/v1/namespaces/pay/pods/x"
    assert p.classify(req("PATCH", path, "dryRun=All")) == []
    assert p.classify(req("PATCH", path, "dryRun=None")) == ["write"]
    # Repeated or unread: the stricter reading, still a write.
    assert p.classify(req("PATCH", path, "dryRun=All&dryRun=None")) == ["write"]
    assert p.classify(req("PATCH", path, "dryRun=All", body_params=None)) == ["write"]


async def test_except_path_takes_a_request_out_of_a_shape():
    p = perms(caps={"secret": {"match": [{"path": "/ns/{namespace}/secrets/{name}",
                                          "exceptPath": ["/ns/*/secrets/sh.helm.*", "/ns/kube-*/**"]}]}})
    assert p.classify(req("GET", "/ns/pay/secrets/db")) == ["secret"]
    assert p.classify(req("GET", "/ns/pay/secrets/sh.helm.release.v1.web.v3")) == []
    assert p.classify(req("GET", "/ns/kube-system/secrets/db")) == []


@pytest.mark.parametrize(("caps", "msg"), [
    ({"a": {"match": [{"path": "/{x}/a"}, {"path": "/{y}/b"}]}}, "every matcher must capture the same scope keys"),
    ({"a": {"match": [{"exceptPath": "/{x}"}]}}, "only path, repoPath, repo and params"),
    ({"a": {"match": [{"path": "/{x}/{x}"}]}}, "captures a key twice"),
    ({"a": {"match": [{"path": "/{a,{x}}"}]}}, "can't be inside"),
    ({"a": {"match": [{"params": {"p": ["{x}", "y"]}}]}}, "needs a single glob"),
    ({"a": {"match": [{"git": {"ref": "refs/heads/{x}"}}]}}, "only path, repoPath, repo and params"),
])
def test_bad_captures_fail_to_load(caps, msg):
    with pytest.raises(ValueError, match=msg):
        perms(caps=caps)


def test_a_capture_is_one_segment_and_braces_still_alternate():
    assert glob_match("/a/{x}/b", "/a/q/b")
    assert not glob_match("/a/{x}/b", "/a/q/r/b")
    assert not glob_match("/a/{x}/b", "/a//b")
    assert glob_match("{,/api/v3}/repos", "/api/v3/repos")


def owners(visibility: str = "private", authors: list[str | None] | None = None, *, found: bool = True,
           sealed: object = False):
    """An OwnerResolver over one conversation owned by alice; `sealed` is the view's field, None to omit it."""
    from scooter_broker_lib.owner import OwnerResolver

    async def fetch(_cid: str):
        if not found:
            return None
        return {"owner": "alice", "visibility": visibility,
                "authors": [{"user": u} for u in (["alice"] if authors is None else authors)],
                **({} if sealed is None else {"sealed": sealed})}
    return OwnerResolver(fetch)


def required(rules: dict, conv, *, default: list[str] | None = None) -> Permissions:
    doc = {"capabilities": SLACK, "rules": rules, **({"defaultRequires": default} if default else {})}
    return replace(Permissions.from_json("slack", doc), owners=conv)


@pytest.mark.parametrize(("visibility", "authors", "want"), [
    ("private", ["alice"], True),
    ("shared", ["alice"], False),
    ("private", ["alice", "bob"], False),
    ("private", ["alice", None], False),
])
async def test_untainted_needs_a_private_conversation_only_its_owner_wrote(visibility, authors, want):
    p = required({"post": {"effect": "allow", "requires": ["untainted"]}}, owners(visibility, authors))
    assert (await p.check(req("POST", "/api/chat.postMessage"))).allowed is want


async def test_untainted_implies_private():
    p = required({"post": {"effect": "allow", "requires": ["untainted"]}}, owners())
    assert p.requires("post") == {"private", "untainted"}


async def test_an_unmet_requirement_names_each_remedy():
    p = required({"post": {"effect": "allow", "requires": ["untainted"]}}, owners("shared", ["bob"]))
    d = await p.check(req("POST", "/api/chat.postMessage"))
    assert not d.allowed
    assert "make_conversation_private" in d.reason and "request_untaint" in d.reason


async def test_only_the_failing_condition_is_named():
    p = required({"post": {"effect": "allow", "requires": ["untainted"]}}, owners("private", ["bob"]))
    d = await p.check(req("POST", "/api/chat.postMessage"))
    assert "request_untaint" in d.reason and "make_conversation_private" not in d.reason


SEAL = {"at": 1, "reason": "slack:post"}


@pytest.mark.parametrize(("visibility", "authors", "sealed", "want"), [
    ("private", ["alice"], SEAL, True),
    ("private", ["alice"], False, False),
    # An agent-host that doesn't say counts as unsealed.
    ("private", ["alice"], None, False),
    ("private", ["alice", "bob"], SEAL, False),
])
async def test_sealed_needs_an_untainted_sealed_conversation(visibility, authors, sealed, want):
    p = required({"post": {"effect": "allow", "requires": ["sealed"]}}, owners(visibility, authors, sealed=sealed))
    assert p.requires("post") == {"private", "untainted", "sealed"}
    assert (await p.check(req("POST", "/api/chat.postMessage"))).allowed is want


async def test_sealing_also_makes_private_so_only_its_remedy_is_named():
    p = required({"post": {"effect": "allow", "requires": ["sealed"]}}, owners("shared"))
    d = await p.check(req("POST", "/api/chat.postMessage"))
    assert "seal_conversation" in d.reason and "make_conversation_private" not in d.reason


@pytest.mark.parametrize("conv", [None, owners(found=False)])
async def test_an_unknown_conversation_meets_no_requirement(conv):
    p = required({"post": {"effect": "allow", "requires": ["private"]}}, conv)
    assert not (await p.check(req("POST", "/api/chat.postMessage"))).allowed


async def test_an_ask_is_refused_before_anyone_is_asked():
    class Never:
        async def ask(self, *_a):
            raise AssertionError("asked")
    p = replace(required({"post": {"effect": "ask", "requires": ["private"]}}, owners("shared")), asker=Never())
    assert not (await p.check(req("POST", "/api/chat.postMessage"))).allowed


async def test_a_requirement_holds_on_tools_too():
    caps = {"post": {"tools": ["slack_respond"]}}
    p = replace(Permissions.from_json("slack", {"capabilities": caps, "rules": {"post": {"effect": "allow", "requires": ["private"]}}}),
                owners=owners("shared"))
    assert not (await p.check_tool("slack_respond", IDENT)).allowed
    assert (await replace(p, owners=owners()).check_tool("slack_respond", IDENT)).allowed


async def test_default_requires_covers_rules_without_their_own():
    p = required({"post": {"effect": "allow"}, "read.channels": {"effect": "allow", "requires": []}},
                 owners("shared"), default=["private"])
    assert not (await p.check(req("POST", "/api/chat.postMessage"))).allowed
    assert (await p.check(req("GET", "/api/conversations.history", "channel=C1"))).allowed


async def test_check_capability_applies_the_rule():
    p = required({"read.dms": {"effect": "allow", "requires": ["untainted"]}}, owners("private", ["bob"]))
    assert not (await p.check_capability("read.dms", IDENT, "reading DMs")).allowed
    assert (await replace(p, owners=owners()).check_capability("read.dms", IDENT, "reading DMs")).allowed
    assert not (await p.check_capability("nope", IDENT, "x")).allowed


def test_an_unknown_condition_fails_to_load():
    with pytest.raises(ValueError, match="unknown conditions"):
        Permissions.from_json("slack", {"capabilities": SLACK, "rules": {"post": {"effect": "allow", "requires": ["interactive"]}}})


async def test_an_unread_graphql_body_is_ambiguous_not_unclassified():
    p = perms({"pr.create": "deny"}, "allow", FORGE)
    unread = req("POST", "/graphql", graphql=None, graphql_body=b"{not json")
    assert p.classify(unread) is None
    d = await p.check(unread)
    assert not d.allowed and "GraphQL body" in d.reason
    # A GET's body is never parsed, so it's unread too.
    assert not (await p.check(req("GET", "/graphql", graphql=None, graphql_body=b""))).allowed
    # REST requests carry no GraphQL body and classify as before.
    assert (await p.check(req("GET", "/repos/acme/x", repo="acme/x"))).allowed


async def test_matching_ignores_case():
    p = perms(STANDARD)
    assert p.classify(req("post", "/API/Chat.PostMessage")) == ["post"]
    assert p.classify(req("GET", "/api/conversations.history", "Channel=d123")) == ["read.channels", "read.dms"]
    f = perms({"repo.read": "allow", "repo.push": "allow"}, "deny", FORGE)
    assert not (await f.check(req("PATCH", "/repos/ACME/Terraform-aws", repo="ACME/Terraform-aws"))).allowed
    release = RefUpdate("b" * 40, "a" * 40, "refs/heads/RELEASE/1.2")
    push = req("POST", "/acme/x.git/git-receive-pack", kind="git", git_service="git-receive-pack", ref_updates=(release,))
    assert "repo.push.release" in f.classify(push)
    gql = req("POST", "/graphql", graphql=(GraphQLOperation("mutation", None, ("CreatePullRequest",)),))
    assert f.classify(gql) == ["pr.create"]


async def test_parameters_an_upstream_could_read_differently_are_ambiguous():
    p = perms(STANDARD)
    for query in ("channel=C1&Channel=D1", "channel=C1;channel=D1", "a=1;channel=C1"):
        d = await p.check(req("GET", "/api/conversations.history", query))
        assert not d.allowed and "is ambiguous" in d.reason, query
    # A `;` only matters where a params matcher applies.
    assert (await p.check(req("POST", "/api/chat.update", "a=1;b=2"))).allowed
    assert body_params("application/json", b'{"channel": "D1", "channel": "C1"}') is None
    assert body_params("application/json", b'{"a": {"b": 1, "b": 2}}') is None
    assert body_params("application/x-www-form-urlencoded", b"a=1;channel=C1") is None
    assert body_params("application/json", b'{"channel": "C1"}') == {"channel": ("C1",)}


async def test_empty_segments_are_ambiguous_and_a_trailing_slash_is_ignored():
    p = perms(STANDARD, "deny")
    d = await p.check(req("GET", "//api/conversations.history", "channel=C1"))
    assert not d.allowed and "is ambiguous" in d.reason
    assert p.classify(req("POST", "/api/chat.update/")) == ["post"]
    f = perms({}, "deny", {"merge": {"match": [{"repoPath": "/merges"}]}, "repo": {"match": [{"repoPath": ""}]}})
    assert f.classify(req("POST", "/repos/o/r/merges/", repo="o/r", repo_path="/merges/")) == ["merge"]
    assert f.classify(req("GET", "/repos/o/r/", repo="o/r", repo_path="/")) == ["repo"]
    assert f.classify(req("POST", "/repos/o/r//merges", repo="o/r", repo_path="//merges")) is None


def test_a_permissions_file_the_pod_was_not_rendered_with_stops_startup(tmp_path):
    new = b'{"unclassified": "deny"}'
    digest = hashlib.sha256(new).hexdigest()
    (tmp_path / "media.json").write_bytes(b'{"unclassified": "allow"}')
    with pytest.raises(RuntimeError, match=r"\['media'\]"):
        await_permission_files(str(tmp_path), {"media": digest}, timeout=0)
    # The kubelet syncing the mount mid-wait lets startup go on.
    threading.Timer(0.2, (tmp_path / "media.json").write_bytes, (new,)).start()
    await_permission_files(str(tmp_path), {"media": digest}, timeout=5)
    await_permission_files(str(tmp_path), {}, timeout=0)
