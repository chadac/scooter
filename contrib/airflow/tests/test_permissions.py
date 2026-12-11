"""Airflow's default permissions, as deployed, against sample requests (scooter_broker_lib.permission_tables)."""

from __future__ import annotations

import pytest
from scooter_broker_lib.permission_tables import Case, decide, params, request, stacks, unmatched

A = "https://airflow.example.com/api/v1"


def af(method: str, path: str):
    return request(method, f"{A}{path}", api_prefixes=("/api/v1/",))


ALLOW, ASK, DENY = {"default": "allow"}, {"default": "ask"}, {"default": "deny"}

TABLE = [
    Case("list DAGs", af("GET", "/dags?limit=1"), ALLOW),
    Case("one DAG", af("GET", "/dags/etl"), ALLOW),
    Case("failed runs", af("GET", "/dags/etl/dagRuns?state=failed&limit=10"), ALLOW),
    Case("task instances", af("GET", "/dags/etl/dagRuns/scheduled__2026-12-01T00%3A00%3A00%2B00%3A00/taskInstances"), ALLOW),
    Case("a task log", af("GET", "/dags/etl/dagRuns/r1/taskInstances/load/logs/1?full_content=true"), ALLOW),
    Case("DAG source", af("GET", "/dagSources/abc123"), ALLOW),
    Case("import errors", af("HEAD", "/importErrors"), ALLOW),
    Case("health", af("GET", "/health"), ALLOW),
    Case("a variable", af("GET", "/variables/load_sql"), ALLOW),
    Case("trigger a run", af("POST", "/dags/etl/dagRuns"), ASK),
    Case("clear tasks", af("POST", "/dags/etl/clearTaskInstances"), ASK),
    Case("pause a DAG", af("PATCH", "/dags/etl"), ASK),
    Case("delete a DAG", af("DELETE", "/dags/etl"), ASK),
    Case("set a variable", af("PATCH", "/variables/load_sql"), ASK),
    Case("connections", af("GET", "/connections"), ASK),
    Case("a connection", af("GET", "/connections/warehouse"), ASK),
    Case("users", af("GET", "/users"), ASK),
    Case("config", af("GET", "/config"), ASK),
    Case("an endpoint with no capability of its own", af("GET", "/dagWarnings"), ALLOW),
    Case("a prefix that only starts like a secret one", af("GET", "/connectionsX"), ALLOW),
    Case("dot segments into connections", af("GET", "/dags/%2e%2e/connections"), DENY),
    Case("an encoded slash into connections", af("GET", "/dags%2f..%2fconnections"), DENY),
    Case("the web UI", request("GET", "https://airflow.example.com/home"), DENY),
]


def test_the_deployed_permissions_are_rendered():
    assert "default" in stacks()


@pytest.mark.parametrize(("case", "stack"), params(TABLE))
async def test_allowlist(case, stack):
    assert await decide(stack, case.request) == case.expect[stack]


def test_every_capability_matches_a_sample():
    assert unmatched(TABLE) == {}
