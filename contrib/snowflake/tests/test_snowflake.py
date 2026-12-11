"""snowflake: permissions per statement and role, the session setup each query sends, polling, and the token file."""

from __future__ import annotations

import asyncio
import importlib
import json
from dataclasses import replace
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from scooter_broker_lib import registry
from scooter_broker_lib.forge.policy import Decision
from scooter_broker_lib.permissions import Permissions
from scooter_broker_lib.sources.file_token import FileTokenSource
from scooter_broker_lib.types import Identity, Provider

IDENT = Identity(conversation_id="c", namespace="ns", service_account="sa")
URL = "https://example.snowflakecomputing.com"
# The read-only default contrib.nix renders; examples/check.nix keeps the two equal.
READ_ONLY = json.loads((Path(__file__).parent / "permissions.json").read_text())
STANDARD = {**READ_ONLY, "rules": {**READ_ONLY["rules"], "write": "ask", "ddl": "ask", "procedures": "ask"}}


class Asker:
    """Approves capabilities in `approved` at the role in their scope, and records every ask."""

    def __init__(self, approved: dict[str, str | None] | None = None) -> None:
        self.approved, self.asked = approved or {}, []

    async def ask(self, perms, needs, identity, asked) -> Decision:
        self.asked.append(([n.capability for n in needs], [dict(n.scope) for n in needs], asked.what))
        if all(n.capability in self.approved and self.approved[n.capability] in (None, n.scope.get("role"))
               for n in needs):
            return Decision.allow("approved")
        return Decision.deny(f"ask:1 snowflake:{','.join(n.capability for n in needs)} needs approval")


def perms(doc: dict = READ_ONLY, asker: Asker | None = None) -> Permissions:
    return replace(Permissions.from_json("snowflake", doc), asker=asker or Asker())


@pytest.fixture
def mod(monkeypatch, tmp_path):
    monkeypatch.setenv("SNOWFLAKE_ACCOUNT_URL", URL + "/")
    monkeypatch.setenv("SNOWFLAKE_TOKENS_DIR", str(tmp_path))
    monkeypatch.setenv("SNOWFLAKE_ROLE", "ANALYST")
    monkeypatch.setenv("SNOWFLAKE_WAREHOUSE", "WH")
    monkeypatch.setenv("SNOWFLAKE_MAX_ROWS", "500")
    import scooter_contrib_snowflake.broker_provider as m
    return importlib.reload(m), tmp_path


@pytest.mark.parametrize("sql,keyword", [
    ("select 1", "select"),
    ("  -- note\n/* x; y */ WITH a AS (select 1) select * from a;", "with"),
    ("show warehouses like 'X'", "show"),
    ("(select 1)", "select"),
    ("select*from t", "select"),
    ("select ';' as semi", "select"),
    ("select $$a;b$$", "select"),
    ("DELETE from t", "delete"),
    ("use role accountadmin", "use"),
])
def test_statement_keyword(mod, sql, keyword):
    m, _ = mod
    assert m.statement_keyword(sql) == keyword


@pytest.mark.parametrize("sql,why", [("select 1; drop table t", "one statement"), ("-- only a comment", "empty")])
def test_statement_keyword_rejects(mod, sql, why):
    m, _ = mod
    with pytest.raises(m.SnowflakeError) as e:
        m.statement_keyword(sql)
    assert e.value.status == 400 and why in e.value.message


def test_registered_and_disabled_without_account(mod, monkeypatch):
    m, _ = mod
    p = registry._REGISTRY["snowflake"]()
    assert p.enabled and p.name == "snowflake"
    (t,) = p.transports
    assert (t.account_url, t.role, t.warehouse, t.max_rows) == (URL, "ANALYST", "WH", 500)
    monkeypatch.setenv("SNOWFLAKE_ACCOUNT_URL", "")
    assert m.snowflake().enabled is False


class Fake:
    """A Snowflake that answers the v1 query endpoint, finishing the user query after `polls` polls."""

    def __init__(self, polls: int = 1, fail: dict | None = None, rows: int = 3) -> None:
        self.polls, self.fail, self.rows = polls, fail, rows
        self.sql: list[str] = []
        self.auth: set[str] = set()

    def __call__(self, req: httpx.Request) -> httpx.Response:
        self.auth.add(req.headers["authorization"])
        if req.method == "POST":
            body = json.loads(req.content)
            self.sql.append(body["sqlText"])
            if not body["asyncExec"]:
                return httpx.Response(200, json={"success": True, "code": None, "data": {}})
            return httpx.Response(200, json={"success": True, "code": "333334", "data": {"queryId": "01ab-cd"}})
        assert req.url.path == "/queries/01ab-cd/result"
        if self.polls:
            self.polls -= 1
            return httpx.Response(200, json={"success": True, "code": "333334", "data": {"queryId": "01ab-cd"}})
        if self.fail:
            return httpx.Response(200, json=self.fail)
        return httpx.Response(200, json={"success": True, "code": None, "data": {
            "queryId": "01ab-cd", "queryResultFormat": "json", "total": self.rows, "returned": self.rows,
            "rowtype": [{"name": "N"}], "rowset": [[str(i + 1)] for i in range(self.rows)],
        }})


def _transport(m, fake, **kw: Any):
    kw = {"role": "ANALYST", "warehouse": "WH", **kw}
    return m.SnowflakeSql(account_url=URL, client_factory=lambda **a: httpx.AsyncClient(transport=httpx.MockTransport(fake), **a), **kw)


def _app(m, tmp_path, fake, permissions: Permissions | None = None, **kw: Any) -> FastAPI:
    t = _transport(m, fake, **kw)
    p = Provider(name="snowflake", credential=FileTokenSource(tmp_path / "token"), transports=[t], enabled=True,
                 permissions=permissions or perms())

    async def authed() -> Identity:
        return IDENT

    app = FastAPI()
    app.include_router(t.routes(p, authed=authed), prefix="/snowflake")
    return app


def _client(m, tmp_path, fake, permissions: Permissions | None = None, **kw: Any) -> TestClient:
    return TestClient(_app(m, tmp_path, fake, permissions, **kw))


def test_query_sets_session_then_polls(mod, monkeypatch):
    m, d = mod
    monkeypatch.setattr(m, "_sleep", _nosleep)
    (d / "token").write_text("tok\n")
    fake = Fake(polls=2)
    r = _client(m, d, fake).post("/snowflake/query", json={"sql": "select n from t", "max_rows": 2})
    assert r.status_code == 200, r.text
    assert r.json() == {"queryId": "01ab-cd", "columns": ["N"], "rows": [["1"], ["2"]], "total": 3, "truncated": True}
    assert fake.sql == [
        "alter session set PYTHON_CONNECTOR_QUERY_RESULT_FORMAT='JSON'",
        "use role ANALYST", "use warehouse WH", "select n from t",
    ]
    assert fake.auth == {'Snowflake Token="tok"'}


def test_max_rows_is_capped(mod):
    m, d = mod
    (d / "token").write_text("tok")
    c = _client(m, d, Fake(polls=0, rows=5), max_rows=3)
    r = c.post("/snowflake/query", json={"sql": "select 1", "max_rows": 1000}).json()
    assert len(r["rows"]) == 3 and r["truncated"] is True
    assert len(c.get("/snowflake/query/01ab-cd").json()["rows"]) == 3


@pytest.mark.parametrize("sql", ["delete from t", "create table t (a int)", "call sp()", "use role ACCOUNTADMIN",
                                 "alter session set query_tag = 'x'"])
def test_read_only_by_default(mod, sql):
    m, d = mod
    (d / "token").write_text("tok")
    fake = Fake(polls=0)
    r = _client(m, d, fake).post("/snowflake/query", json={"sql": sql})
    assert r.status_code == 403 and "denied" in r.json()["error"], r.text
    assert fake.sql == []


def test_standard_asks_for_writes_and_runs_them_once_approved(mod):
    m, d = mod
    (d / "token").write_text("tok")
    fake, asker = Fake(polls=0), Asker()
    c = _client(m, d, fake, perms(STANDARD, asker))
    r = c.post("/snowflake/query", json={"sql": "delete from t"})
    assert r.status_code == 403 and r.json()["error"].startswith("ask:1 snowflake:write"), r.text
    assert asker.asked == [(["write"], [{}], "delete from t (as ANALYST)")] and fake.sql == []
    asker.approved["write"] = None
    assert c.post("/snowflake/query", json={"sql": "delete from t"}).status_code == 200
    assert fake.sql[-1] == "delete from t"
    # USE stays unclassified, so it is denied whatever the profile.
    assert c.post("/snowflake/query", json={"sql": "use role ACCOUNTADMIN"}).status_code == 403


def test_another_role_needs_an_approval_for_that_role(mod):
    m, d = mod
    (d / "token").write_text("tok")
    fake, asker = Fake(polls=0), Asker()
    c = _client(m, d, fake, perms(asker=asker))
    assert c.post("/snowflake/query", json={"sql": "select 1", "role": "analyst"}).status_code == 200
    assert asker.asked == []
    r = c.post("/snowflake/query", json={"sql": "select 1", "role": "reporting"})
    assert r.status_code == 403 and "snowflake:role" in r.json()["error"]
    assert asker.asked[-1][:2] == (["role"], [{"role": "REPORTING"}])
    assert not any("reporting" in q.lower() for q in fake.sql)
    asker.approved["role"] = "REPORTING"
    assert c.post("/snowflake/query", json={"sql": "select 1", "role": "reporting"}).status_code == 200
    assert "use role reporting" in fake.sql
    assert c.post("/snowflake/query", json={"sql": "select 1", "role": "ACCOUNTADMIN"}).status_code == 403
    # An approved role does not open writes under read-only.
    assert c.post("/snowflake/query", json={"sql": "delete from t", "role": "reporting"}).status_code == 403


def test_nothing_runs_without_permissions(mod):
    m, d = mod
    (d / "token").write_text("tok")
    t = _transport(m, Fake(polls=0))
    p = Provider(name="snowflake", credential=FileTokenSource(d / "token"), transports=[t], enabled=True)

    async def authed() -> Identity:
        return IDENT

    app = FastAPI()
    app.include_router(t.routes(p, authed=authed), prefix="/snowflake")
    r = TestClient(app).post("/snowflake/query", json={"sql": "select 1"})
    assert r.status_code == 403 and "not loaded" in r.json()["error"]


def test_identifiers_are_validated(mod):
    m, d = mod
    (d / "token").write_text("tok")
    r = _client(m, d, Fake(polls=0)).post("/snowflake/query", json={"sql": "select 1", "warehouse": "x; drop"})
    assert r.status_code == 400 and "identifier" in r.json()["error"]


def test_concurrent_queries_do_not_share_a_role(mod):
    """Role and warehouse are session state: each query's setup and submit run as one unit."""
    m, d = mod
    (d / "token").write_text("tok")
    fake = Fake(polls=0)

    async def yielding(req: httpx.Request) -> httpx.Response:
        await asyncio.sleep(0)
        return fake(req)

    t = m.SnowflakeSql(account_url=URL, role="ANALYST",
                       client_factory=lambda **a: httpx.AsyncClient(transport=httpx.MockTransport(yielding), **a))
    p = Provider(name="snowflake", credential=FileTokenSource(d / "token"), transports=[t], enabled=True,
                 permissions=perms(asker=Asker({"role": "REPORTING"})))

    async def authed() -> Identity:
        return IDENT

    app = FastAPI()
    app.include_router(t.routes(p, authed=authed), prefix="/snowflake")

    async def go() -> list[int]:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://b") as c:
            rs = await asyncio.gather(*(
                c.post("/snowflake/query", json={"sql": f"select {i}", "role": role})
                for i, role in enumerate(["ANALYST", "REPORTING"] * 3)
            ))
        return [r.status_code for r in rs]

    assert asyncio.run(go()) == [200] * 6
    users = [i for i, s in enumerate(fake.sql) if s.startswith("select")]
    assert len(users) == 6
    for i in users:
        role = "ANALYST" if int(fake.sql[i].split()[1]) % 2 == 0 else "REPORTING"
        assert fake.sql[i - 1] == f"use role {role}", fake.sql


def test_running_query_returns_id_then_collects(mod, monkeypatch):
    m, d = mod
    monkeypatch.setattr(m, "_sleep", _nosleep)
    (d / "token").write_text("tok")
    fake = Fake(polls=1000)
    c = _client(m, d, fake, timeout=1)
    clock = iter(range(0, 1000, 5))
    monkeypatch.setattr(m, "_now", lambda: next(clock))
    assert c.post("/snowflake/query", json={"sql": "select 1"}).json() == {"queryId": "01ab-cd", "status": "running"}
    fake.polls = 0
    assert c.get("/snowflake/query/01ab-cd").json()["rows"] == [["1"], ["2"], ["3"]]


def test_failures_and_guards(mod):
    m, d = mod
    c = _client(m, d, Fake(polls=0))
    r = c.post("/snowflake/query", json={"sql": "select 1"})
    assert r.status_code == 401 and "token" in r.json()["error"]
    (d / "token").write_text("tok")
    assert c.post("/snowflake/query", json={"sql": "drop table t"}).status_code == 403
    assert c.get("/snowflake/query/..%2Fx").status_code in (400, 404)
    bad = _client(m, d, Fake(polls=0, fail={"success": False, "code": "100051", "message": "Division by zero",
                                            "data": {"queryId": "01ab-cd"}}))
    r = bad.post("/snowflake/query", json={"sql": "select 1/0"})
    assert r.status_code == 400 and r.json()["error"] == "Division by zero" and r.json()["queryId"] == "01ab-cd"


@pytest.mark.parametrize("answer", [
    httpx.Response(401),
    httpx.Response(403),
    httpx.Response(200, json={"success": False, "code": "390112", "message": "Your session has expired.", "data": {}}),
])
def test_expired_token_is_a_401(mod, answer):
    m, d = mod
    (d / "token").write_text("old")
    r = _client(m, d, lambda _req: answer).post("/snowflake/query", json={"sql": "select 1"})
    assert r.status_code == 401 and "refresh" in r.json()["error"]


async def _nosleep(_s: float) -> None:
    return None


REFRESH = "http://host.example.com:47321"


class Expiring(Fake):
    """Refuses token "old" (optionally only after `ok_polls` result polls); the host writes `new` when asked."""

    def __init__(self, token_file, new: str | None, ok_polls: int | None = None, polls: int = 0) -> None:
        super().__init__(polls=polls)
        self.token_file, self.new, self.ok_polls, self.refreshes = token_file, new, ok_polls, 0

    def __call__(self, req: httpx.Request) -> httpx.Response:
        if req.url.host == "host.example.com":
            assert req.url.path == "/snowflake-tokens/token"
            self.refreshes += 1
            if self.new:
                self.token_file.write_text(self.new)
            return httpx.Response(202)
        if req.headers["authorization"] == 'Snowflake Token="old"':
            if self.ok_polls is None or (req.method == "GET" and self.ok_polls == 0):
                return httpx.Response(200, json={"success": False, "code": "390112", "message": "expired", "data": {}})
            if req.method == "GET":
                self.ok_polls -= 1
        return super().__call__(req)


def _refreshing_client(m, d, fake, monkeypatch, timeout: float = 30) -> TestClient:
    from scooter_broker_lib.sources import refreshing
    from scooter_broker_lib.sources.refreshing import RefreshingTokenSource

    monkeypatch.setattr(refreshing, "_sleep", _nosleep)
    clock = iter(range(0, 100000, 10))
    monkeypatch.setattr(refreshing, "_now", lambda: next(clock))
    mock = lambda **a: httpx.AsyncClient(transport=httpx.MockTransport(fake), **a)  # noqa: E731
    src = RefreshingTokenSource(d / "token", secret="snowflake-tokens", key="token", refresh_url=REFRESH,
                                refresh_timeout=timeout, poll_interval=0, client_factory=mock)
    t = _transport(m, fake)
    p = Provider(name="snowflake", credential=src, transports=[t], enabled=True, permissions=perms())

    async def authed() -> Identity:
        return IDENT

    app = FastAPI()
    app.include_router(t.routes(p, authed=authed), prefix="/snowflake")
    return TestClient(app)


def test_refused_token_is_refreshed_then_retried_once(mod, monkeypatch):
    m, d = mod
    (d / "token").write_text("old")
    fake = Expiring(d / "token", "new")
    r = _refreshing_client(m, d, fake, monkeypatch).post("/snowflake/query", json={"sql": "select 1"})
    assert r.status_code == 200, r.text
    assert fake.refreshes == 1 and fake.auth == {'Snowflake Token="new"'}


def test_refresh_gives_up_when_no_new_token_comes(mod, monkeypatch):
    m, d = mod
    (d / "token").write_text("old")
    fake = Expiring(d / "token", None)
    r = _refreshing_client(m, d, fake, monkeypatch).post("/snowflake/query", json={"sql": "select 1"})
    assert r.status_code == 401 and "host sign-in" in r.json()["error"]
    assert fake.refreshes == 1 and "select 1" not in fake.sql


def test_refused_while_polling_polls_with_the_new_token_without_resubmitting(mod, monkeypatch):
    m, d = mod
    monkeypatch.setattr(m, "_sleep", _nosleep)
    (d / "token").write_text("old")
    # Setup and submit go through on "old"; its first result poll is refused.
    fake = Expiring(d / "token", "new", ok_polls=0, polls=1)
    r = _refreshing_client(m, d, fake, monkeypatch).post("/snowflake/query", json={"sql": "select 1"})
    assert r.status_code == 200, r.text
    assert fake.refreshes == 1 and fake.sql.count("select 1") == 1
    assert 'Snowflake Token="new"' in fake.auth


def test_local_refresh_reads_the_token_through_the_host(mod, monkeypatch):
    from scooter_broker_lib.sources.refreshing import RefreshingTokenSource

    m, d = mod
    monkeypatch.setenv("CREDENTIAL_REFRESH_URL", REFRESH)
    assert type(m.snowflake().credential) is FileTokenSource
    monkeypatch.setenv("CREDENTIAL_REFRESH_CONTRIBS", '["databricks", "snowflake"]')
    monkeypatch.setenv("SNOWFLAKE_TOKENS_SECRET", "sf")
    cred = m.snowflake().credential
    assert isinstance(cred, RefreshingTokenSource) and cred.path == d / "token"
    assert cred.endpoint == f"{REFRESH}/sf/token"
