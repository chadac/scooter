"""jenkins: controller interception, the Cookie credential, and the read allowlist."""

from __future__ import annotations

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from scooter_broker_lib.forge import DENY_HEADER, ForgeRequest, find_forge_hosts
from scooter_broker_lib.transports import http_proxy
from scooter_broker_lib.transports.http_proxy import HttpProxy
from scooter_broker_lib.types import Identity
from scooter_contrib_jenkins.broker_provider import jenkins, jenkins_segments

IDENT = Identity(conversation_id="c", namespace="ns", service_account="sa")
JOB = "/job/Teams/job/app/job/main"


@pytest.fixture
def env(monkeypatch, tmp_path):
    cookie = tmp_path / "cookie"
    monkeypatch.setenv("JENKINS_URL", "https://jenkins.example.com/")
    monkeypatch.setenv("JENKINS_SESSION_FILE", str(cookie))
    monkeypatch.delenv("JENKINS_ALLOW_WRITES", raising=False)
    return monkeypatch, cookie


async def _check(method, path, query=""):
    req = ForgeRequest(identity=IDENT, provider="jenkins", via="forge-proxy", method=method,
                       host="jenkins.example.com", path=path, kind="api", query=query)
    return await jenkins().forge_policy.check(req)


async def _allowed(method, path, query=""):
    return (await _check(method, path, query)).allowed


def test_the_controller_is_intercepted_whole_and_proxied(env):
    p = jenkins()
    assert p.enabled and p.name == "jenkins"
    (h,) = find_forge_hosts(p).hosts
    assert (h.host, h.api_prefixes) == ("jenkins.example.com", ("/",))
    (proxy,) = [t for t in p.transports if isinstance(t, HttpProxy)]
    assert proxy.upstream == "https://jenkins.example.com"


async def test_the_session_goes_out_as_a_cookie_header(env):
    _, cookie = env
    cookie.write_text("JSESSIONID.1a2b3c4d=abc\n")
    req = httpx.Request("GET", "https://jenkins.example.com/api/json")
    (await jenkins().credential.get(IDENT)).inject(req)
    assert req.headers["cookie"] == "JSESSIONID.1a2b3c4d=abc"


@pytest.mark.parametrize("path", [
    "/", "/api/json", "/api/xml", "/queue/api/json", "/queue/item/7/api/json", "/whoAmI/api/json",
    "/view/all/api/json", "/view/all/job/app/api/json",
    JOB, f"{JOB}/", f"{JOB}/api/json", f"{JOB}/wfapi/runs",
    f"{JOB}/42/", f"{JOB}/42/api/json", f"{JOB}/lastBuild/api/json", f"{JOB}/lastFailedBuild/consoleText",
    f"{JOB}/42/consoleText", f"{JOB}/42/logText/progressiveText", f"{JOB}/42/wfapi/describe",
    f"{JOB}/42/execution/node/17/wfapi/describe", f"{JOB}/42/execution/node/17/wfapi/log",
    f"{JOB}/42/testReport/api/json", f"{JOB}/42/testReport/com.example/FooTest/bar/api/json",
    f"{JOB}/42/artifact/build/report.html",
    # Names are names, whatever they spell; a branch's `/` is Jenkins's own %252F.
    "/job/build/api/json", "/job/script/42/consoleText", "/view/logout/api/json",
    "/job/app/job/feature%252Ffoo/42/consoleText", "/job/My%20App/api/json",
    "/job/job/job/view/api/json",
])
async def test_reads_on_the_allowlist_pass(env, path):
    assert await _allowed("GET", path)
    assert await _allowed("HEAD", path)


@pytest.mark.parametrize("method,path", [
    # Writes, whatever the path.
    ("POST", f"{JOB}/build"),
    ("POST", f"{JOB}/42/stop"),
    ("POST", f"{JOB}/42/replay/run"),
    ("POST", f"{JOB}/config.xml"),
    ("POST", f"{JOB}/42/api/json"),
    ("DELETE", JOB),
    # GETs that act or read secrets.
    ("GET", f"{JOB}/build"),
    ("GET", f"{JOB}/buildWithParameters"),
    ("GET", f"{JOB}/polling"),
    ("GET", "/buildByToken/build"),
    ("GET", "/git/notifyCommit"),
    ("GET", "/logout"),
    ("GET", f"{JOB}/config.xml"),
    ("GET", f"{JOB}/ws/.env"),
    ("GET", f"{JOB}/42/injectedEnvVars"),
    ("GET", "/manage/systemInfo"),
    ("GET", "/credentials/store/system"),
    ("GET", "/descriptorByName/x/checkScript"),
    ("GET", "/script"),
    ("GET", "/scriptText"),
    ("GET", "/manage/script"),
    ("GET", "/computer/agent-1/script"),
    ("GET", "/cli"),
    # Off the allowlist: plugin endpoints nobody vetted.
    ("GET", "/blue/rest/organizations/jenkins/pipelines/"),
    ("GET", "/pluginManager/api/json"),
    ("GET", "/crumbIssuer/api/json"),
    ("GET", f"{JOB}/42/replay"),
    ("GET", f"{JOB}/42/artifact"),
    ("GET", f"{JOB}/42/wfapi/inputSubmit"),
    ("GET", f"{JOB}/42/api/python"),
    ("GET", "/view/all/42/consoleText"),
    # Encodings and path tricks that would reach another route.
    ("GET", "/%73cript"),
    ("GET", "/%2573criptText"),
    ("GET", "/%25252525252573cript"),
    ("GET", "/manage/script;x"),
    ("GET", f"{JOB};jsessionid=x/42/consoleText"),
    ("GET", f"{JOB}/42/consoleText/..%2F..%2F..%2Fscript"),
    ("GET", f"{JOB}/../../script"),
    ("GET", "/job/a%2F..%2F..%2Fscript/api/json"),
    ("GET", "/job/a%252F..%252Fscript/api/json"),
    ("GET", "/job/%2e%2e/script"),
    ("GET", "/job//script"),
    ("GET", "/job\\..\\script"),
])
async def test_writes_and_unlisted_paths_are_refused(env, method, path):
    assert not await _allowed(method, path)


@pytest.mark.parametrize("query", ["token=t&cause=x", "TOKEN=t", "%74oken=t", "delay=0&token="])
async def test_a_trigger_token_is_refused_on_any_path(env, query):
    assert not await _allowed("GET", f"{JOB}/api/json", query=query)


async def test_other_queries_pass(env):
    assert await _allowed("GET", f"{JOB}/42/logText/progressiveText", query="start=1024")


async def test_a_refusal_tells_the_agent_why(env):
    denied = await _check("POST", f"{JOB}/build")
    assert "read-only" in denied.reason and f"{JOB}/build" in denied.reason
    denied = await _check("GET", "/blue/rest/")
    assert "console logs" in denied.reason


def test_a_context_path_is_stripped_and_required(env):
    assert jenkins_segments("/jenkins/job/app/api/json", "/jenkins") == ["job", "app", "api", "json"]
    assert jenkins_segments("/jenkins", "/jenkins/") == []
    assert jenkins_segments("/other/api/json", "/jenkins") is None
    assert jenkins_segments("/jenkinsfoo/api/json", "/jenkins") is None


async def test_a_context_path_controller(env):
    mp, _ = env
    mp.setenv("JENKINS_URL", "https://ci.example.com/jenkins/")
    req = lambda path: ForgeRequest(identity=IDENT, provider="jenkins", via="forge-proxy", method="GET",  # noqa: E731
                                    host="ci.example.com", path=path, kind="api")
    policy = jenkins().forge_policy
    assert (await policy.check(req("/jenkins/job/app/42/consoleText"))).allowed
    assert not (await policy.check(req("/jenkins/script"))).allowed
    assert not (await policy.check(req("/job/app/42/consoleText"))).allowed


async def test_writes_can_be_allowed_but_not_logout(env):
    mp, _ = env
    mp.setenv("JENKINS_ALLOW_WRITES", "true")
    assert await _allowed("POST", f"{JOB}/build")
    assert await _allowed("GET", f"{JOB}/config.xml")
    assert not await _allowed("GET", "/logout")
    assert not await _allowed("POST", "/%6cogout")
    assert not await _allowed("GET", "/manage/script;x")


def test_disabled_without_a_url(env):
    mp, _ = env
    mp.setenv("JENKINS_URL", "")
    p = jenkins()
    assert not p.enabled and p.transports == []


def test_through_agent_broker_reads_pass_and_refusals_carry_the_policy_header(env, monkeypatch):
    """The provider's http-proxy route end to end: the policy runs, then the cookie goes upstream."""
    _, cookie = env
    cookie.write_text("JSESSIONID.1a2b3c4d=abc\n")
    sent: list[tuple[str, str, str | None]] = []

    def upstream(req: httpx.Request) -> httpx.Response:
        sent.append((req.method, req.url.raw_path.decode(), req.headers.get("cookie")))
        return httpx.Response(200, text="Started by user\nFinished: SUCCESS\n")

    real = httpx.AsyncClient
    monkeypatch.setattr(http_proxy.httpx, "AsyncClient",
                        lambda **kw: real(transport=httpx.MockTransport(upstream), **kw))
    p = jenkins()
    (proxy,) = [t for t in p.transports if isinstance(t, HttpProxy)]
    app = FastAPI()
    app.include_router(proxy.routes(p, lambda: IDENT), prefix="/jenkins")
    client = TestClient(app)

    ok = client.get(f"/jenkins{JOB}/42/consoleText")
    assert ok.status_code == 200 and "Finished: SUCCESS" in ok.text
    refused = {
        "build": client.post(f"/jenkins{JOB}/build"),
        "trigger": client.get(f"/jenkins{JOB}/build", params={"token": "t"}),
        "config": client.get(f"/jenkins{JOB}/config.xml"),
        "workspace": client.get(f"/jenkins{JOB}/ws/.env"),
        "script": client.get("/jenkins/script"),
        "logout": client.get("/jenkins/logout"),
    }
    for what, r in refused.items():
        assert r.status_code == 403, what
        assert r.headers[DENY_HEADER], what
    assert sent == [("GET", f"{JOB}/42/consoleText", "JSESSIONID.1a2b3c4d=abc")]
