"""Jenkins's shipped permission profiles against sample requests (scooter_broker_lib.permission_tables)."""

from __future__ import annotations

import pytest
from scooter_broker_lib.permission_tables import Case, decide, params, request, stacks, unmatched

J = "https://ci.example.com/jenkins"


def jk(method: str, path: str):
    return request(method, f"{J}{path}")


ALLOW = {"standard": "allow", "standard+read-only": "allow"}
WRITE = {"standard": "allow", "standard+read-only": "deny"}
DENY = {"standard": "deny", "standard+read-only": "deny"}

TABLE = [
    Case("build status", jk("GET", "/job/app/job/main/lastBuild/api/json"), ALLOW),
    Case("console log", jk("GET", "/job/app/42/consoleText"), ALLOW),
    Case("pipeline stages", jk("GET", "/job/app/42/wfapi/describe"), ALLOW),
    Case("queue", jk("GET", "/queue/api/json"), ALLOW),
    Case("job config", jk("GET", "/job/app/config.xml"), WRITE),
    Case("workspace file", jk("GET", "/job/app/ws/secrets.env"), WRITE),
    Case("start a build", jk("POST", "/job/app/job/main/buildWithParameters"), WRITE),
    Case("rebuild", jk("POST", "/job/app/42/rebuild"), WRITE),
    Case("stop a build", jk("POST", "/job/app/42/stop"), WRITE),
    Case("cancel a queued build", jk("POST", "/queue/cancelItem"), WRITE),
    Case("script console", jk("POST", "/scriptText"), DENY),
    Case("replay with edits", jk("POST", "/job/app/42/replay/run"), DENY),
    Case("change a job", jk("POST", "/job/app/config.xml"), DENY),
    Case("create a job", jk("POST", "/createItem"), DENY),
    Case("delete a job", jk("DELETE", "/job/app"), DENY),
    Case("install a plugin", jk("POST", "/pluginManager/install"), DENY),
    Case("anything else", jk("POST", "/descriptorByName/x/check"), WRITE),
]


@pytest.mark.parametrize(("case", "stack"), params(TABLE))
async def test_profiles(case, stack):
    assert await decide(stack, case.request) == case.expect[stack]


@pytest.mark.skipif(not stacks(), reason="needs the contrib build's rendered profiles")
def test_every_capability_matches_a_sample():
    assert unmatched(TABLE).get("standard", set()) == set()
