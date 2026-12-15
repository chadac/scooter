"""Reads answer at once and never show a Secret's values; writes dry-run first, then ask through the permissions."""

from __future__ import annotations

import json
from dataclasses import replace

import yaml

from scooter_contrib_k8s.kube import K8sError
from scooter_contrib_k8s.mcp_tools import (
    k8s_api_resources, k8s_apply, k8s_clusters, k8s_describe, k8s_exec, k8s_get, k8s_list, k8s_logs, k8s_scale,
    k8s_secret_reveal,
)

from conftest import ctx, make_stack


async def test_get_strips_managed_fields(configured):
    r = await k8s_get("deploy", "web", cluster="home")
    assert not r.is_error, r.text
    obj = yaml.safe_load(r.text)
    assert obj["spec"]["replicas"] == 2 and "managedFields" not in obj["metadata"]


async def test_get_secret_shows_lengths_only(configured):
    r = await k8s_get("secret", "db", cluster="home")
    assert not r.is_error, r.text
    assert "aHVudGVyMg" not in r.text and "hunter2" not in r.text and "YWRtaW4" not in r.text
    assert yaml.safe_load(r.text)["data"] == {"password": "<redacted: 7 bytes>", "user": "<redacted: 5 bytes>"}


async def test_list_secrets_lists_keys(configured):
    r = await k8s_list("secrets", cluster="home")
    assert json.loads(r.text) == [{"name": "db", "namespace": "default", "created": "", "type": "Opaque",
                                   "keys": ["password", "user"]}]
    assert "aHVudGVyMg" not in r.text


async def test_list_summarises_deployments(configured):
    rows = json.loads((await k8s_list("deploy", cluster="home")).text)
    assert rows[0]["replicas"] == 2 and rows[0]["ready"] == 2


async def test_describe_and_logs(configured):
    r = await k8s_describe("secret", "db", cluster="home")
    assert not r.is_error and "aHVudGVyMg" not in r.text
    assert (await k8s_logs("web-1", cluster="home")).text.startswith("line 1")


async def test_errors_name_the_problem(configured):
    assert "configured: home, prod" in (await k8s_get("pod", "x", cluster="nope")).text
    assert "name a cluster" in (await k8s_get("pod", "x")).text
    missing = await k8s_get("pod", "nope", cluster="home")
    assert missing.is_error and "404" in missing.text


async def test_clusters_and_resources(configured):
    s = await make_stack(rules={"home.write": "deny"})
    clusters = {c["cluster"]: c for c in json.loads((await k8s_clusters(ctx=ctx(provider=s.provider))).text)}
    assert clusters["prod"]["writes_as"] == "scooter-k8s" and clusters["prod"]["rules"] == {}
    assert clusters["home"]["rules"]["home.write"] == "deny"
    assert clusters["home"]["rules"]["home.exec"] == "ask, up to 60 minutes"
    assert clusters["home"]["rules"]["home.scale"] == "ask, up to 60 minutes"
    kinds = json.loads((await k8s_api_resources(cluster="home", search="deploy")).text)
    assert [k["kind"] for k in kinds] == ["Deployment"]
    await s.asks.approvals._engine.dispose()


async def test_unconfigured_tools_answer_with_an_error():
    r = await k8s_apply("", ctx=ctx())
    assert r.is_error and "not configured" in r.text


# --- writes: the service's own checks, then one real call under the card's detail ---


async def test_apply_dry_runs_then_writes_with_the_diff_on_the_card(configured, kube):
    r = await k8s_apply("apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: web}\nspec: {replicas: 3}\n",
                        cluster="home", ctx=ctx())
    assert not r.is_error, r.text
    (dry, real) = kube.calls
    assert dry[:2] == ("apply", True) and real[:2] == ("apply", False)
    assert "Deployment default/web: changed" in real[2] and "replicas" in real[2]
    assert "applied (resourceVersion 1)" in r.text


async def test_a_failed_dry_run_never_reaches_the_real_call(configured, kube):
    kube.dry_run_error = K8sError("422 invalid", 422)
    r = await k8s_apply("apiVersion: v1\nkind: ConfigMap\nmetadata: {name: c}\n", cluster="home", ctx=ctx())
    assert r.is_error and "422 invalid" in r.text
    assert [c[1] for c in kube.calls] == [True]


async def test_a_call_that_needs_approval_returns_the_card_to_retry(configured, kube):
    kube.write_error = K8sError("403 denied by the Scooter forge policy: ask:r1 k8s:home.write needs approval", 403)
    r = await k8s_scale("deploy", "web", 5, cluster="home", ctx=ctx())
    assert r.is_error and "ask:r1" in r.text
    assert kube.objects[("Deployment", "default", "web")]["spec"]["replicas"] == 2


async def test_exec_and_reveal_put_what_they_touch_on_the_card(configured, kube):
    r = await k8s_exec("web-1", ["sh", "-c", "ls"], cluster="home", ctx=ctx())
    env = json.loads(r.text)["scooter_sensitive"]
    assert env["value"] == {"stdout": "ran sh -c ls\n", "stderr": ""}
    assert env["summary"]["exit_code"] == 0 and env["summary"]["stdout_bytes"] == 13
    assert "pod default/web-1" in env["reference"]
    assert 'Argv: ["sh", "-c", "ls"]' in kube.calls[-1][2]
    r = await k8s_secret_reveal("db", ["password"], cluster="home", ctx=ctx())
    env = json.loads(r.text)["scooter_sensitive"]
    assert env["value"] == {"password": "hunter2"}
    assert env["reference"] == "Secret default/db keys [password] revealed on cluster home"
    assert "hunter2" not in env["reference"]
    assert "only a reference" in kube.calls[-1][2]
    assert (await k8s_secret_reveal("db", ["nope"], cluster="home", ctx=ctx())).is_error


async def test_protected_namespaces_refuse_exec_and_reveal_before_asking(configured, kube):
    configured.clusters["home"].config = replace(configured.clusters["home"].config, protected_namespaces=("def*",))
    before = len(kube.calls)
    for r in (await k8s_exec("web-1", ["ls"], cluster="home", ctx=ctx()),
              await k8s_secret_reveal("db", ["password"], cluster="home", ctx=ctx())):
        assert r.is_error and "protectedNamespaces" in r.text
    assert len(kube.calls) == before
    clusters = {c["cluster"]: c for c in json.loads((await k8s_clusters(ctx=ctx())).text)}
    assert clusters["home"]["protected_namespaces"] == ["def*"]
