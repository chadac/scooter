"""tokenproxy providers: one per TOKENPROXY_PROVIDERS entry, its intercepted host, and its re-read token."""

from __future__ import annotations

import importlib
import json

import httpx
import pytest

from scooter_broker_lib import registry
from scooter_broker_lib.forge import ForgeRequest, MethodAllowList, find_forge_hosts
from scooter_broker_lib.transports.http_proxy import HttpProxy
from scooter_broker_lib.types import Identity

IDENT = Identity(conversation_id="c", namespace="ns", service_account="sa")

PROVIDERS = {
    "billing": {"url": "https://billing.example.com/", "apiPrefixes": ["/v1/"], "credential": {"kind": "bearer"}},
    "metrics": {"url": "https://metrics.example.com", "apiPrefixes": ["/"],
                "credential": {"kind": "header", "headerName": "X-Api-Key"}},
    "inventory": {"url": "http://inventory.tools.svc.cluster.local:8080", "apiPrefixes": ["/"],
                  "methods": ["GET", "HEAD", "OPTIONS"], "credential": {"kind": "none"}},
}


@pytest.fixture
def tokens(monkeypatch, tmp_path):
    from broker.config import settings
    import broker.providers.tokenproxy as m

    monkeypatch.setattr(settings, "tokenproxy_providers", json.dumps(PROVIDERS))
    monkeypatch.setattr(settings, "tokenproxy_dir", str(tmp_path))
    importlib.reload(m)
    try:
        yield tmp_path
    finally:
        for name in PROVIDERS:
            registry._REGISTRY.pop(f"tokenproxy:{name}", None)


def build(name: str):
    return registry._REGISTRY[f"tokenproxy:{name}"]()


def test_a_provider_per_entry_named_for_its_contrib(tokens):
    p = build("billing")
    assert p.enabled and p.name == "billing"
    (h,) = find_forge_hosts(p).hosts
    assert (h.host, h.api_prefixes) == ("billing.example.com", ("/v1/",))
    (proxy,) = [t for t in p.transports if isinstance(t, HttpProxy)]
    assert proxy.upstream == "https://billing.example.com"


def test_plain_http_skips_the_forge_proxy(tokens):
    p = build("inventory")
    assert find_forge_hosts(p) is None
    (proxy,) = p.transports
    assert isinstance(proxy, HttpProxy) and proxy.upstream == "http://inventory.tools.svc.cluster.local:8080"


async def test_kind_none_sends_no_credential(tokens):
    req = httpx.Request("GET", "http://inventory.tools.svc.cluster.local:8080/items")
    (await build("inventory").credential.get(IDENT)).inject(req)
    assert "authorization" not in req.headers


def test_no_methods_means_no_policy(tokens):
    assert build("billing").forge_policy is None


async def test_methods_become_an_allow_list_named_for_the_contrib(tokens):
    policy = build("inventory").forge_policy
    assert isinstance(policy, MethodAllowList)
    fr = ForgeRequest(identity=IDENT, provider="inventory", via="forge-proxy", method="DELETE",
                      host="inventory.tools.svc.cluster.local", path="/items/1", kind="api")
    d = await policy.check(fr)
    assert not d.allowed and d.reason == "DELETE not allowed: inventory is limited to GET, HEAD, OPTIONS"


def test_none_without_config(monkeypatch):
    from broker.config import settings
    import broker.providers.tokenproxy as m

    monkeypatch.setattr(settings, "tokenproxy_providers", "{}")
    importlib.reload(m)
    assert not [k for k in registry._REGISTRY if k.startswith("tokenproxy:")]


async def test_token_is_reread_and_sent_in_the_configured_header(tokens):
    p = build("metrics")
    req = httpx.Request("GET", "https://metrics.example.com/q")
    (await p.credential.get(IDENT)).inject(req)
    assert "x-api-key" not in req.headers

    (tokens / "metrics").mkdir()
    (tokens / "metrics" / "token").write_text("k1\n")
    assert (await p.credential.get(IDENT)).value == "k1"
    (tokens / "metrics" / "token").write_text("k2")
    req = httpx.Request("GET", "https://metrics.example.com/q")
    (await p.credential.get(IDENT)).inject(req)
    assert req.headers["x-api-key"] == "k2" and "authorization" not in req.headers


def test_mounts_under_its_name(tokens):
    from broker.core.app import create_app

    paths = create_app().openapi()["paths"]
    assert any(p.startswith("/billing/") for p in paths), f"mounted: {sorted(paths)}"


E2E = """
import httpx
from fastapi.testclient import TestClient

from broker.core.app import create_app
from broker.core.auth import authenticate
from scooter_broker_lib.types import Identity

seen = {}
real = httpx.AsyncClient

def handler(req):
    seen.update(url=str(req.url), auth=req.headers.get("authorization"))
    return httpx.Response(200, json={"ok": True})

httpx.AsyncClient = lambda **kw: real(transport=httpx.MockTransport(handler), **kw)
app = create_app()
app.dependency_overrides[authenticate] = lambda: Identity(conversation_id="c", namespace="ns", service_account="sa")
resp = TestClient(app).get("/billing/v1/invoices")
assert resp.status_code == 200, (resp.status_code, resp.text)
print(seen["url"], seen["auth"])
"""


def test_create_app_alone_serves_it_end_to_end(tmp_path):
    # A fresh interpreter, so nothing in this test process has imported or reloaded the module.
    import os
    import subprocess
    import sys

    (tmp_path / "billing").mkdir()
    (tmp_path / "billing" / "token").write_text("s3cret\n")
    env = {**os.environ, "TOKENPROXY_PROVIDERS": json.dumps({"billing": PROVIDERS["billing"]}),
           "TOKENPROXY_DIR": str(tmp_path)}
    out = subprocess.run([sys.executable, "-c", E2E], env=env, capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stderr
    assert out.stdout.strip() == "https://billing.example.com/v1/invoices Bearer s3cret"


def test_refresh_opts_into_the_host_refresh(monkeypatch, tmp_path):
    from broker.config import settings
    import broker.providers.tokenproxy as m
    from scooter_broker_lib.sources.refreshing import RefreshingTokenSource

    monkeypatch.setenv("CREDENTIAL_REFRESH_URL", "http://host.example.com:47321")
    spec = {"url": "https://sso.example.com", "apiPrefixes": ["/"],
            "credential": {"kind": "bearer"}}
    monkeypatch.setattr(settings, "tokenproxy_providers", json.dumps({"sso": spec, **PROVIDERS}))
    monkeypatch.setattr(settings, "tokenproxy_dir", str(tmp_path))
    monkeypatch.setattr(settings, "tokenproxy_refresh", json.dumps({"sso": {"name": "sso-tokens", "key": "session"}}))
    importlib.reload(m)
    try:
        src = registry._REGISTRY["tokenproxy:sso"]().credential
        assert isinstance(src, RefreshingTokenSource)
        assert src.endpoint == "http://host.example.com:47321/sso-tokens/session"
        assert src.path == tmp_path / "sso" / "token"
        assert type(build("billing").credential).__name__ == "FileTokenSource"
    finally:
        for name in ("sso", *PROVIDERS):
            registry._REGISTRY.pop(f"tokenproxy:{name}", None)


E2E_REFRESH = """
import os
import httpx
from fastapi.testclient import TestClient

from broker.core.app import create_app
from broker.core.auth import authenticate
from scooter_broker_lib.types import Identity

token = os.environ["TOKEN_FILE"]
seen = []
real = httpx.AsyncClient

def handler(req):
    if req.url.host == "host.example.com":
        # The host signs the user in and the new value reaches the mounted Secret.
        seen.append("POST " + req.url.path)
        open(token, "w").write("new")
        return httpx.Response(202)
    seen.append(req.headers.get("authorization"))
    ok = req.headers.get("authorization") == "Bearer new"
    return httpx.Response(200 if ok else 401, json={"ok": ok})

httpx.AsyncClient = lambda **kw: real(transport=httpx.MockTransport(handler), **kw)
app = create_app()
app.dependency_overrides[authenticate] = lambda: Identity(conversation_id="c", namespace="ns", service_account="sa")
resp = TestClient(app).get("/sso/v1/me")
assert resp.status_code == 200, (resp.status_code, resp.text)
print(seen)
"""


def test_a_refused_token_is_refreshed_end_to_end(tmp_path):
    import os
    import subprocess
    import sys

    (tmp_path / "sso").mkdir()
    (tmp_path / "sso" / "token").write_text("old\n")
    spec = {"url": "https://sso.example.com", "apiPrefixes": ["/"],
            "credential": {"kind": "bearer"}}
    env = {**os.environ, "TOKENPROXY_PROVIDERS": json.dumps({"sso": spec}), "TOKENPROXY_DIR": str(tmp_path),
           "TOKENPROXY_REFRESH": json.dumps({"sso": {"name": "sso-tokens", "key": "session"}}),
           "CREDENTIAL_REFRESH_URL": "http://host.example.com:47321", "CREDENTIAL_REFRESH_TIMEOUT": "10",
           "TOKEN_FILE": str(tmp_path / "sso" / "token")}
    out = subprocess.run([sys.executable, "-c", E2E_REFRESH], env=env, capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stderr
    assert out.stdout.strip() == "['Bearer old', 'POST /sso-tokens/session', 'Bearer new']"


READ_ONLY_E2E = """
import httpx
from fastapi.testclient import TestClient

from broker.core.app import create_app
from broker.core.auth import authenticate
from scooter_broker_lib.types import Identity

sent = []
real = httpx.AsyncClient

def handler(req):
    sent.append(req.method)
    return httpx.Response(200, json={"ok": True})

httpx.AsyncClient = lambda **kw: real(transport=httpx.MockTransport(handler), **kw)
app = create_app()
app.dependency_overrides[authenticate] = lambda: Identity(conversation_id="c", namespace="ns", service_account="sa")
client = TestClient(app)
denied = client.post("/inventory/items", json={"name": "x"})
assert denied.status_code == 403, (denied.status_code, denied.text)
assert client.get("/inventory/items").status_code == 200
print(denied.headers["x-scooter-policy"], "|", ",".join(sent))
"""


def test_a_plain_http_read_only_api_refuses_writes_end_to_end(tmp_path):
    import os
    import subprocess
    import sys

    env = {**os.environ, "TOKENPROXY_PROVIDERS": json.dumps({"inventory": PROVIDERS["inventory"]}),
           "TOKENPROXY_DIR": str(tmp_path)}
    out = subprocess.run([sys.executable, "-c", READ_ONLY_E2E], env=env, capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stderr
    assert out.stdout.strip() == "POST not allowed: inventory is limited to GET, HEAD, OPTIONS | GET"


E2E_SESSION = """
import json
import os
import httpx
from fastapi.testclient import TestClient

from broker.core.app import create_app
from broker.core.auth import authenticate
from scooter_broker_lib.sources.custom import DelegatingSource, register_credential_source
from scooter_broker_lib.types import Identity

# What a contrib's entry-point module would register: an SSO gateway sends an expired
# session to sign in rather than answering 401.
@register_credential_source("sign-in-redirect")
class SignInRedirect(DelegatingSource):
    def refused(self, response):
        return response.status_code == 302 or super().refused(response)

token = os.environ["TOKEN_FILE"]
seen = []
real = httpx.AsyncClient

def handler(req):
    if req.url.host == "host.example.com":
        seen.append("POST " + req.url.path)
        open(token, "w").write(json.dumps({"Cookie": "session=new", "User-Agent": "Browser/2"}))
        return httpx.Response(202)
    seen.append(req.headers.get("cookie") + " " + req.headers.get("user-agent"))
    if req.headers.get("cookie") != "session=new":
        return httpx.Response(302, headers={"location": "https://sso.example.com/authorize"})
    return httpx.Response(200, json={"dags": []})

httpx.AsyncClient = lambda **kw: real(transport=httpx.MockTransport(handler), **kw)
app = create_app()
app.dependency_overrides[authenticate] = lambda: Identity(conversation_id="c", namespace="ns", service_account="sa")
resp = TestClient(app).get("/pipelines/api/v1/dags")
assert resp.status_code == 200, (resp.status_code, resp.text)
print(seen)
"""


def test_a_contrib_credential_source_decides_when_to_refresh_end_to_end(tmp_path):
    import os
    import subprocess
    import sys

    (tmp_path / "pipelines").mkdir()
    (tmp_path / "pipelines" / "token").write_text(json.dumps({"Cookie": "session=old", "User-Agent": "Browser/1"}))
    spec = {"url": "https://pipelines.example.com", "apiPrefixes": ["/api/"], "methods": ["GET", "HEAD", "OPTIONS"],
            "credential": {"kind": "multi-header", "source": "sign-in-redirect"}}
    env = {**os.environ, "TOKENPROXY_PROVIDERS": json.dumps({"pipelines": spec}), "TOKENPROXY_DIR": str(tmp_path),
           "TOKENPROXY_REFRESH": json.dumps({"pipelines": {"name": "pipelines-session", "key": "token"}}),
           "CREDENTIAL_REFRESH_URL": "http://host.example.com:47321", "CREDENTIAL_REFRESH_TIMEOUT": "10",
           "TOKEN_FILE": str(tmp_path / "pipelines" / "token")}
    out = subprocess.run([sys.executable, "-c", E2E_SESSION], env=env, capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stderr
    assert out.stdout.strip() == (
        "['session=old Browser/1', 'POST /pipelines-session/token', 'session=new Browser/2']")


PERMISSIONS_E2E = """
import httpx
from fastapi.testclient import TestClient

from broker.core.app import create_app
from broker.core.auth import authenticate
from scooter_broker_lib.types import Identity

sent = []
real = httpx.AsyncClient

def handler(req):
    sent.append(req.url.path)
    return httpx.Response(200, json={"ok": True})

httpx.AsyncClient = lambda **kw: real(transport=httpx.MockTransport(handler), **kw)
app = create_app()
app.dependency_overrides[authenticate] = lambda: Identity(conversation_id="c", namespace="ns", service_account="sa")
client = TestClient(app)
for path in ("Admin/ApiKeys", "admin/apikeys", "ADMIN/APIKEYS/7", "Plugins/x/Configuration", "Items"):
    print(path, client.get(f"/media/{path}").status_code)
print(",".join(sent))
"""

MEDIA_PERMISSIONS = {
    "capabilities": {
        "read": {"match": [{"method": "GET|HEAD|OPTIONS"}]},
        "admin.secrets": {"match": [{"path": "/Admin/ApiKeys{,/**}"},
                                    {"method": "GET", "path": "/Plugins/*/Configuration"}]},
    },
    "rules": {"read": "allow", "admin.secrets": "deny"},
    "unclassified": "deny",
}


def _media_env(tmp_path, digest: str | None = None) -> dict:
    import hashlib
    import os

    doc = json.dumps(MEDIA_PERMISSIONS).encode()
    (tmp_path / "perms").mkdir()
    (tmp_path / "perms" / "media.json").write_bytes(doc)
    spec = {"url": "http://media.tools.svc.cluster.local:8096", "apiPrefixes": ["/"],
            "credential": {"kind": "header", "headerName": "X-Api-Key"}}
    return {**os.environ, "TOKENPROXY_PROVIDERS": json.dumps({"media": spec}), "TOKENPROXY_DIR": str(tmp_path),
            "PERMISSIONS": '["media"]', "PERMISSIONS_DIR": str(tmp_path / "perms"),
            "PERMISSIONS_SHA256": json.dumps({"media": digest or hashlib.sha256(doc).hexdigest()})}


def test_a_mixed_case_path_glob_denies_every_casing_of_the_request_end_to_end(tmp_path):
    import subprocess
    import sys

    out = subprocess.run([sys.executable, "-c", PERMISSIONS_E2E], env=_media_env(tmp_path),
                         capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stderr
    assert out.stdout.splitlines() == [
        "Admin/ApiKeys 403", "admin/apikeys 403", "ADMIN/APIKEYS/7 403", "Plugins/x/Configuration 403", "Items 200", "/Items",
    ]


STALE_E2E = """
from scooter_broker_lib.permissions import await_permission_files

# No wait: the mount never changes here.
await_permission_files.__defaults__ = (0.0,)
from broker.core.app import create_app
create_app()
"""


def test_a_stale_permissions_file_stops_the_broker_end_to_end(tmp_path):
    import subprocess
    import sys

    env = _media_env(tmp_path, digest="0" * 64)
    out = subprocess.run([sys.executable, "-c", STALE_E2E], env=env,
                         capture_output=True, text=True, timeout=120)
    assert out.returncode != 0 and "permissions files ['media']" in out.stderr, out.stderr
