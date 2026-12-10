"""Spinnaker's shipped permission profiles against sample requests (scooter_broker_lib.permission_tables)."""

from __future__ import annotations

import pytest
from scooter_broker_lib.permission_tables import Case, decide, params, request, stacks, unmatched

G = "https://gate.example.com"


def gate(method: str, path: str, **kw):
    return request(method, f"{G}{path}", **kw)


ALLOW = {"standard": "allow", "standard+read-only": "allow"}
WRITE = {"standard": "allow", "standard+read-only": "deny"}
DENY = {"standard": "deny", "standard+read-only": "deny"}

TABLE = [
    Case("executions", gate("GET", "/applications/app/pipelines?limit=5"), ALLOW),
    Case("a pipeline execution", gate("GET", "/pipelines/01HX"), ALLOW),
    Case("clusters", gate("GET", "/applications/app/clusters"), ALLOW),
    Case("trigger a pipeline", gate("POST", "/pipelines/app/deploy-prod", json_body={"type": "manual"}), WRITE),
    Case("cancel an execution", gate("PUT", "/pipelines/01HX/cancel"), WRITE),
    Case("manual judgment", gate("PATCH", "/pipelines/01HX/stages/s1", json_body={"judgmentStatus": "continue"}), WRITE),
    Case("run an orchestration", gate("POST", "/applications/app/tasks", json_body={"job": []}), WRITE),
    Case("cancel a task", gate("PUT", "/tasks/01HY/cancel"), WRITE),
    Case("save a pipeline", gate("POST", "/pipelines", json_body={"name": "x"}), DENY),
    Case("delete a pipeline", gate("DELETE", "/pipelines/app/deploy-prod"), DENY),
    Case("edit a template", gate("PUT", "/v2/pipelineTemplates/update"), DENY),
    Case("proxy to a backend", gate("GET", "/proxies/jenkins/job"), DENY),
    Case("evaluate SpEL", gate("POST", "/pipelines/01HX/evaluateExpression"), DENY),
]


@pytest.mark.parametrize(("case", "stack"), params(TABLE))
async def test_profiles(case, stack):
    assert await decide(stack, case.request) == case.expect[stack]


@pytest.mark.skipif(not stacks(), reason="needs the contrib build's rendered profiles")
def test_every_capability_matches_a_sample():
    assert unmatched(TABLE).get("standard", set()) == set()
