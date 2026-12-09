"""Atlassian's shipped permission profiles against sample requests (scooter_broker_lib.permission_tables)."""

from __future__ import annotations

import pytest
from scooter_broker_lib.permission_tables import Case, decide, params, request, stacks, unmatched

OAUTH_JIRA = "https://api.atlassian.com/ex/jira/c1d2"
OAUTH_WIKI = "https://api.atlassian.com/ex/confluence/c1d2/wiki"
SITE = "https://acme.atlassian.net"
DC = "https://dc.example.com/jira"


def at(method: str, url: str, **kw):
    return request(method, url, **{"via": "forge-proxy", **kw})


ALLOW = {"standard": "allow", "standard+read-only": "allow"}
WRITE = {"standard": "allow", "standard+read-only": "deny"}
DENY = {"standard": "deny", "standard+read-only": "deny"}

TABLE = [
    # Jira, over OAuth, on the site, and on Data Center under a context path.
    Case("issue", at("GET", f"{OAUTH_JIRA}/rest/api/3/issue/ENG-1"), ALLOW),
    Case("issue on the site", at("GET", f"{SITE}/rest/api/3/issue/ENG-1"), ALLOW),
    Case("issue on Data Center", at("GET", f"{DC}/rest/api/2/issue/ENG-1"), ALLOW),
    Case("JQL search by POST", at("POST", f"{SITE}/rest/api/3/search/jql", json_body={"jql": "project = ENG"}), ALLOW),
    Case("board sprints", at("GET", f"{SITE}/rest/agile/1.0/board/7/sprint"), ALLOW),
    Case("create an issue", at("POST", f"{SITE}/rest/api/3/issue", json_body={"fields": {}}), WRITE),
    Case("transition", at("POST", f"{OAUTH_JIRA}/rest/api/3/issue/ENG-1/transitions"), WRITE),
    Case("comment", at("POST", f"{SITE}/rest/api/3/issue/ENG-1/comment", json_body={"body": "x"}), WRITE),
    Case("change a workflow", at("PUT", f"{SITE}/rest/api/3/workflow/update"), DENY),
    Case("create a project", at("POST", f"{DC}/rest/api/2/project"), DENY),
    # Confluence, v1 and v2, by OAuth and on the site.
    Case("page by v2", at("GET", f"{SITE}/wiki/api/v2/pages/42"), ALLOW),
    Case("page by v1 over OAuth", at("GET", f"{OAUTH_WIKI}/rest/api/content/42?expand=body.storage"), ALLOW),
    Case("CQL search", at("GET", f"{SITE}/wiki/rest/api/search?cql=type%3Dpage"), ALLOW),
    Case("search tool", at("GET", f"{SITE}/wiki/rest/api/search?cql=x", via="mcp", tool="confluence_search"), ALLOW),
    Case("create a page by v1", at("POST", f"{SITE}/wiki/rest/api/content", json_body={"type": "page"}), WRITE),
    Case("create a page by v2", at("POST", f"{SITE}/wiki/api/v2/pages", json_body={"title": "x"}), WRITE),
    Case("edit a page", at("PUT", f"{SITE}/wiki/rest/api/content/42", json_body={"version": {}}), WRITE),
    Case("comment by v1", at("POST", f"{SITE}/wiki/rest/api/content", json_body={"type": "comment"}), WRITE),
    Case("comment by v2", at("POST", f"{SITE}/wiki/api/v2/footer-comments", json_body={"pageId": "42"}), WRITE),
    Case("comment tool", at("POST", f"{SITE}/wiki/api/v2/footer-comments", via="mcp", tool="confluence_comment"), WRITE),
    Case("create a space", at("POST", f"{SITE}/wiki/api/v2/spaces", json_body={"key": "X"}), DENY),
]


@pytest.mark.parametrize(("case", "stack"), params(TABLE))
async def test_profiles(case, stack):
    assert await decide(stack, case.request) == case.expect[stack]


@pytest.mark.skipif(not stacks(), reason="needs the contrib build's rendered profiles")
def test_every_capability_matches_a_sample():
    assert unmatched(TABLE).get("standard", set()) == set()
