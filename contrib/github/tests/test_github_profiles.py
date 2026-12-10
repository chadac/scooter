"""contribs.github.profiles: more connections, each to a host on its own App or token, in the one github provider."""

from __future__ import annotations

import json
from pathlib import Path
from dataclasses import dataclass, field
from typing import Any

import httpx
import pytest

from scooter_broker_lib.forge import Decision, find_forge_hosts
from scooter_broker_lib.forge.policy import ForgeRequest
from scooter_broker_lib.permission_tables import request
from scooter_broker_lib.permissions import Permissions
from scooter_broker_lib.mcp import ToolContext, gate_for
from scooter_broker_lib.types import Identity, Provider
from scooter_contrib_github import broker_provider
from scooter_contrib_github import mcp_tools as tools
from scooter_contrib_github.broker_provider import github
from scooter_contrib_github.forge import GitHubDialect
from scooter_contrib_github.github_app import GitHubAppSource

IDENT = Identity(conversation_id="c", namespace="ns", service_account="sa")
GHES = "ghe.example.com"


def _profiles(mp, **profiles: dict) -> None:
    mp.setenv("GITHUB_PROFILES", json.dumps(profiles))


@pytest.fixture
def two_hosts(monkeypatch):
    """github.com on the root token, plus a GHES host on a profile's PAT."""
    monkeypatch.setenv("GITHUB_TOKEN", "main-token")
    _profiles(monkeypatch, work={"host": GHES})
    monkeypatch.setenv("GITHUB_PROFILE_WORK_TOKEN", " ghes-pat\n")
    return monkeypatch


def _req(host: str, repo: str | None = None) -> ForgeRequest:
    return ForgeRequest(
        identity=IDENT, provider="github", via="forge-proxy", method="GET", host=host, path="/", kind="api", repo=repo,
    )


# --- the provider -----------------------------------------------------------------

def test_the_forge_proxy_claims_every_host(two_hosts):
    hosts = {h.host: h for h in find_forge_hosts(github()).hosts}
    assert set(hosts) == {"github.com", "api.github.com", "uploads.github.com", GHES}
    assert (hosts[GHES].git, hosts[GHES].api_prefixes) == (True, ("/api/",))


async def test_each_host_gets_its_own_token(two_hosts):
    cred = github().credential
    assert (await cred.get(IDENT, _req(GHES))).value == "ghes-pat"
    for host in ("github.com", "api.github.com"):
        assert (await cred.get(IDENT, _req(host))).value == "main-token"
    # No request (a tool holding the credential itself) is the root's.
    assert (await cred.get(IDENT)).value == "main-token"


async def test_github_com_as_a_profile_covers_its_api_and_uploads_hosts(monkeypatch):
    monkeypatch.setenv("GITHUB_HOST", GHES)
    monkeypatch.setenv("GITHUB_TOKEN", "main-token")
    _profiles(monkeypatch, dotcom={"host": "github.com"})
    monkeypatch.setenv("GITHUB_PROFILE_DOTCOM_TOKEN", "dotcom-pat")
    cred = github().credential
    for host in ("github.com", "api.github.com", "uploads.github.com"):
        assert (await cred.get(IDENT, _req(host))).value == "dotcom-pat"
    assert (await cred.get(IDENT, _req(GHES))).value == "main-token"


async def test_one_host_split_by_owner(monkeypatch):
    """The root serves every account but oss-org, which a profile's token serves."""
    monkeypatch.setenv("GITHUB_TOKEN", "main-token")
    _profiles(monkeypatch, oss={"host": "github.com", "owners": ["OSS-Org"]})
    monkeypatch.setenv("GITHUB_PROFILE_OSS_TOKEN", "oss-pat")
    cred = github().credential
    assert (await cred.get(IDENT, _req("api.github.com", "oss-org/lib"))).value == "oss-pat"
    assert (await cred.get(IDENT, _req("github.com", "Oss-Org/lib.git"))).value == "oss-pat"
    assert (await cred.get(IDENT, _req("api.github.com", "acme/app"))).value == "main-token"
    assert (await cred.get(IDENT, _req("api.github.com"))).value == "main-token"
    assert [h.host for h in find_forge_hosts(github()).hosts].count("github.com") == 1


async def test_an_owner_scoped_root_leaves_the_rest_to_a_catch_all_profile(monkeypatch):
    monkeypatch.setenv("GITHUB_TOKEN", "main-token")
    monkeypatch.setenv("GITHUB_APP_OWNERS", "acme")
    _profiles(monkeypatch, rest={"host": "github.com"})
    monkeypatch.setenv("GITHUB_PROFILE_REST_TOKEN", "rest-pat")
    cred = github().credential
    assert (await cred.get(IDENT, _req("api.github.com", "acme/app"))).value == "main-token"
    assert (await cred.get(IDENT, _req("api.github.com", "other/app"))).value == "rest-pat"


def test_a_profile_on_an_app_mints_from_its_own_host(monkeypatch):
    monkeypatch.setenv("GITHUB_TOKEN", "main-token")
    _profiles(monkeypatch, work={"host": GHES, "app_id": "12", "installation_id": 34, "owners": ["platform"]})
    monkeypatch.setenv("GITHUB_PROFILE_WORK_APP_PRIVATE_KEY", "-----BEGIN KEY-----")
    route = github().credential.pick(_req(GHES))
    assert isinstance(route.source, GitHubAppSource)
    assert (route.source.app_id, route.source.installation_id, route.source.owners) == ("12", 34, ("platform",))
    assert route.source.api_base == f"https://{GHES}/api/v3"


def test_a_profile_without_a_key_or_token_is_left_out(two_hosts):
    two_hosts.delenv("GITHUB_PROFILE_WORK_TOKEN")
    assert GHES not in {h.host for h in find_forge_hosts(github()).hosts}
    assert not hasattr(github().credential, "pick")


async def test_the_root_forge_policy_checks_every_connection(two_hosts, monkeypatch):
    @dataclass
    class Deny:
        async def check(self, request):
            return Decision.deny("read-only")

    real = broker_provider.load_policy
    monkeypatch.setattr(broker_provider, "load_policy", lambda spec: Deny() if spec == "x:deny" else real(spec))
    monkeypatch.setenv("GITHUB_FORGE_POLICY", "x:deny")
    policy = github().forge_policy
    assert (await policy.check(_req(GHES))).allowed is False
    assert (await policy.check(_req("api.github.com"))).allowed is False


# --- permissions: one catalog per connection ------------------------------------

# contribs.github.permissions with `work` and `partner` GHES profiles (examples/check.nix keeps it current).
_RENDERED = json.loads((Path(__file__).parent / "profiles-catalog.json").read_text())
CATALOG = {name: Permissions.from_json("github", _RENDERED[name]) for name in ("standard", "standard+read-only")}
EXAMPLES = {name: Permissions.from_json("github", doc) for name, doc in _RENDERED["examples"].items()}
D = GitHubDialect()
PARTNER = "ghe.partner.example"


def _dotcom(method: str, path: str, **kw):
    return request(method, f"https://api.github.com{path}", dialect=D, **kw)


def _ghes(method: str, path: str, **kw):
    return request(method, f"https://{GHES}{path}", dialect=D, git=True, api_prefixes=("/api/",), **kw)


@pytest.mark.parametrize(
    ("req", "caps"),
    [
        (_dotcom("POST", "/repos/o/r/pulls"), ["default.pulls.write"]),
        (_ghes("POST", "/api/v3/repos/o/r/pulls"), ["work.pulls.write"]),
        (_ghes("PUT", "/api/v3/repos/o/r/pulls/3/merge"), ["work.pulls.merge", "work.pulls.write"]),
        (_ghes("POST", "/api/graphql", graphql=("mutation", "mergePullRequest")), ["work.pulls.merge"]),
        (request("POST", "https://github.com/o/r.git/git-receive-pack", dialect=D, git=True, pushes=("refs/heads/x",)),
         ["default.code.push"]),
    ],
)
def test_a_request_is_classified_by_its_connection(req, caps):
    assert sorted(CATALOG["standard"].classify(req) or ()) == caps


@pytest.mark.parametrize(
    ("req", "standard", "read_only"),
    [
        (_ghes("GET", "/api/v3/repos/o/r/pulls/3"), "allow", "allow"),
        (_ghes("GET", "/api/v3/repos/o/r/check-suites/5"), "allow", "allow"),
        (_ghes("POST", "/api/v3/repos/o/r/issues/3/comments"), "allow", "deny"),
        (_ghes("PATCH", "/api/v3/repos/o/r"), "deny", "deny"),
        (_ghes("POST", "/api/v3/orgs/acme/teams"), "deny", "deny"),
        (request("POST", f"https://{GHES}/o/r.git/git-receive-pack", dialect=D, git=True, pushes=("refs/heads/main",)),
         "deny", "deny"),
        (_dotcom("POST", "/repos/o/r/issues/3/comments"), "allow", "deny"),
    ],
)
def test_the_shipped_layers_reach_each_profile(req, standard, read_only):
    assert CATALOG["standard"].effect(req).effect == standard
    assert CATALOG["standard+read-only"].effect(req).effect == read_only


def test_tools_stay_on_the_root_capabilities():
    tooled = {c.id for c in CATALOG["standard"].capabilities if c.tools}
    assert tooled and all(c.startswith("default.") for c in tooled)


def _partner(method: str, path: str, **kw):
    return request(method, f"https://{PARTNER}{path}", dialect=D, git=True, api_prefixes=("/api/",), **kw)


def _push(host: str, ref: str):
    return request("POST", f"https://{host}/o/r.git/git-receive-pack", dialect=D, git=True, via="forge-proxy", pushes=(ref,))


@pytest.mark.parametrize(
    ("example", "req", "effect"),
    [
        # github.com as usual; nothing is written on GHES.
        ("ghes-read-only", _dotcom("POST", "/repos/o/r/pulls"), "allow"),
        ("ghes-read-only", _ghes("GET", "/api/v3/repos/o/r/pulls/3"), "allow"),
        ("ghes-read-only", _ghes("POST", "/api/v3/repos/o/r/pulls"), "deny"),
        ("ghes-read-only", _push(GHES, "refs/heads/feature"), "deny"),
        ("ghes-read-only", _partner("POST", "/api/v3/repos/o/r/pulls"), "allow"),
        # Writes on GHES wait for an approver.
        ("ghes-ask", _ghes("POST", "/api/v3/repos/o/r/issues/3/comments"), "ask"),
        ("ghes-ask", _push(GHES, "refs/heads/feature"), "ask"),
        ("ghes-ask", _ghes("PUT", "/api/v3/repos/o/r/pulls/3/merge"), "ask"),
        ("ghes-ask", _push(GHES, "refs/heads/main"), "deny"),
        ("ghes-ask", _dotcom("POST", "/repos/o/r/issues/3/comments"), "allow"),
        # The partner's GHES: PRs yes, merges and issues no.
        ("partner-contributor", _partner("POST", "/api/v3/repos/o/r/pulls"), "allow"),
        ("partner-contributor", _partner("PUT", "/api/v3/repos/o/r/pulls/3/merge"), "deny"),
        ("partner-contributor", _partner("POST", "/api/v3/repos/o/r/issues"), "deny"),
        ("partner-contributor", _ghes("PUT", "/api/v3/repos/o/r/pulls/3/merge"), "allow"),
        # GHES writes only through the github_* tools.
        ("ghes-tools-only", _ghes("POST", "/api/v3/repos/o/r/issues/3/comments"), "deny"),
        ("ghes-tools-only", _ghes("POST", "/api/v3/repos/o/r/issues/3/comments", via="mcp", tool="github_comment"), "allow"),
        ("ghes-tools-only", _dotcom("POST", "/repos/o/r/issues/3/comments"), "allow"),
        # A catalog entry of the deployment's own, on one profile.
        ("ghes-deploy", _ghes("POST", "/api/v3/repos/acme/deploy/actions/workflows/deploy.yml/dispatches"), "ask"),
        ("ghes-deploy", _ghes("POST", "/api/v3/repos/acme/deploy/actions/workflows/lint.yml/dispatches"), "allow"),
        ("ghes-deploy", _dotcom("POST", "/repos/acme/deploy/actions/workflows/deploy.yml/dispatches"), "allow"),
    ],
)
def test_the_documented_examples(example, req, effect):
    assert EXAMPLES[example].effect(req).effect == effect


def test_a_catalog_entry_reaches_only_its_profiles():
    ids = {c.id for c in EXAMPLES["ghes-deploy"].capabilities}
    assert "work.deploy.run" in ids and not {"default.deploy.run", "partner.deploy.run"} & ids


# --- the tools --------------------------------------------------------------------

@dataclass
class FakeUpstream:
    responses: list[httpx.Response]
    calls: list[dict[str, Any]] = field(default_factory=list)

    async def request(self, method: str, path: str, **kw: Any) -> httpx.Response:
        self.calls.append({"method": method, "path": path, **kw})
        return self.responses.pop(0) if len(self.responses) > 1 else self.responses[0]


@dataclass
class FakeLinks:
    rows: list[dict[str, Any]]

    async def list(self) -> list[dict[str, Any]]:
        return self.rows


def _ctx(urls: list[str], responses=None) -> ToolContext:
    return ToolContext(
        identity=IDENT,
        provider=Provider(name="github", transports=[]),
        upstream=FakeUpstream(responses or [httpx.Response(201, json={"id": 1})]),
        links=FakeLinks([{"source": "github", "resourceType": "pr", "url": u, "ref": {}} for u in urls]),
    )


async def test_a_comment_on_a_profile_s_host_goes_to_its_api(two_hosts):
    ctx = _ctx([f"https://{GHES}/o/r/pull/7"])
    res = await tools.github_comment(body="hi", ctx=ctx)
    assert res.is_error is False
    assert ctx.upstream.calls[0]["path"] == f"https://{GHES}/api/v3/repos/o/r/issues/7/comments"


async def test_a_comment_on_the_root_host_is_unchanged(two_hosts):
    ctx = _ctx(["https://github.com/o/r/pull/7"])
    await tools.github_comment(body="hi", ctx=ctx)
    assert ctx.upstream.calls[0]["path"] == "repos/o/r/issues/7/comments"


async def test_the_pr_summary_on_a_profile_s_host_uses_its_graphql(two_hosts):
    ctx = _ctx([f"https://{GHES}/o/r/pull/7"], responses=[httpx.Response(200, json={"data": {}})])
    await tools.github_pr_summary(ctx=ctx)
    assert ctx.upstream.calls[0]["path"] == f"https://{GHES}/api/graphql"


async def test_a_link_on_a_host_the_deployment_doesnt_serve_is_skipped(two_hosts):
    """Before, its owner/repo was sent to the root host: a 404, or a comment on someone else's repo."""
    ctx = _ctx(["https://other.example.com/o/r/pull/7"])
    assert await tools.github_targets(ctx) == []
    assert await gate_for("github_comment")(ctx) is False


async def test_a_short_target_takes_the_linked_pr_s_host(two_hosts):
    ctx = _ctx(["https://github.com/o/r/pull/1", f"https://{GHES}/o/r/pull/7"])
    await tools.github_comment(body="hi", target="o/r#7", ctx=ctx)
    assert ctx.upstream.calls[0]["path"] == f"https://{GHES}/api/v3/repos/o/r/issues/7/comments"


async def test_a_short_target_linked_on_two_hosts_needs_its_url(two_hosts):
    ctx = _ctx(["https://github.com/o/r/pull/7", f"https://{GHES}/o/r/pull/7"])
    res = await tools.github_comment(body="hi", target="o/r#7", ctx=ctx)
    assert res.is_error is True and "several hosts" in res.text
    assert ctx.upstream.calls == []
    await tools.github_comment(body="hi", target=f"https://{GHES}/o/r/pull/7", ctx=ctx)
    assert ctx.upstream.calls[0]["path"].startswith(f"https://{GHES}/")


async def test_a_reply_finds_its_pr_on_a_profile_s_host(two_hosts):
    review = httpx.Response(200, json={"html_url": f"https://{GHES}/o/r/pull/7#discussion_r55"})
    threads = httpx.Response(200, json={"data": {"repository": {"pullRequest": {"reviewThreads": {"nodes": []}}}}})
    ctx = _ctx([f"https://{GHES}/o/r/pull/7"], responses=[review, threads, httpx.Response(201, json={})])
    res = await tools.github_comment(body="hi", in_reply_to=55, ctx=ctx)
    assert res.is_error is False
    assert [c["path"] for c in ctx.upstream.calls] == [
        f"https://{GHES}/api/v3/repos/o/r/pulls/comments/55",
        f"https://{GHES}/api/graphql",
        f"https://{GHES}/api/v3/repos/o/r/pulls/7/comments/55/replies",
    ]
