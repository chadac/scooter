"""GitLab's shipped permission profiles against sample requests (scooter_broker_lib.permission_tables)."""

from __future__ import annotations

import pytest
from scooter_broker_lib.permission_tables import Case, decide, params, request, stacks, unmatched

from scooter_contrib_gitlab.forge import GitLabDialect

D = GitLabDialect()
P = "/api/v4/projects/g%2Fsub%2Fp"


def api(method: str, path: str, **kw):
    return request(method, f"https://gitlab.com{path}", dialect=D, git=True, api_prefixes=("/api/",), **kw)


def git(service: str, *pushes: str):
    return api("POST", f"/g/sub/p.git/git-{service}", via="forge-proxy", pushes=pushes)


def gql(op: str, field: str):
    return api("POST", "/api/graphql", graphql=(op, field))


ALLOW = {"standard": "allow", "standard+read-only": "allow"}
WRITE = {"standard": "allow", "standard+read-only": "deny"}
DENY = {"standard": "deny", "standard+read-only": "deny"}

TABLE = [
    Case("MRs by encoded path", api("GET", f"{P}/merge_requests?state=opened"), ALLOW),
    Case("MRs by numeric id", api("GET", "/api/v4/projects/42/merge_requests"), ALLOW),
    Case("pipelines", api("GET", f"{P}/pipelines"), ALLOW),
    Case("job trace", api("GET", f"{P}/jobs/9/trace"), ALLOW),
    Case("raw file", api("GET", f"{P}/repository/files/README.md/raw?ref=main"), ALLOW),
    Case("issues", api("GET", f"{P}/issues"), ALLOW),
    Case("releases", api("GET", f"{P}/releases"), ALLOW),
    Case("vulnerabilities", api("GET", f"{P}/vulnerabilities"), ALLOW),
    Case("project search", api("GET", f"{P}/search?scope=blobs&search=x"), ALLOW),
    Case("project list", api("GET", "/api/v4/projects?membership=true"), ALLOW),
    Case("user", api("GET", "/api/v4/user"), ALLOW),
    Case("group", api("GET", "/api/v4/groups/g/projects"), ALLOW),
    Case("version", api("GET", "/api/v4/version"), ALLOW),
    Case("fetch", git("upload-pack"), ALLOW),
    Case("GraphQL query", gql("query", "project"), ALLOW),
    Case("mr summary tool", api("GET", f"{P}/merge_requests/3", via="mcp", tool="gitlab_mr_summary"), ALLOW),
    Case("MR note", api("POST", f"{P}/merge_requests/3/notes"), WRITE),
    Case("comment tool", api("POST", f"{P}/merge_requests/3/notes", via="mcp", tool="gitlab_comment"), WRITE),
    Case("approve", api("POST", f"{P}/merge_requests/3/approve"), WRITE),
    Case("merge", api("PUT", f"{P}/merge_requests/3/merge"), WRITE),
    Case("open an issue", api("POST", f"{P}/issues"), WRITE),
    Case("create a release", api("POST", f"{P}/releases"), WRITE),
    Case("retry a job", api("POST", f"{P}/jobs/9/retry"), WRITE),
    Case("commit a file", api("PUT", f"{P}/repository/files/README.md"), WRITE),
    Case("push a feature branch", git("receive-pack", "refs/heads/feature"), WRITE),
    Case("GraphQL MR create", gql("mutation", "mergeRequestCreate"), WRITE),
    Case("GraphQL accept", gql("mutation", "mergeRequestAccept"), WRITE),
    Case("push to main", git("receive-pack", "refs/heads/main"), DENY),
    Case("delete main", api("DELETE", f"{P}/repository/branches/main"), DENY),
    Case("add a CI variable", api("POST", f"{P}/variables"), DENY),
    Case("delete the project", api("DELETE", P), DENY),
    Case("create a group project", api("POST", "/api/v4/projects"), DENY),
    # Read as another project, or an encoded separator below it: ambiguous.
    Case("dot segment in the id", api("GET", "/api/v4/projects/g%2F..%2Fp/merge_requests"), DENY),
    Case("encoded separator below", api("GET", f"{P}/merge_requests%2F3"), DENY),
]


@pytest.mark.parametrize(("case", "stack"), params(TABLE))
async def test_profiles(case, stack):
    assert await decide(stack, case.request) == case.expect[stack]


@pytest.mark.skipif(not stacks(), reason="needs the contrib build's rendered profiles")
def test_every_capability_matches_a_sample():
    assert unmatched(TABLE).get("standard", set()) == set()
