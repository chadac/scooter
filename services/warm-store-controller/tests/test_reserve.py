"""/reserve: idempotent, node-aware, CAS-retrying, and a miss is counted."""

import threading
from dataclasses import replace

from warm_store_controller import janitor as j
from warm_store_controller.loop import _drop_release, _finish_release
from warm_store_controller.reserve import Misses, Reserver

from .fakes import FakeK8s, one_workspace, raw_pv

POOLED = {"scooter.io/warm-store": "t", "scooter.io/pool": "warm"}


def reserver(k):
    misses = Misses()
    return Reserver(k, threading.Lock(), misses), misses


def test_reserves_an_idle_pv():
    k = FakeK8s(pvs=[raw_pv("pv1", labels=POOLED)])
    r, misses = reserver(k)
    res = r.reserve("conv-a", "t")
    assert (res.pv, res.pool, res.reason) == ("pv1", "warm", "warm")
    assert ("reserve", "pv1", "scooter-rw-conv-a") in k.calls
    assert misses.recent() == []


def test_a_late_reserve_leaves_the_next_suspends_release_label():
    # agent-host gave up on this call, then suspended again.
    pvc = j.Pvc("scooter-rw-conv-a", "Bound", "pv1", "pool", {j.LBL_RELEASE: "requested"}, resource_version="9")
    k = FakeK8s(pvs=[raw_pv("pv1", labels=POOLED, phase="Bound", claim="scooter-rw-conv-a", uid="u")], pvcs=[pvc])
    r, _ = reserver(k)
    r.reserve("conv-a", "t")
    assert k.pvcs[pvc.name].labels == {j.LBL_RELEASE: "requested"}
    assert not [c for c in k.calls if c[0] == "label-pvc"]


def test_a_retry_returns_the_same_pv():
    k = FakeK8s(pvs=[raw_pv("pv1", labels=POOLED, claim="scooter-rw-conv-a"), raw_pv("pv2", labels=POOLED)])
    r, _ = reserver(k)
    res = r.reserve("conv-a", "t")
    assert (res.pv, res.reason) == ("pv1", "already-reserved")
    assert not [c for c in k.calls if c[0] == "reserve"]


def test_resume_only_takes_a_pv_on_the_workspace_node():
    k = FakeK8s(pvs=[
        raw_pv("ws", sc="local-path", node="n2", phase="Bound", claim="workspace-conv-a", uid="u"),
        raw_pv("on-n1", labels=POOLED, node="n1"),
        raw_pv("on-n2", labels=POOLED, node="n2"),
    ])
    r, _ = reserver(k)
    assert r.reserve("conv-a", "t").pv == "on-n2"


def test_a_cas_conflict_moves_to_the_next_candidate():
    k = FakeK8s(pvs=[raw_pv("pv1", labels=POOLED), raw_pv("pv2", labels=POOLED)])
    k.conflicts = {"pv1"}
    r, _ = reserver(k)
    assert r.reserve("conv-a", "t").pv == "pv2"


def test_no_candidate_is_a_miss_on_the_workspace_node():
    k = FakeK8s(pvs=[raw_pv("ws", sc="local-path", node="n2", phase="Bound", claim="workspace-conv-a", uid="u")])
    r, misses = reserver(k)
    res = r.reserve("conv-a", "t")
    assert (res.pv, res.reason) == (None, "miss")
    assert [(m.tag, m.node) for m in misses.recent()] == [("t", "n2")]


def test_a_legacy_pvc_is_not_a_miss():
    legacy = j.Pvc("scooter-rw-conv-a", "Pending", None, "local-path")
    k = FakeK8s(pvs=[raw_pv("pv1", labels=POOLED)], pvcs=[legacy])
    r, misses = reserver(k)
    assert r.reserve("conv-a", "t").reason == "not-pool-class"
    assert misses.recent() == []


RELEASING = j.Pvc("scooter-rw-conv-a", "Bound", "pv1", "pool", {j.LBL_RELEASE: "requested"}, resource_version="7")


def finish(k, clean=True, version="7"):
    reason = "clean" if clean else "unclean-shutdown"
    _finish_release(k, j.FinishRelease(RELEASING.name, "pv1", clean, reason, version), threading.Lock())


def test_finish_release_backs_off_when_the_workspace_resumed():
    k = one_workspace(suspended=False, pvcs=[RELEASING])
    finish(k)
    assert ("delete-pvc", RELEASING.name) not in k.calls


def test_finish_release_deletes_the_pvc_then_marks_clean_or_wipes():
    k = one_workspace(suspended=True, pvcs=[RELEASING])
    finish(k)
    assert k.calls[:2] == [("delete-pvc", RELEASING.name), ("mark-clean", "pv1")]

    k = one_workspace(suspended=True, pvcs=[RELEASING])
    finish(k, clean=False)
    assert k.calls[:2] == [("delete-pvc", RELEASING.name), ("retire-bound", "pv1")]


class ResumesAfterTheReread(FakeK8s):
    """agent-host clears the label, without the lock, just after the pass re-reads."""

    def read_sandbox(self, name):
        sb = super().read_sandbox(name)
        self.set_pvc_label(f"scooter-rw-{name}", j.LBL_RELEASE, None)
        return sb


def test_finish_release_keeps_a_pvc_whose_label_was_cleared_after_the_reread():
    k = one_workspace(suspended=True, pvcs=[RELEASING], fake=ResumesAfterTheReread)
    finish(k)
    assert RELEASING.name in k.pvcs
    assert not [c for c in k.calls if c[0] in ("mark-clean", "retire-bound", "delete-pvc")]


def test_finish_release_skips_a_pvc_written_since_the_plan():
    # Resumed and re-suspended: requested again, but a new request.
    k = one_workspace(suspended=True, pvcs=[replace(RELEASING, resource_version="9")])
    finish(k)
    assert RELEASING.name in k.pvcs
    assert not [c for c in k.calls if c[0] in ("mark-clean", "retire-bound")]


def test_drop_release_backs_off_when_the_workspace_resumed():
    pvc = j.Pvc("scooter-rw-conv-a", "Bound", "legacy-pv", "local-path", {j.LBL_RELEASE: "requested"}, resource_version="7")
    k = one_workspace(suspended=False, pvcs=[pvc])
    _drop_release(k, j.DropRelease(pvc.name, "release-legacy", "7"), threading.Lock())
    assert ("delete-pvc", pvc.name) not in k.calls

    k = one_workspace(suspended=True, pvcs=[pvc], fake=ResumesAfterTheReread)
    _drop_release(k, j.DropRelease(pvc.name, "release-legacy", "7"), threading.Lock())
    assert pvc.name in k.pvcs

    k = one_workspace(suspended=True, pvcs=[pvc])
    _drop_release(k, j.DropRelease(pvc.name, "release-legacy", "7"), threading.Lock())
    assert ("delete-pvc", pvc.name) in k.calls
