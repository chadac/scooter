"""Slack's shipped permission profiles against sample requests (scooter_broker_lib.permission_tables)."""

from __future__ import annotations

import pytest
from scooter_broker_lib.permission_tables import Case, decide, params, request, stacks, unmatched


def api(method: str, call: str, **kw):
    return request(method, f"https://slack.com/api/{call}", **kw)


def tool(name: str, method: str, call: str, **kw):
    return api(method, call, via="mcp", tool=name, **kw)


S, RO, TO = "standard", "standard+read-only", "standard+tools-only"


def expect(standard: str, read_only: str, tools_only: str) -> dict:
    return {S: standard, RO: read_only, TO: tools_only}


TABLE = [
    Case("channel history", api("GET", "conversations.history?channel=C1"), expect("allow", "allow", "deny")),
    Case("thread replies by form", api("POST", "conversations.replies", form={"channel": "C1", "ts": "1.2"}),
         expect("allow", "allow", "deny")),
    Case("DM history", api("GET", "conversations.history?channel=D1"), expect("deny", "deny", "deny")),
    Case("group DM by JSON", api("POST", "conversations.history", json_body={"channel": "G1"}),
         expect("deny", "deny", "deny")),
    Case("user list", api("GET", "users.list"), expect("deny", "deny", "deny")),
    Case("post by curl", api("POST", "chat.postMessage", json_body={"channel": "C1", "text": "hi"}),
         expect("allow", "deny", "deny")),
    Case("post as someone else", api("POST", "chat.postMessage", json_body={"channel": "C1", "username": "ceo"}),
         expect("deny", "deny", "deny")),
    Case("custom icon by form", api("POST", "chat.postMessage", form={"channel": "C1", "icon_emoji": ":tada:"}),
         expect("deny", "deny", "deny")),
    Case("slack_respond", tool("slack_respond", "POST", "chat.postMessage", json_body={"channel": "C1", "text": "hi"}),
         expect("allow", "deny", "allow")),
    Case("slack_react", tool("slack_react", "POST", "reactions.add", json_body={"channel": "C1", "name": "eyes"}),
         expect("allow", "deny", "allow")),
    Case("attachment download", request("GET", "https://files.slack.com/files-pri/T1-F1/a.png", via="forge-proxy"),
         expect("allow", "allow", "allow")),
    Case("anything else", api("GET", "team.info"), expect("allow", "deny", "deny")),
    # Two channels: Slack reads one of them, and which is unknown.
    Case("repeated channel", api("GET", "conversations.history?channel=C1&channel=D1"), expect("deny", "deny", "deny")),
]


@pytest.mark.parametrize(("case", "stack"), params(TABLE))
async def test_profiles(case, stack):
    assert await decide(stack, case.request) == case.expect[stack]


@pytest.mark.skipif(not stacks(), reason="needs the contrib build's rendered profiles")
def test_every_capability_matches_a_sample():
    assert unmatched(TABLE).get(S, set()) == set()
