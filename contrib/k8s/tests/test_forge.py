"""kubectl and helm through the forge proxy: path parsing, KubePolicy, the credential and the transport."""

from __future__ import annotations

import json

import httpx
import pytest

from scooter_broker_lib.forge import ForgeRequest
from scooter_broker_lib.permissions import Permissions
from scooter_broker_lib.types import Identity
from scooter_contrib_k8s.auth import Endpoint
from scooter_contrib_k8s.broker_provider import forge_hosts
from scooter_contrib_k8s.config import ClusterConfig
from scooter_contrib_k8s.forge import ClusterLink, KubeCredential, KubePolicy, KubeTransport, parse

from conftest import CATALOG

CLUSTERS = {
    "home": ClusterConfig(name="home", auth={"type": "inCluster"}, impersonate="scooter-k8s"),
    "plain": ClusterConfig(name="plain", auth={"type": "inCluster"}),
}


@pytest.mark.parametrize("method,path,query,want", [
    ("GET", "/api/v1/namespaces/web/pods", "", dict(group="", resource="pods", namespace="web")),
    ("GET", "/api/v1/namespaces/web/pods/p1/log", "follow=true",
     dict(resource="pods", namespace="web", name="p1", subresource="log")),
    ("GET", "/api/v1/watch/namespaces/web/secrets", "", dict(resource="secrets", namespace="web", watch=True)),
    ("GET", "/api/v1/secrets", "watch=1", dict(resource="secrets", namespace="", watch=True)),
    ("PATCH", "/apis/apps/v1/namespaces/web/deployments/api", "dryRun=All&fieldManager=kubectl",
     dict(group="apps", resource="deployments", namespace="web", name="api", dry_run=True)),
    ("DELETE", "/api/v1/namespaces/web", "", dict(resource="namespaces", namespace="", name="web")),
    ("PUT", "/api/v1/namespaces/web/finalize", "", dict(resource="namespaces", name="web", subresource="finalize")),
    ("GET", "/version", "", dict(group=None)),
    ("GET", "/apis", "", dict(group=None)),
])
def test_parse(method, path, query, want):
    r = parse(method, path, query)
    for k, v in want.items():
        assert getattr(r, k) == v, (k, r)


@pytest.fixture
def policy():
    return KubePolicy(CLUSTERS, enforced=True)


def req(method: str, path: str, query: str = "", *, host: str = "home.k8s.scooter", via: str = "forge-proxy",
        body_params: dict | None = None):
    ident = Identity(conversation_id="conv", namespace="ns", service_account="sandbox")
    return ForgeRequest(identity=ident, provider="k8s", via=via, method=method, host=host,  # type: ignore[arg-type]
                        path=path, query=query, kind="api", body_params={} if body_params is None else body_params)


async def decide(policy, *a, **kw):
    return await policy.check(req(*a, **kw))


async def test_reads_pass_and_streams_are_refused(policy):
    assert (await decide(policy, "GET", "/api/v1/namespaces/web/pods")).allowed
    assert (await decide(policy, "GET", "/apis/apps/v1/deployments", "watch=true")).allowed
    assert (await decide(policy, "GET", "/openapi/v3")).allowed
    for sub in ("exec", "attach", "portforward"):
        d = await decide(policy, "POST", f"/api/v1/namespaces/web/pods/p/{sub}")
        assert not d.allowed and "k8s_exec" in d.reason
    # k8s_exec's own stream.
    assert (await decide(policy, "GET", "/api/v1/namespaces/web/pods/p/exec", via="mcp")).allowed
    assert not (await decide(policy, "GET", "/api/v1/namespaces/web/pods/p/attach", via="mcp")).allowed
    assert not (await decide(policy, "GET", "/api/v1/nodes/n1/proxy/metrics")).allowed
    assert not (await decide(policy, "GET", "/api/v1/pods", host="nope.k8s.scooter")).allowed
    assert not (await decide(policy, "POST", "/version")).allowed


async def test_writes_and_secret_reads_are_left_to_the_permissions(policy):
    for m, p in (("PATCH", "/apis/apps/v1/namespaces/web/deployments/api"), ("DELETE", "/api/v1/namespaces/web"),
                 ("GET", "/api/v1/namespaces/web/secrets/db")):
        assert (await decide(policy, m, p)).allowed
    closed = KubePolicy(CLUSTERS, enforced=False)
    for m, p, q in (("PATCH", "/apis/apps/v1/namespaces/web/deployments/api", ""),
                    ("GET", "/api/v1/namespaces/web/secrets/db", "")):
        d = await decide(closed, m, p, q)
        assert not d.allowed and "not loaded" in d.reason
    # A dry run is no change, and reads are reads.
    assert (await decide(closed, "PATCH", "/apis/apps/v1/namespaces/web/deployments/api", "dryRun=All")).allowed
    assert (await decide(closed, "GET", "/api/v1/pods")).allowed


async def test_secrets_are_read_by_name_only(policy):
    assert not (await decide(policy, "GET", "/api/v1/namespaces/web/secrets")).allowed
    assert not (await decide(policy, "GET", "/api/v1/secrets")).allowed
    assert not (await decide(policy, "GET", "/api/v1/watch/namespaces/web/secrets")).allowed
    assert policy.evaluate("home", parse("GET", "/api/v1/namespaces/web/secrets"), redacted=True).decision.allowed


async def test_helm_release_reads_pass(policy):
    lst = ("GET", "/api/v1/namespaces/web/secrets", "labelSelector=owner%3Dhelm%2Cname%3Dapi")
    for req in [lst, ("GET", "/api/v1/secrets", "labelSelector=owner%3Dhelm"),
                ("GET", "/api/v1/namespaces/web/secrets/sh.helm.release.v1.api.v3")]:
        d = await decide(policy, *req)
        assert d.allowed and not parse(*req).privileged, req
    assert not (await decide(policy, "GET", "/api/v1/namespaces/web/secrets", "labelSelector=app%3Dx")).allowed
    assert not (await decide(policy, "GET", "/api/v1/namespaces/web/secrets", "labelSelector=owner%3Dhelm&watch=1")).allowed


class FakeAuth:
    ttl = None

    def __init__(self, host="https://10.0.0.1:6443"):
        self.host = host
        self.built = 0

    async def endpoint(self):
        self.built += 1
        return Endpoint(server=self.host, token="real-token")


async def test_transport_sends_to_the_real_api_server():
    seen = []

    def handler(request):
        seen.append(request)
        return httpx.Response(200, json={"kind": "PodList"})

    link = ClusterLink(FakeAuth(), inner=httpx.MockTransport(handler))
    async with httpx.AsyncClient(transport=KubeTransport(link)) as c:
        r = await c.get("https://home.k8s.scooter/api/v1/pods?limit=5")
    assert r.status_code == 200
    (sent,) = seen
    assert str(sent.url) == "https://10.0.0.1:6443/api/v1/pods?limit=5"
    assert sent.headers["host"] == "10.0.0.1:6443"


def _helm_link(seen, secret_type="helm.sh/release.v1"):
    def handler(request):
        seen.append(request)
        if request.url.path.endswith("/secrets"):
            return httpx.Response(200, json={"kind": "SecretList", "items": []})
        return httpx.Response(200, json={"kind": "Secret", "type": secret_type, "data": {"release": "eA=="}})
    return ClusterLink(FakeAuth(), inner=httpx.MockTransport(handler))


async def test_transport_narrows_helm_lists_to_release_secrets():
    seen = []
    async with httpx.AsyncClient(transport=KubeTransport(_helm_link(seen))) as c:
        await c.get("https://home.k8s.scooter/api/v1/secrets",
                    params={"labelSelector": "owner=helm", "fieldSelector": "metadata.namespace!=x"})
        await c.get("https://home.k8s.scooter/api/v1/pods", params={"labelSelector": "owner=helm"})
    helm, pods = seen
    assert helm.url.params.get_list("fieldSelector") == ["metadata.namespace!=x,type=helm.sh/release.v1"]
    assert "fieldSelector" not in pods.url.params


async def test_transport_refuses_a_named_secret_that_is_not_a_release():
    url = "https://home.k8s.scooter/api/v1/namespaces/web/secrets/sh.helm.release.v1.api.v1"
    seen = []
    async with httpx.AsyncClient(transport=KubeTransport(_helm_link(seen))) as c:
        ok = await c.get(url, headers={"Accept": "application/vnd.kubernetes.protobuf"})
    assert ok.status_code == 200 and ok.json()["type"] == "helm.sh/release.v1"
    assert seen[0].headers["accept"] == "application/json"
    async with httpx.AsyncClient(transport=KubeTransport(_helm_link([], "Opaque"))) as c:
        bad = await c.get(url)
    assert bad.status_code == 403 and bad.json()["kind"] == "Status"
    assert "eA==" not in bad.text


async def test_credential_impersonates_only_privileged_calls(policy):
    links = {n: ClusterLink(FakeAuth()) for n in CLUSTERS}
    cred = KubeCredential(CLUSTERS, links, policy)

    async def headers(*a, **kw):
        r = req(*a, **kw)
        return json.loads((await cred.get(r.identity, r)).value)

    assert await headers("GET", "/api/v1/namespaces/web/pods") == {"Authorization": "Bearer real-token"}
    assert await headers("PATCH", "/api/v1/namespaces/web/pods/p") == {
        "Authorization": "Bearer real-token",
        "Impersonate-User": "scooter-k8s",
        "Impersonate-Extra-scooter-conversation": "conv",
    }
    assert "Impersonate-User" not in await headers("PATCH", "/api/v1/namespaces/web/pods/p",
                                                   host="plain.k8s.scooter")


def test_forge_hosts_strip_client_impersonation():
    fh = forge_hosts({"home": ClusterLink(FakeAuth())})
    assert [h.host for h in fh.hosts] == ["home.k8s.scooter"]
    assert fh.drop_header_prefixes == ("impersonate-",)
    assert "k8s_exec" in fh.upgrade_refusal
    # dryRun is a query parameter, so bodies of any type keep it known.
    assert fh.body_params is False
    assert fh.error_body(403, "no") == {
        "kind": "Status", "apiVersion": "v1", "metadata": {}, "status": "Failure",
        "message": "no", "reason": "Forbidden", "code": 403,
    }


# --- the shipped catalog, as the proxy sees requests (contrib/k8s/permissions.nix) ---

CAT = Permissions.from_json("k8s", CATALOG)


@pytest.mark.parametrize("method,path,query,want", [
    ("GET", "/api/v1/namespaces/web/pods", "", ("allow", ["home.read"])),
    ("GET", "/version", "", ("allow", ["home.read"])),
    ("GET", "/api/v1/namespaces/web/secrets/db", "", ("ask", ["home.read", "home.secrets.read"])),
    ("GET", "/api/v1/namespaces/web/secrets/sh.helm.release.v1.api.v3", "", ("allow", ["home.read", "home.secrets.helm"])),
    ("GET", "/api/v1/namespaces/web/secrets", "labelSelector=owner%3Dhelm", ("allow", ["home.read", "home.secrets.helm"])),
    ("GET", "/api/v1/secrets", "labelSelector=owner%3Dhelm", ("allow", ["home.read", "home.secrets.helm.all"])),
    ("GET", "/api/v1/secrets", "", ("allow", ["home.read", "home.secrets.helm.all"])),
    ("PATCH", "/apis/apps/v1/namespaces/web/deployments/api", "", ("ask", ["home.deployments.restart", "home.write"])),
    ("POST", "/api/v1/namespaces/web/configmaps", "", ("ask", ["home.configmaps.write", "home.write"])),
    ("PATCH", "/apis/apps/v1/namespaces/web/deployments/api/scale", "", ("ask", ["home.scale", "home.write"])),
    ("DELETE", "/api/v1/namespaces/web/pods/p", "", ("ask", ["home.pods.delete", "home.write"])),
    ("PUT", "/apis/apps/v1/namespaces/web/deployments/api/scale", "dryRun=All", ("allow", ["home.read"])),
    ("PATCH", "/apis/apps/v1/namespaces/web/deployments/api", "dryRun=All", ("allow", ["home.read"])),
    ("DELETE", "/api/v1/namespaces/web/secrets/sh.helm.release.v1.api.v3", "", ("ask", ["home.write"])),
    ("POST", "/api/v1/namespaces", "", ("ask", ["home.write.cluster"])),
    ("DELETE", "/api/v1/namespaces/web", "", ("ask", ["home.write.cluster"])),
    ("PUT", "/api/v1/namespaces/web/finalize", "", ("ask", ["home.write.cluster"])),
    ("DELETE", "/apis/rbac.authorization.k8s.io/v1/clusterroles/admin", "", ("ask", ["home.write.cluster"])),
    ("GET", "/api/v1/namespaces/web/pods/p/exec", "command=ls", ("deny", ["home.exec", "home.read"])),
    ("POST", "/api/v1/namespaces/web/pods/p/attach", "", ("deny", [])),
    # A dry run is no way around exec.
    ("POST", "/api/v1/namespaces/web/pods/p/exec", "dryRun=All", ("deny", ["home.exec", "home.read"])),
])
def test_the_catalog_classifies_kubectl_requests(method, path, query, want):
    r = req(method, path, query)
    assert (CAT.effect(r).effect, CAT.classify(r)) == want


def test_the_catalog_scopes_by_namespace_and_name():
    assert CAT.scopes(req("GET", "/api/v1/namespaces/web/secrets/db"))["home.secrets.read"] == {"namespace": "web", "name": "db"}
    assert CAT.scopes(req("DELETE", "/apis/apps/v1/namespaces/web/deployments/api"))["home.write"] == {"namespace": "web"}


def test_a_narrow_capability_decides_only_once_a_rule_raises_it():
    scale = req("PATCH", "/apis/apps/v1/namespaces/web/deployments/api/scale")
    # Shipped below `write`, so a `write` approval still covers a scale.
    assert CAT.effect(scale).capabilities == ("home.write",)
    raised = Permissions.from_json("k8s", {**CATALOG, "rules": {**CATALOG["rules"], "home.scale": {"effect": "allow", "priority": 10}}})
    assert raised.effect(scale).effect == "allow"
    assert raised.effect(req("PATCH", "/apis/apps/v1/namespaces/web/deployments/api")).effect == "ask"
    assert CAT.scopes(req("DELETE", "/api/v1/namespaces/web/pods/p"))["home.pods.delete"] == {"namespace": "web"}


def test_exec_is_for_the_tool_alone():
    assert CAT.effect(req("GET", "/api/v1/namespaces/web/pods/p/exec", "command=ls", via="mcp")).effect == "ask"


async def test_protected_namespaces_close_exec_and_secret_reads_to_every_path():
    guarded = {"home": ClusterConfig(name="home", auth={"type": "inCluster"}, protected_namespaces=("scooter", "kube-*"))}
    policy = KubePolicy(guarded, enforced=True)
    for ns in ("scooter", "kube-system"):
        for m, p, via in (("GET", f"/api/v1/namespaces/{ns}/pods/p/exec", "mcp"),
                          ("GET", f"/api/v1/namespaces/{ns}/secrets/db", "forge-proxy"),
                          ("GET", f"/api/v1/namespaces/{ns}/secrets/db", "mcp")):
            d = await decide(policy, m, p, via=via)
            assert not d.allowed and "protectedNamespaces" in d.reason, (ns, p, via)
    # Reads that hide values, Helm's releases and other namespaces are untouched.
    assert policy.evaluate("home", parse("GET", "/api/v1/namespaces/scooter/secrets/db"), redacted=True).decision.allowed
    assert (await decide(policy, "GET", "/api/v1/namespaces/scooter/secrets/sh.helm.release.v1.api.v3")).allowed
    assert (await decide(policy, "GET", "/api/v1/namespaces/scooter/pods")).allowed
    assert (await decide(policy, "GET", "/api/v1/namespaces/web/pods/p/exec", via="mcp")).allowed
    assert (await decide(policy, "GET", "/api/v1/namespaces/web/secrets/db")).allowed
