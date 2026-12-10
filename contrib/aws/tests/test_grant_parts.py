"""Grant parts: each live from its approval, for its ttl."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import pytest

from perms import approved_by, ask, capability, edit, shipped
from scooter_broker_lib.store import StoreConfig
from scooter_broker_lib.testing import create_schema
from scooter_contrib_aws import store as aws_store
from scooter_contrib_aws.models import RequestStatus, approval_data, decision_message
from scooter_contrib_aws.permissions import GrantPart
from scooter_contrib_aws.service import NotPending, PermissionService, RequestError, ServiceConfig
from scooter_contrib_aws.store import PermissionStore
from test_service import FakeIam

ARN = "arn:aws:iam::aws:policy/ReadOnlyAccess"
BASE = {"broker_role_arn": "arn:...:base", "enabled": True, "allowed_managed_policies": [ARN],
        "allowed_policy": {"Statement": [{"Action": ["*"], "Resource": ["*"]}]}}
REGISTRY = {
    # Reads at once; writes and secrets asked of approvers@x.
    "std": {**BASE, "account_id": "1", "permissions": edit(
        approved_by(shipped("standard", "std"), ["approvers@x"]),
        capabilities={"ro-policy": capability(arns=[ARN])}, rules={"ro-policy": {"effect": "allow", "ttl": 1800}})},
    # No approvers: the owner approves, except secrets.
    "own": {**BASE, "account_id": "2", "permissions": edit(
        shipped("standard", "own"), rules={"own.secrets.read": ask(900, approvers=["security@x"], self_approve=False)})},
}

READ_AND_SECRET = {"Version": "2012-10-17", "Statement": [{"Effect": "Allow",
    "Action": ["s3:GetObject", "secretsmanager:GetSecretValue"], "Resource": "*"}]}
WRITE = {"Version": "2012-10-17", "Statement": [{"Effect": "Allow", "Action": "s3:PutObject", "Resource": "arn:aws:s3:::b/*"}]}


@dataclass
class _Access:
    owner: str


class _Owners:
    async def access(self, cid):
        return _Access("owner-id")


async def make(tmp_path, iam=None):
    cfg = StoreConfig()
    cfg.dsn = f"sqlite+aiosqlite:///{tmp_path / 'broker.db'}"
    store = PermissionStore(cfg)
    await create_schema(store, aws_store._Base)
    notified, withdrawn = [], []

    async def on_request(req):
        notified.append(req.request_id)

    async def on_withdraw(req):
        withdrawn.append(req.request_id)

    svc = PermissionService(store=store, iam=iam or FakeIam(), account_registry=REGISTRY, config=ServiceConfig(),
                            on_request=on_request, on_withdraw=on_withdraw, owners=_Owners())
    return svc, notified, withdrawn


def statements(iam: FakeIam, req) -> list[tuple[list[str], str | None]]:
    doc = iam.policies[req.iam_policy_arn]
    return [(s["Action"], s.get("Condition", {}).get("DateLessThan", {}).get("aws:CurrentTime")) for s in doc["Statement"]]


def seconds_left(iso: str) -> float:
    t = datetime.fromisoformat(iso.replace("Z", "+00:00"))
    return (t - datetime.now(timezone.utc)).total_seconds()


async def request(svc, account="std", policy=READ_AND_SECRET, conv="c1", **kw):
    return await svc.request(conversation_id=conv, target_account=account, justification="j", policy_document=policy, **kw)


async def test_allowed_parts_go_live_while_the_asked_ones_wait(tmp_path):
    iam = FakeIam()
    svc, notified, _ = await make(tmp_path, iam)
    req = await request(svc)
    assert req.status == RequestStatus.ACTIVE
    assert req.approved_by == "system:auto-approve"
    # Only the read is live, for 8h; the secret waits.
    [(actions, until)] = statements(iam, req)
    assert actions == ["s3:GetObject"] and 8 * 3600 - 60 < seconds_left(until) <= 8 * 3600
    assert notified == [req.request_id]
    assert [o["id"] for o in approval_data(req)["obligations"]] == ["std.secrets.read"]
    assert [g["part"] for g in approval_data(req)["granted"]] == ["s3:GetObject on *"]
    # STS caps at an hour; the grant outlasts it.
    assert iam.roles[req.iam_role_arn]["duration"] == 3600
    assert 8 * 3600 - 60 < seconds_left(req.role_expires_at) <= 8 * 3600
    check = await svc.can_approve(request_id=req.request_id, approver="approvers@x")
    assert check.can_approve and check.pending


async def test_approving_an_ask_adds_its_parts_for_their_own_ttl(tmp_path):
    iam = FakeIam()
    svc, notified, _ = await make(tmp_path, iam)
    req = await request(svc)
    req = await svc.approve(request_id=req.request_id, approver="approvers@x")
    assert req.status == RequestStatus.ACTIVE
    (read, read_until), (secret, secret_until) = statements(iam, req)
    assert (read, secret) == (["s3:GetObject"], ["secretsmanager:GetSecretValue"])
    assert 840 < seconds_left(secret_until) <= 900 < seconds_left(read_until)
    assert req.approved_by == "system:auto-approve, approvers@x"
    # Nothing is left to ask, so no new card.
    assert notified == [req.request_id]
    assert "Still waiting" not in decision_message(req)
    with pytest.raises(NotPending):
        await svc.approve(request_id=req.request_id, approver="other@x")


async def test_denying_the_ask_keeps_the_live_parts(tmp_path):
    iam = FakeIam()
    svc, _, _ = await make(tmp_path, iam)
    req = await request(svc)
    req = await svc.deny(request_id=req.request_id, approver="approvers@x", reason="no secrets")
    assert req.status == RequestStatus.ACTIVE
    assert [a for a, _ in statements(iam, req)] == [["s3:GetObject"]]
    assert "approvers@x denied the rest (no secrets)" in decision_message(req)
    assert approval_data(req)["obligations"][0]["denied"] is True
    assert not (await svc.can_approve(request_id=req.request_id, approver="approvers@x")).pending


async def test_a_pending_request_goes_live_on_approval(tmp_path):
    iam = FakeIam()
    svc, notified, _ = await make(tmp_path, iam)
    req = await request(svc, policy=WRITE)
    assert req.status == RequestStatus.PENDING and req.iam_role_arn is None
    req = await svc.approve(request_id=req.request_id, approver="approvers@x")
    assert req.status == RequestStatus.ACTIVE
    [(actions, until)] = statements(iam, req)
    assert actions == ["s3:PutObject"] and 3540 < seconds_left(until) <= 3600


async def test_asking_again_carries_approved_parts_still_live(tmp_path):
    iam = FakeIam()
    svc, notified, _ = await make(tmp_path, iam)
    first = await request(svc)
    first = await svc.approve(request_id=first.request_id, approver="approvers@x")
    secret_until = statements(iam, first)[1][1]
    second = await request(svc)
    # The secret keeps its approval and clock; nothing is asked.
    assert second.status == RequestStatus.ACTIVE and second.approval_obligations is None
    assert statements(iam, second)[1][1] == secret_until
    assert (await svc.get(first.request_id)).status == RequestStatus.SUPERSEDED
    assert notified == [first.request_id]


async def test_a_carried_part_carries_again(tmp_path):
    svc, notified, _ = await make(tmp_path)
    first = await request(svc)
    await svc.approve(request_id=first.request_id, approver="approvers@x")
    await request(svc)
    third = await request(svc)
    assert third.approval_obligations is None
    assert notified == [first.request_id]


async def test_a_lapsed_secret_is_asked_for_again_while_the_read_runs_on(tmp_path):
    iam = FakeIam()
    svc, notified, _ = await make(tmp_path, iam)
    first = await request(svc)
    first = await svc.approve(request_id=first.request_id, approver="approvers@x")
    parts = [GrantPart.from_json(p) for p in first.parts]
    parts[1].expires_at = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
    await svc._store.update(first.request_id, parts=[p.to_json() for p in parts])
    second = await request(svc)
    assert second.status == RequestStatus.ACTIVE
    assert [a for a, _ in statements(iam, second)] == [["s3:GetObject"]]
    assert [o["id"] for o in second.approval_obligations] == ["std.secrets.read"]
    assert notified == [first.request_id, second.request_id]


async def test_a_new_request_closes_an_active_siblings_open_ask(tmp_path):
    svc, _, withdrawn = await make(tmp_path)
    first = await request(svc)
    await request(svc, policy=WRITE)
    assert withdrawn == [first.request_id]
    assert not (await svc.can_approve(request_id=first.request_id, approver="approvers@x")).pending


async def test_the_owner_approves_an_ask_with_no_approvers(tmp_path):
    svc, _, _ = await make(tmp_path)
    req = await request(svc, account="own", policy=WRITE)
    with pytest.raises(RequestError, match="not authorized"):
        await svc.approve(request_id=req.request_id, approver="someone@x", approver_id="someone-id")
    req = await svc.approve(request_id=req.request_id, approver="me@x", approver_id="owner-id")
    assert req.status == RequestStatus.ACTIVE


async def test_self_approve_false_keeps_the_owner_off_a_secret(tmp_path):
    svc, _, _ = await make(tmp_path)
    req = await request(svc, account="own")
    check = await svc.can_approve(request_id=req.request_id, approver="me@x", approver_id="owner-id")
    assert check.reason == "not_eligible"
    # NoopAuthorizer stands in for an approver of security@x.
    req = await svc.approve(request_id=req.request_id, approver="security@x", approver_id="sec-id")
    assert len(req.parts) == 2 and all(p["live_from"] for p in req.parts)


async def test_a_managed_policy_is_detached_when_its_part_lapses(tmp_path):
    iam = FakeIam()
    svc, _, _ = await make(tmp_path, iam)
    req = await svc.request(conversation_id="c1", target_account="std", justification="j",
                            policy_document=READ_AND_SECRET, managed_policy_arns=[ARN])
    assert iam.roles[req.iam_role_arn]["managed"] == [ARN]
    parts = [GrantPart.from_json(p) for p in req.parts]
    parts[-1].expires_at = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
    await svc._store.update(req.request_id, parts=[p.to_json() for p in parts])
    assert await svc.sweep_expired() == []
    assert iam.roles[req.iam_role_arn]["managed"] == []
    assert (await svc.get(req.request_id)).parts[-1]["ended"] is True


async def test_extend_and_pin_move_every_live_part(tmp_path):
    iam = FakeIam()
    svc, _, _ = await make(tmp_path, iam)
    req = await request(svc)
    until = (datetime.now(timezone.utc) + timedelta(hours=10)).isoformat()
    req = await svc.set_role_expiry(request_id=req.request_id, until=until)
    assert req.role_expires_at == until
    assert 10 * 3600 - 60 < seconds_left(statements(iam, req)[0][1]) <= 10 * 3600
    req = await svc.set_role_expiry(request_id=req.request_id, until=None)
    assert req.role_expires_at is None and statements(iam, req) == [(["s3:GetObject"], None)]


async def test_revive_grants_every_part_for_the_minutes_given(tmp_path):
    iam = FakeIam()
    svc, _, _ = await make(tmp_path, iam)
    old = await request(svc)
    await svc.revoke(request_id=old.request_id, conversation_id="c1")
    new = await svc.revive(request_id=old.request_id, approver="approvers@x", minutes=30)
    assert new.status == RequestStatus.ACTIVE and new.parent_request_id == old.request_id
    assert [a for a, _ in statements(iam, new)] == [["s3:GetObject", "secretsmanager:GetSecretValue"]]
    assert 1740 < seconds_left(statements(iam, new)[0][1]) <= 1800
    assert not (await svc.can_approve(request_id=new.request_id, approver="approvers@x")).pending


async def test_a_request_from_before_the_upgrade_must_be_made_again(tmp_path):
    svc, _, _ = await make(tmp_path)
    req = await request(svc, policy=WRITE)
    await svc._store.update(req.request_id, parts=None)
    with pytest.raises(RequestError, match="before the broker's upgrade"):
        await svc.approve(request_id=req.request_id, approver="approvers@x")


async def test_sts_sessions_never_outlast_the_grant(tmp_path):
    svc, _, _ = await make(tmp_path)
    soon = (datetime.now(timezone.utc) + timedelta(minutes=20)).isoformat()
    assert 1190 < svc._sts_duration(soon) <= 1200
    assert svc._sts_duration((datetime.now(timezone.utc) + timedelta(minutes=1)).isoformat()) == 900
    assert svc._sts_duration(None) == 3600
