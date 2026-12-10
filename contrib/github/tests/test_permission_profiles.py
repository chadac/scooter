"""GitHub's shipped permission profiles against sample requests (scooter_broker_lib.permission_tables)."""

from __future__ import annotations

import pytest
from scooter_broker_lib.permission_tables import Case, decide, params, request, stacks, unmatched

from scooter_contrib_github.forge import GitHubDialect

D = GitHubDialect()


def api(method: str, path: str, **kw):
    return request(method, f"https://api.github.com{path}", dialect=D, **kw)


def ghes(method: str, path: str, **kw):
    return request(method, f"https://ghe.example.com{path}", dialect=D, git=True, api_prefixes=("/api/",), **kw)


def git(service: str, *pushes: str):
    return request("POST", f"https://github.com/o/r.git/git-{service}", dialect=D, git=True, via="forge-proxy", pushes=pushes)


def gql(op: str, field: str):
    return api("POST", "/graphql", graphql=(op, field))


ALLOW = {"standard": "allow", "standard+read-only": "allow"}
WRITE = {"standard": "allow", "standard+read-only": "deny"}
DENY = {"standard": "deny", "standard+read-only": "deny"}

TABLE = [
    # Reads agents make all the time stay allowed under both.
    Case("check runs", api("GET", "/repos/o/r/commits/abc/check-runs"), ALLOW),
    Case("combined status", api("GET", "/repos/o/r/commits/abc/status"), ALLOW),
    Case("check suite on GHES", ghes("GET", "/api/v3/repos/o/r/check-suites/5"), ALLOW),
    Case("issues", api("GET", "/repos/o/r/issues?state=open"), ALLOW),
    Case("PR files", api("GET", "/repos/o/r/pulls/3/files"), ALLOW),
    Case("workflow runs", api("GET", "/repos/o/r/actions/runs"), ALLOW),
    Case("file contents", api("GET", "/repos/o/r/contents/README.md"), ALLOW),
    Case("releases", api("GET", "/repos/o/r/releases/latest"), ALLOW),
    Case("deployments", api("GET", "/repos/o/r/deployments"), ALLOW),
    Case("code scanning alerts", api("GET", "/repos/o/r/code-scanning/alerts"), ALLOW),
    Case("repo itself", api("GET", "/repos/o/r"), ALLOW),
    Case("fetch", git("upload-pack"), ALLOW),
    Case("search", api("GET", "/search/issues?q=bug"), ALLOW),
    Case("authenticated user", api("GET", "/user"), ALLOW),
    Case("org", api("GET", "/orgs/acme/repos"), ALLOW),
    Case("notifications", api("GET", "/notifications"), ALLOW),
    Case("rate limit", api("GET", "/rate_limit"), ALLOW),
    Case("GraphQL query", gql("query", "repository"), ALLOW),
    Case("pr summary tool", api("GET", "/repos/o/r/pulls/3", via="mcp", tool="github_pr_summary"), ALLOW),
    # Writes: allowed by standard, denied once read-only is stacked on it.
    Case("comment on an issue", api("POST", "/repos/o/r/issues/3/comments"), WRITE),
    Case("comment tool", api("POST", "/repos/o/r/issues/3/comments", via="mcp", tool="github_comment"), WRITE),
    Case("review a PR", api("POST", "/repos/o/r/pulls/3/reviews"), WRITE),
    Case("merge a PR", api("PUT", "/repos/o/r/pulls/3/merge"), WRITE),
    Case("create a check run", api("POST", "/repos/o/r/check-runs"), WRITE),
    Case("re-run a workflow", api("POST", "/repos/o/r/actions/runs/9/rerun"), WRITE),
    Case("draft a release", api("POST", "/repos/o/r/releases"), WRITE),
    Case("create a deployment", api("POST", "/repos/o/r/deployments"), WRITE),
    Case("push a feature branch", git("receive-pack", "refs/heads/feature"), WRITE),
    Case("write a file", api("PUT", "/repos/o/r/contents/README.md"), WRITE),
    Case("GraphQL review", gql("mutation", "addPullRequestReview"), WRITE),
    Case("GraphQL merge", gql("mutation", "mergePullRequest"), WRITE),
    # Denied by standard itself.
    Case("push to main", git("receive-pack", "refs/heads/feature", "refs/heads/main"), DENY),
    Case("move main by the refs API", api("PATCH", "/repos/o/r/git/refs/heads/main"), DENY),
    Case("add a secret", api("PUT", "/repos/o/r/actions/secrets/TOKEN"), DENY),
    Case("protect a branch", api("PUT", "/repos/o/r/branches/main/protection"), DENY),
    Case("delete the repo", api("DELETE", "/repos/o/r"), DENY),
    Case("create an org repo", api("POST", "/orgs/acme/repos"), DENY),
    # GitHub may decode an encoded owner as another repo, so the request is ambiguous.
    Case("encoded owner", api("GET", "/repos/o%2Fx/r/pulls"), DENY),
]


@pytest.mark.parametrize(("case", "stack"), params(TABLE))
async def test_profiles(case, stack):
    assert await decide(stack, case.request) == case.expect[stack]


@pytest.mark.skipif(not stacks(), reason="needs the contrib build's rendered profiles")
def test_every_capability_matches_a_sample():
    assert unmatched(TABLE).get("standard", set()) == set()
