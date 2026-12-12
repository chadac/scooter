"""The tools' path: KubeGateway applies KubePolicy and the permissions, as the proxy does, then the credential."""

from __future__ import annotations

import json

import httpx
import pytest

from scooter_broker_lib.approvals import Approver
from scooter_contrib_k8s.kube import K8sError, Resource, _exit_code, asking

from conftest import IDENT, OWNER, make_stack

CM = Resource("v1", "ConfigMap", "configmaps", True)
NS = Resource("v1", "Namespace", "namespaces", False)
SECRET = Resource("v1", "Secret", "secrets", True)
DEPLOY = Resource("apps/v1", "Deployment", "deployments", True)


def impersonated(r: httpx.Request) -> bool:
    return r.headers.get("impersonate-user") == "scooter-k8s"


async def test_reads_go_as_the_broker(stack):
    with stack.tool("k8s_list"):
        await stack.kube.list(CM, "web", label_selector="app=x", limit=5)
    (sent,) = stack.api.seen
    assert str(sent.url) == "https://10.0.0.1:6443/base/api/v1/namespaces/web/configmaps?labelSelector=app%3Dx&limit=5"
    assert sent.headers["authorization"] == "Bearer real-token"
    assert not any(k.startswith("impersonate-") for k in sent.headers)


async def test_a_write_raises_one_card_with_the_diff_and_allow_once_covers_its_retry(stack):
    body = {"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": "c", "namespace": "web"}}
    with stack.tool(), asking("k8s_apply of 1 object on cluster home", "data.x: 1 → 2"):
        with pytest.raises(K8sError, match="403 .*ask:.*home.write needs approval for k8s_apply of 1 object") as e:
            await stack.kube.apply(CM, body, dry_run=False)
        assert stack.api.writes() == []
        (card,) = stack.cards.raised
        assert 'namespace = "web"' in card["message"] and "data.x: 1 → 2" in card["message"]
        await stack.asks.approvals.answer(stack.card_id(e.value), "approve-once", Approver(id=OWNER))
        await stack.kube.apply(CM, body, dry_run=False)
        (sent,) = stack.api.writes()
        assert impersonated(sent) and sent.headers["impersonate-extra-scooter-conversation"] == "conv"
        # Used up.
        with pytest.raises(K8sError, match="ask:"):
            await stack.kube.apply(CM, body, dry_run=False)


async def test_a_dry_run_is_a_read(stack):
    with stack.tool():
        await stack.kube.apply(CM, {"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": "c", "namespace": "web"}},
                               dry_run=True)
        await stack.kube.delete(NS, "web", None, dry_run=True)
    assert len(stack.api.writes()) == 2 and not stack.cards.raised


async def test_one_card_covers_every_object_of_an_apply(stack):
    objs = [(CM, {"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": "c", "namespace": "web"}}),
            (NS, {"apiVersion": "v1", "kind": "Namespace", "metadata": {"name": "web"}})]
    with stack.tool():
        with pytest.raises(K8sError) as e:
            await stack.kube.apply_all(objs, dry_run=False)
        (card,) = stack.cards.raised
        assert "k8s:home.write (" in card["message"] and "k8s:home.write.cluster (" in card["message"]
        await stack.asks.approvals.answer(stack.card_id(e.value), "approve", Approver(id=OWNER))
        await stack.kube.apply_all(objs, dry_run=False)
    assert len(stack.api.writes()) == 2


async def test_an_approval_for_a_namespace_covers_later_writes_there(stack):
    with stack.tool("k8s_scale"):
        with pytest.raises(K8sError) as e:
            await stack.kube.patch(DEPLOY, "api", "web", {"spec": {"replicas": 3}}, dry_run=False)
        await stack.asks.approvals.answer(stack.card_id(e.value), "approve", Approver(id=OWNER))
        await stack.kube.patch(DEPLOY, "api", "web", {"spec": {"replicas": 4}}, dry_run=False)
        await stack.kube.delete(CM, "c", "web", dry_run=False)
        with pytest.raises(K8sError, match="ask:"):
            await stack.kube.delete(CM, "c", "other", dry_run=False)


async def test_a_restart_once_ignores_its_timestamp(stack, monkeypatch):
    from scooter_contrib_k8s import kube as kmod
    monkeypatch.setattr(kmod, "_now", lambda: "2026-01-01T00:00:00+00:00")
    with stack.tool("k8s_rollout_restart"):
        with pytest.raises(K8sError) as e:
            await stack.kube.restart(DEPLOY, "api", "web", dry_run=False)
        await stack.asks.approvals.answer(stack.card_id(e.value), "approve-once", Approver(id=OWNER))
        monkeypatch.setattr(kmod, "_now", lambda: "2026-01-01T00:00:09+00:00")
        await stack.kube.restart(DEPLOY, "api", "web", dry_run=False)
    assert "00:00:09" in stack.api.writes()[0].content.decode()


async def test_a_secret_read_asks_unless_redacted(stack):
    with stack.tool("k8s_secret_reveal"):
        with pytest.raises(K8sError, match="home.secrets.read needs approval"):
            await stack.kube.get(SECRET, "db", "web")
        with pytest.raises(K8sError, match="can't be listed"):
            await stack.kube.list(SECRET, "web")
        assert stack.api.seen == []
        await stack.kube.list(SECRET, "web", redacted=True)
        await stack.kube.get(SECRET, "db", "web", redacted=True)
    assert len(stack.api.seen) == 2 and not any(impersonated(r) for r in stack.api.seen)
    assert 'name = "db"' in stack.cards.raised[0]["message"]


async def test_a_secret_read_approval_covers_only_the_keys_on_its_card(stack):
    keys = lambda *k: asking("k8s_secret_reveal", scope={"keys": sorted(k) or "*"})  # noqa: E731
    with stack.tool("k8s_secret_reveal"):
        with keys("password"), pytest.raises(K8sError) as e:
            await stack.kube.get(SECRET, "db", "web")
        assert 'keys = ["password"]' in stack.cards.raised[0]["message"]
        await stack.asks.approvals.answer(stack.card_id(e.value), "approve", Approver(id=OWNER))
        with keys("password"):
            await stack.kube.get(SECRET, "db", "web")
        # Another key, or every key, asks again.
        for other in (keys("user"), keys("password", "user"), keys()):
            with other, pytest.raises(K8sError, match="ask:"):
                await stack.kube.get(SECRET, "db", "web")
        # Asked ahead: a glob over key names.
        req = await stack.asks.request(IDENT, "k8s", "home.secrets.read",
                                       {"namespace": "web", "name": "db", "keys": ["pg-*"]}, 30, "reads")
        await stack.asks.approvals.answer(req.id, "approve", Approver(id=OWNER))
        with keys("pg-user", "pg-password"):
            await stack.kube.get(SECRET, "db", "web")
        with keys(), pytest.raises(K8sError, match="ask:"):
            await stack.kube.get(SECRET, "db", "web")


async def test_a_redacted_read_follows_the_read_rule():
    s = await make_stack(rules={"home.read": "deny"})
    with s.tool("k8s_get"), pytest.raises(K8sError, match="home.read is deny"):
        await s.kube.get(SECRET, "db", "web", redacted=True)
    await s.asks.approvals._engine.dispose()


async def test_exec_is_scoped_by_labels_container_and_argv(stack):
    stack.api.routes["/api/v1/namespaces/web/pods/db-0"] = {
        "metadata": {"labels": {"app": "db", "pod-template-hash": "x1"}}, "spec": {"containers": [{"name": "pg"}]}}
    stack.api.routes["/api/v1/namespaces/web/pods/db-1"] = {
        "metadata": {"labels": {"app": "db", "pod-template-hash": "x2"}}, "spec": {"containers": [{"name": "pg"}]}}
    path = "/api/v1/namespaces/web/pods/{}/exec"
    argv = lambda *a: [("command", x) for x in a] + [("stdout", "true")]  # noqa: E731
    with stack.tool("k8s_exec"):
        with pytest.raises(K8sError) as e:
            await stack.kube._gw.stream("home", path.format("db-0"), argv("psql", "-c", "select count(*) from t"))
        msg = stack.cards.raised[0]["message"]
        assert 'container = "pg"' in msg and "app=db" in msg and "count([*])" in msg
        await stack.asks.approvals.answer(stack.card_id(e.value), "approve", Approver(id=OWNER))
        url, headers, _ = await stack.kube._gw.stream("home", path.format("db-0"), argv("psql", "-c", "select count(*) from t"))
        assert url.startswith("wss://10.0.0.1:6443/base/api/v1/") and headers["Impersonate-User"] == "scooter-k8s"
        # `*` in the approved argv is literal, and the pod's own labels were approved.
        for pod, args in (("db-0", ("psql", "-c", "select count(x) from t")), ("db-1", ("psql", "-c", "select count(*) from t"))):
            with pytest.raises(K8sError, match="ask:"):
                await stack.kube._gw.stream("home", path.format(pod), argv(*args))
        # Asked ahead: any db pod, a glob in the argv.
        req = await stack.asks.request(IDENT, "k8s", "home.exec", {
            "namespace": "web", "labels": "app=db", "container": "pg", "argv": ["psql", "-c", "select * from *"]},
            30, "checks")
        await stack.asks.approvals.answer(req.id, "approve", Approver(id=OWNER))
        await stack.kube._gw.stream("home", path.format("db-1"), argv("psql", "-c", "select * from t"))
        with pytest.raises(K8sError, match="ask:"):
            await stack.kube._gw.stream("home", path.format("db-1"), argv("sh", "-c", "select * from t"))


async def test_outside_a_tool_call_only_the_brokers_own_reads_go():
    s = await make_stack()
    await s.kube.list(CM, "web")
    with pytest.raises(K8sError, match="only a tool call"):
        await s.kube.delete(CM, "c", "web", dry_run=False)
    await s.asks.approvals._engine.dispose()


async def test_without_permissions_loaded_writes_exec_and_secrets_are_closed():
    s = await make_stack(enforced=False)
    with s.tool():
        with pytest.raises(K8sError, match="permissions is not loaded"):
            await s.kube.delete(CM, "c", "web", dry_run=False)
        with pytest.raises(K8sError, match="permissions is not loaded"):
            await s.kube.get(SECRET, "db", "web")
        await s.kube.list(CM, "web")
    await s.asks.approvals._engine.dispose()


async def test_api_errors_carry_the_status_message(stack):
    stack.api.routes["/api/v1/namespaces/web/configmaps/gone"] = httpx.Response(
        404, json={"kind": "Status", "message": 'configmaps "gone" not found'})
    with pytest.raises(K8sError, match='404 configmaps "gone" not found') as e:
        await stack.kube.get(CM, "gone", "web")
    assert e.value.status == 404


async def test_aggregated_discovery(stack):
    stack.api.routes["/api"] = httpx.Response(200, json={"kind": "APIGroupDiscoveryList", "items": [
        {"metadata": {"name": ""}, "versions": [{"version": "v1", "resources": [
            {"resource": "pods", "responseKind": {"kind": "Pod"}, "scope": "Namespaced", "shortNames": ["po"]}]}]}]})
    stack.api.routes["/apis"] = httpx.Response(200, json={"kind": "APIGroupDiscoveryList", "items": [
        {"metadata": {"name": "apps"}, "versions": [
            {"version": "v1", "resources": [{"resource": "deployments", "responseKind": {"kind": "Deployment"},
                                             "scope": "Namespaced", "shortNames": ["deploy"]}]},
            {"version": "v1beta1", "resources": [{"resource": "deployments", "responseKind": {"kind": "Deployment"},
                                                  "scope": "Namespaced"}]}]}]})
    assert (await stack.kube.resource("deploy")).api_version == "apps/v1"
    assert (await stack.kube.resource("po")).name == "pods"
    assert not (await stack.kube.resource("Deployment", "apps/v1beta1")).preferred
    assert [r.url.path for r in stack.api.seen] == ["/base/api", "/base/apis"]
    assert "apidiscovery.k8s.io" in stack.api.seen[0].headers["accept"]
    await stack.kube.resource("pods")
    assert len(stack.api.seen) == 2


async def test_legacy_discovery_skips_a_broken_group(stack):
    stack.api.routes["/api"] = httpx.Response(200, json={"kind": "APIVersions", "versions": ["v1"]})
    stack.api.routes["/apis"] = httpx.Response(200, json={"kind": "APIGroupList", "groups": [
        {"name": "apps", "versions": [{"groupVersion": "apps/v1"}], "preferredVersion": {"groupVersion": "apps/v1"}},
        {"name": "metrics.k8s.io", "versions": [{"groupVersion": "metrics.k8s.io/v1beta1"}]}]})
    stack.api.routes["/api/v1"] = httpx.Response(200, json={"groupVersion": "v1", "resources": [
        {"name": "pods", "kind": "Pod", "namespaced": True}, {"name": "pods/log", "kind": "Pod", "namespaced": True}]})
    stack.api.routes["/apis/apps/v1"] = httpx.Response(200, json={"groupVersion": "apps/v1", "resources": [
        {"name": "deployments", "kind": "Deployment", "namespaced": True, "shortNames": ["deploy"]}]})
    stack.api.routes["/apis/metrics.k8s.io/v1beta1"] = httpx.Response(503, text="unavailable")
    found = await stack.kube.api_resources()
    assert [(r.api_version, r.name) for r in found] == [("apps/v1", "deployments"), ("v1", "pods")]


def test_exit_code_from_the_status_channel():
    failed = {"status": "Failure", "reason": "NonZeroExitCode",
              "details": {"causes": [{"reason": "ExitCode", "message": "3"}]}}
    assert _exit_code(json.dumps({"status": "Success"}).encode()) == 0
    assert _exit_code(json.dumps(failed).encode()) == 3
    assert _exit_code(None) is None and _exit_code(b"not json") is None


def test_a_command_that_never_ran_is_an_error_not_empty_output():
    missing = {"status": "Failure", "reason": "InternalError", "code": 500,
               "message": 'failed to exec in container: exec: "echo": executable file not found in $PATH'}
    with pytest.raises(K8sError, match="executable file not found") as e:
        _exit_code(json.dumps(missing).encode())
    assert e.value.status == 500
