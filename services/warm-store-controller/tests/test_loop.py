"""A whole pass against the in-memory fake."""

import threading

from warm_store_controller import janitor as j
from warm_store_controller.allocate import ANN_LAST_SANDBOX
from warm_store_controller.loop import MAX_RETIRES_PER_PASS, PassState, reconcile_once
from warm_store_controller.reserve import Misses
from warm_store_controller.sizing import ActuatorConfig, FixedPolicy

from .fakes import FakeK8s, one_workspace, raw_pv

UPKEEP = j.UpkeepConfig(current_tag="t", pool_class="pool")


def run(k, policy=FixedPolicy(0)):
    reconcile_once(k, UPKEEP, policy, ActuatorConfig(), PassState(), Misses(), threading.Lock())
    return k.calls


def test_a_retire_backlog_drains_a_few_per_pass():
    k = FakeK8s(pvs=[raw_pv(f"leak{i}", phase="Released", claim=f"scooter-rw-conv-{i}", uid="u") for i in range(15)])
    assert len([c for c in run(k) if c[0] == "retire"]) == MAX_RETIRES_PER_PASS


def test_a_clean_release_is_recycled_and_counts_toward_the_target():
    clean = raw_pv(
        "pv1", phase="Released", claim="scooter-rw-conv-a", uid="u",
        labels={"scooter.io/warm-store": "t"}, annotations={"scooter.io/shutdown": "clean"},
    )
    calls = run(FakeK8s(pvs=[clean]), FixedPolicy(2))
    assert ("recycle", "pv1", "returned") in calls
    # The recycled PV already counts toward the floor of 2.
    assert [c for c in calls if c[0] == "start-warm"] == [("start-warm", "t", None)]


def test_non_pool_pvs_are_ignored():
    other = raw_pv("ws", sc="local-path", phase="Released", claim="workspace-conv-a", uid="u")
    assert run(FakeK8s(pvs=[other])) == []


def releasing():
    pvc = j.Pvc("scooter-rw-conv-a", "Bound", "pv1", "pool", {j.LBL_RELEASE: "requested"}, resource_version="7")
    bound = raw_pv("pv1", phase="Bound", claim="scooter-rw-conv-a", uid="u", labels={"scooter.io/warm-store": "t"},
                   annotations={ANN_LAST_SANDBOX: "conv-a"})
    return one_workspace(suspended=True, pvs=[bound], pvcs=[pvc])


def test_a_clean_check_of_an_earlier_release_request_is_ignored():
    k = releasing()
    k.markers = {("scooter-rw-conv-a", "4"): "clean"}
    calls = run(k)
    assert ("marker-check", "scooter-rw-conv-a", "7") in calls
    assert not [c for c in calls if c[0] in ("mark-clean", "delete-pvc")]


def test_a_check_of_this_release_request_finishes_it():
    k = releasing()
    k.markers = {("scooter-rw-conv-a", "7"): "dirty"}
    calls = run(k)
    assert [c for c in calls if c[0] in ("delete-pvc", "retire-bound")] == [
        ("delete-pvc", "scooter-rw-conv-a"), ("retire-bound", "pv1"),
    ]
