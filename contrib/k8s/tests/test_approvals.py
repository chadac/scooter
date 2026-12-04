"""Writes, exec and reveals wait for a person, and Approve runs exactly what was asked."""

from __future__ import annotations

import json

import pytest

from scooter_contrib_k8s.kube import Actor, K8sError
from scooter_contrib_k8s.mcp_tools import (
    k8s_apply, k8s_delete, k8s_exec, k8s_grants, k8s_request_grant, k8s_rollout_restart, k8s_scale,
    k8s_request_exec_grant, k8s_request_secret_access, k8s_secret_reveal,
)

from conftest import ctx, who

CM = """
apiVersion: v1
kind: ConfigMap
metadata: {name: settings}
data: {mode: fast}
"""
SECRET = """
apiVersion: v1
kind: Secret
metadata: {name: db}
data: {password: bmV3cGFzcw==}
"""
NAMESPACE = """
apiVersion: v1
kind: Namespace
metadata: {name: team}
"""


def pending(r) -> str:
    assert not r.is_error, r.text
    out = json.loads(r.text)
    assert out["status"] == "pending_approval", out
    return out["request_id"]


async def test_apply_waits_then_runs_on_approve(configured, kube, cards, http):
    rid = pending(await k8s_apply(CM, cluster="home", ctx=ctx()))
    assert kube.calls == [("apply", True)] and ("ConfigMap", "default", "settings") not in kube.objects
    message = cards.raised[0]["message"]
    assert "apply 1 object on cluster home" in message and "ConfigMap default/settings: created" in message
    assert "+  mode: fast" in message

    r = (await http.post(f"/k8s/approvals/{rid}/approve", json=who("alice"))).json()
    assert r["status"] == "approve", r
    assert "ConfigMap default/settings: applied" in r["agent_message"]
    assert kube.objects[("ConfigMap", "default", "settings")]["data"] == {"mode": "fast"}


async def test_deny_runs_nothing(configured, kube, http):
    rid = pending(await k8s_delete("deploy", "web", cluster="home", ctx=ctx()))
    r = (await http.post(f"/k8s/approvals/{rid}/deny", json=who("alice"))).json()
    assert "denied" in r["agent_message"] and ("Deployment", "default", "web") in kube.objects
    assert kube.calls == [("delete", True)]


async def test_a_failing_dry_run_raises_no_card(configured, kube, cards):
    kube.dry_run_error = K8sError('422 ConfigMap "settings" is invalid', 422)
    r = await k8s_apply(CM, cluster="home", ctx=ctx())
    assert r.is_error and "422" in r.text and cards.raised == []


async def test_apply_card_hides_secret_values(configured, cards, http, kube):
    rid = pending(await k8s_apply(SECRET, cluster="home", ctx=ctx()))
    message = cards.raised[0]["message"]
    assert "Secret default/db: changed" in message and "sha256" in message
    for leak in ("bmV3cGFzcw", "newpass", "aHVudGVyMg", "hunter2"):
        assert leak not in message
    r = (await http.post(f"/k8s/approvals/{rid}/approve", json=who("alice"))).json()
    assert "bmV3cGFzcw" not in r["agent_message"]


async def test_scale_restart_and_exec(configured, kube, cards, http):
    rid = pending(await k8s_scale("deploy", "web", 5, cluster="home", ctx=ctx()))
    assert "Replicas: 2 → 5" in cards.raised[-1]["message"]
    await http.post(f"/k8s/approvals/{rid}/approve", json=who("alice"))
    assert kube.objects[("Deployment", "default", "web")]["spec"]["replicas"] == 5

    rid = pending(await k8s_rollout_restart("deploy", "web", cluster="home", ctx=ctx()))
    await http.post(f"/k8s/approvals/{rid}/approve", json=who("alice"))
    template = kube.objects[("Deployment", "default", "web")]["spec"]["template"]
    assert "kubectl.kubernetes.io/restartedAt" in template["metadata"]["annotations"]

    rid = pending(await k8s_exec("web-1", ["sh", "-c", "ls /data"], cluster="home", ctx=ctx()))
    assert "run `sh -c 'ls /data'` in pod default/web-1" in cards.raised[-1]["message"]
    r = (await http.post(f"/k8s/approvals/{rid}/approve", json=who("alice"))).json()
    assert json.loads(r["agent_message"].split("\n\n", 1)[1])["stdout"] == "ran sh -c ls /data\n"


async def test_reveal_returns_values_only_on_approve(configured, cards, http):
    rid = pending(await k8s_secret_reveal("db", ["password"], cluster="home", ctx=ctx()))
    assert "hunter2" not in cards.raised[0]["message"] and "transcript" in cards.raised[0]["message"]
    r = (await http.post(f"/k8s/approvals/{rid}/approve", json=who("alice"))).json()
    assert json.loads(r["agent_message"].split("\n\n", 1)[1]) == {"password": "hunter2"}
    missing = await k8s_secret_reveal("db", ["nope"], cluster="home", ctx=ctx())
    assert missing.is_error and "no key nope" in missing.text


async def test_cluster_approvers_replace_the_owner(configured, prod, http):
    prod.add({"apiVersion": "apps/v1", "kind": "Deployment", "metadata": {"name": "api", "namespace": "default"},
              "spec": {"replicas": 1}})
    rid = pending(await k8s_scale("deploy", "api", 3, cluster="prod", ctx=ctx()))
    can = lambda body: http.post(f"/k8s/approvals/{rid}/can-approve", json=body)  # noqa: E731
    assert (await can(who("alice"))).json() == {"can_approve": False, "pending": True, "reason": "not_eligible"}
    assert (await can(who("u-7", "admin@example.com"))).json() == {"can_approve": True, "pending": True, "reason": None}
    refused = await http.post(f"/k8s/approvals/{rid}/approve", json=who("alice"))
    assert refused.status_code == 403 and prod.objects[("Deployment", "default", "api")]["spec"]["replicas"] == 1
    await http.post(f"/k8s/approvals/{rid}/approve", json=who("u-7", "admin@example.com"))
    assert prod.objects[("Deployment", "default", "api")]["spec"]["replicas"] == 3


async def test_only_the_owner_approves_by_default(configured, http):
    rid = pending(await k8s_delete("deploy", "web", cluster="home", ctx=ctx()))
    assert (await http.post(f"/k8s/approvals/{rid}/can-approve", json=who("bob"))).json() == {"can_approve": False, "pending": True, "reason": "not_eligible"}
    r = await k8s_delete("deploy", "web", cluster="home", ctx=ctx("ownerless"))
    assert r.is_error and "no known owner" in r.text


async def test_read_only_clusters_refuse_before_a_card(configured, cards):
    r = await k8s_apply(CM, cluster="ro", ctx=ctx())
    assert r.is_error and "read-only" in r.text and cards.raised == []


async def test_pending_requests_are_capped(configured):
    for _ in range(5):
        pending(await k8s_delete("deploy", "web", cluster="home", ctx=ctx()))
    r = await k8s_delete("deploy", "web", cluster="home", ctx=ctx())
    assert r.is_error and "waiting" in r.text


@pytest.fixture
async def granted(configured, http):
    rid = pending(await k8s_request_grant("default", 20, "rolling out the cache fix", cluster="home", ctx=ctx()))
    r = (await http.post(f"/k8s/approvals/{rid}/approve", json=who("alice"))).json()
    assert "until" in r["agent_message"], r
    return r["grant_id"]


async def test_a_grant_lets_namespaced_writes_run_at_once(granted, kube, cards):
    raised = len(cards.raised)
    r = await k8s_apply(CM, cluster="home", ctx=ctx())
    out = json.loads(r.text)
    assert out["status"] == "done" and out["grant_id"] == granted
    assert ("ConfigMap", "default", "settings") in kube.objects
    assert len(cards.raised) == raised
    assert [g["namespace"] for g in json.loads((await k8s_grants(ctx=ctx())).text)] == ["default"]


async def test_a_grant_never_covers_exec_reveal_or_cluster_scope(granted, cards):
    for r in (
        await k8s_exec("web-1", ["id"], cluster="home", ctx=ctx()),
        await k8s_secret_reveal("db", cluster="home", ctx=ctx()),
        await k8s_apply(NAMESPACE, cluster="home", ctx=ctx()),
        await k8s_apply(CM.replace("{name: settings}", "{name: settings, namespace: other}"), cluster="home", ctx=ctx()),
    ):
        pending(r)


async def test_a_grant_is_this_conversations_only(granted):
    pending(await k8s_apply(CM, cluster="home", ctx=ctx("other")))


async def test_grant_limits(configured):
    assert "between 1 and 30" in (await k8s_request_grant("default", 90, "x", cluster="home", ctx=ctx())).text
    assert "does not allow" in (await k8s_request_grant("default", 10, "x", cluster="prod", ctx=ctx())).text
    assert "reason" in (await k8s_request_grant("default", 10, " ", cluster="home", ctx=ctx())).text


async def test_privileged_calls_carry_the_conversation_then_the_approver(configured, kube, http):
    rid = pending(await k8s_apply(CM, cluster="home", ctx=ctx()))
    await http.post(f"/k8s/approvals/{rid}/approve", json=who("alice"))
    assert kube.actors == [("apply", Actor("conv")), ("apply", Actor("conv", "alice"))]


async def test_reveal_reads_the_values_only_once_approved(configured, kube, http):
    rid = pending(await k8s_secret_reveal("db", ["password"], cluster="home", ctx=ctx()))
    assert kube.actors == []
    await http.post(f"/k8s/approvals/{rid}/approve", json=who("alice"))
    assert kube.actors == [("get", Actor("conv", "alice"))]


async def test_grant_writes_leave_the_approver_to_the_policy(granted, kube):
    await k8s_scale("deploy", "web", 3, cluster="home", ctx=ctx())
    assert kube.actors[-1] == ("patch", Actor("conv"))


async def test_a_secret_grant_reveals_its_names_without_a_card(configured, kube, cards, http):
    rid = pending(await k8s_request_secret_access(["db"], 10, "checking the DB password", cluster="home",
                                                  ctx=ctx()))
    r = (await http.post(f"/k8s/approvals/{rid}/approve", json=who("alice"))).json()
    assert "db" in r["agent_message"], r
    raised = len(cards.raised)
    out = json.loads((await k8s_secret_reveal("db", ["password"], cluster="home", ctx=ctx())).text)
    assert out["status"] == "done" and out["result"] == {"password": "hunter2"}
    assert kube.actors[-1] == ("get", Actor("conv"))
    assert len(cards.raised) == raised
    pending(await k8s_secret_reveal("db", cluster="home", ctx=ctx("other")))
    pending(await k8s_apply(CM, cluster="home", ctx=ctx()))
    kinds = [g["kind"] for g in json.loads((await k8s_grants(ctx=ctx())).text)]
    assert kinds == ["secret"]


async def test_secret_grant_limits(configured):
    ask = k8s_request_secret_access
    assert "between 1 and 30" in (await ask(["db"], 90, "x", cluster="home", ctx=ctx())).text
    assert "does not allow" in (await ask(["db"], 10, "x", cluster="prod", ctx=ctx())).text
    assert "read-only" in (await ask(["db"], 10, "x", cluster="ro", ctx=ctx())).text
    assert "by name" in (await ask([" "], 10, "x", cluster="home", ctx=ctx())).text
    assert "reason" in (await ask(["db"], 10, " ", cluster="home", ctx=ctx())).text


async def test_reveal_names_a_missing_key_before_and_after_approval(configured, kube, http):
    r = await k8s_secret_reveal("db", ["nope"], cluster="home", ctx=ctx())
    assert "has no key nope" in r.text
    kube.redacted_error = K8sError("403 secrets is forbidden", 403)
    rid = pending(await k8s_secret_reveal("db", ["nope"], cluster="home", ctx=ctx()))
    r = (await http.post(f"/k8s/approvals/{rid}/approve", json=who("alice"))).json()
    assert "has no key nope" in json.dumps(r), r


SQL = ["psql", "-U", "postgres", "-XAtq", "-c", "select count(*) from pg_stat_activity"]


@pytest.fixture
async def exec_granted(configured, kube, http, cards):
    for name, labels in (("db-1", {"app": "db", "tier": "data"}), ("web-2", {"app": "web"})):
        kube.add({"apiVersion": "v1", "kind": "Pod", "metadata": {"name": name, "namespace": "default",
                                                                  "labels": labels}, "spec": {}})
    rid = pending(await k8s_request_exec_grant("app=db", "postgres", SQL, 30, "daily stats snapshot",
                                               cluster="home", ctx=ctx()))
    message = cards.raised[-1]["message"]
    assert "pods labelled app=db" in message and "Every element must match exactly" in message
    r = (await http.post(f"/k8s/approvals/{rid}/approve", json=who("alice"))).json()
    assert "exec grant" in r["agent_message"], r
    return r["grant_id"]


async def test_an_exec_grant_runs_its_argv_on_any_matching_pod(exec_granted, kube, cards):
    raised = len(cards.raised)
    out = json.loads((await k8s_exec("db-1", SQL, cluster="home", container="postgres", ctx=ctx())).text)
    assert out["status"] == "done" and out["grant_id"] == exec_granted
    assert out["result"]["stdout"].startswith("ran psql")
    assert kube.actors[-1] == ("exec", Actor("conv", "alice"))
    assert len(cards.raised) == raised
    [g] = json.loads((await k8s_grants(ctx=ctx())).text)
    assert g["kind"] == "exec" and g["selector"] == "app=db" and g["command"] == SQL


async def test_an_exec_grant_covers_nothing_else(exec_granted, kube, http):
    for call in (
        k8s_exec("db-1", SQL[:-1] + ["select 1"], cluster="home", container="postgres", ctx=ctx()),
        k8s_exec("db-1", SQL + ["-x"], cluster="home", container="postgres", ctx=ctx()),
        k8s_exec("db-1", SQL, cluster="home", container="sidecar", ctx=ctx()),
        k8s_exec("db-1", SQL, cluster="home", ctx=ctx()),
        k8s_exec("web-2", SQL, cluster="home", container="postgres", ctx=ctx()),
        k8s_exec("web-1", SQL, cluster="home", container="postgres", ctx=ctx()),
        k8s_exec("db-1", SQL, cluster="home", container="postgres", ctx=ctx("other")),
        k8s_apply(CM, cluster="home", ctx=ctx()),
    ):
        # Deny each, so the pending cap never bites.
        await http.post(f"/k8s/approvals/{pending(await call)}/deny", json=who("alice"))
    assert not [a for a in kube.actors if a[0] == "exec"]


async def test_a_literal_star_in_the_argv_is_not_a_wildcard(exec_granted):
    sneaky = SQL[:-1] + ["select count(pg_read_file('/etc/passwd')) from pg_stat_activity"]
    pending(await k8s_exec("db-1", sneaky, cluster="home", container="postgres", ctx=ctx()))


async def test_globs_match_one_element_only(configured, kube, http, cards):
    kube.add({"apiVersion": "v1", "kind": "Pod", "metadata": {"name": "db-1", "namespace": "default",
                                                              "labels": {"app": "db"}}, "spec": {}})
    argv = ["pg_dump", "--table", "stats_*", "app"]
    rid = pending(await k8s_request_exec_grant("app=db", "postgres", argv, 30, "dumps", globs=[2],
                                               cluster="home", ctx=ctx()))
    assert 'argv[2] may be any value matching "stats_*"' in cards.raised[-1]["message"]
    await http.post(f"/k8s/approvals/{rid}/approve", json=who("alice"))
    ok = await k8s_exec("db-1", ["pg_dump", "--table", "stats_2026", "app"], cluster="home",
                        container="postgres", ctx=ctx())
    assert json.loads(ok.text)["status"] == "done"
    for other in (["pg_dump", "--table", "users", "app"], ["pg_dump", "--table", "stats_x", "app", "--clean"],
                  ["pg_dump", "--table", "stats_x", "other"]):
        pending(await k8s_exec("db-1", other, cluster="home", container="postgres", ctx=ctx()))


async def test_exec_grant_limits(configured):
    ask = k8s_request_exec_grant
    assert "does not allow" in (await ask("app=db", "pg", ["id"], 10, "x", cluster="prod", ctx=ctx())).text
    assert "read-only" in (await ask("app=db", "pg", ["id"], 10, "x", cluster="ro", ctx=ctx())).text
    assert "between 1 and 30" in (await ask("app=db", "pg", ["id"], 90, "x", cluster="home", ctx=ctx())).text
    assert "reason" in (await ask("app=db", "pg", ["id"], 10, " ", cluster="home", ctx=ctx())).text
    assert "container" in (await ask("app=db", " ", ["id"], 10, "x", cluster="home", ctx=ctx())).text
    for bad in ("", "app", "app!=db", "app in (db)", "app=db,app=web", "app=*"):
        assert "selector" in (await ask(bad, "pg", ["id"], 10, "x", cluster="home", ctx=ctx())).text, bad
    assert "globs" in (await ask("app=db", "pg", ["id", "x"], 10, "x", globs=[0], cluster="home", ctx=ctx())).text
    assert "globs" in (await ask("app=db", "pg", ["id", "x"], 10, "x", globs=[2], cluster="home", ctx=ctx())).text
    assert "non-empty" in (await ask("app=db", "pg", [], 10, "x", cluster="home", ctx=ctx())).text
