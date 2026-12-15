"""HTTP-level tests for the aws-permissions transport with a mocked identity and a fake IAM.

A minimal app mounts only the AWS transport with an explicitly constructed service,
so there is no cross-file test pollution.
"""

from __future__ import annotations

import pytest

pytest.importorskip("sqlalchemy")
pytest.importorskip("aiosqlite")

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from scooter_contrib_aws.iam import IamProvisioner  # noqa: E402
from scooter_contrib_aws.models import StsCredentials  # noqa: E402
from scooter_contrib_aws.service import PermissionService, ServiceConfig  # noqa: E402
from scooter_contrib_aws.store import PermissionStore  # noqa: E402
from scooter_broker_lib.store import StoreConfig  # noqa: E402
from scooter_broker_lib.types import Identity  # noqa: E402


async def authenticate() -> Identity:  # pragma: no cover
    """A stand-in for the app's auth dependency, replaced via app.dependency_overrides before any request."""
    raise AssertionError("dependency_overrides should have replaced this")
from scooter_contrib_aws.permissions_transport import AwsPermissions  # noqa: E402

from scooter_broker_lib.testing import create_schema
from scooter_contrib_aws import store as aws_store

from perms import approved_by, shipped  # noqa: E402

REGISTRY = {
    "dev": {"account_id": "123", "broker_role_arn": "arn:...:base", "enabled": True,
            "allowed_policy": {"Statement": [{"Action": ["s3:*"], "Resource": ["*"]}]},
            "permissions": approved_by(shipped("guarded"), ["acct@x"])},
}
POLICY = {"Version": "2012-10-17", "Statement": [{"Effect": "Allow", "Action": "s3:GetObject", "Resource": "arn:aws:s3:::b/*"}]}


class FakeIam(IamProvisioner):
    def __init__(self):
        self._n = 0

    def create_dynamic_policy(self, **kw):
        return f"arn:aws:iam::123:policy/agent-broker-{kw['request_id']}"

    def create_dynamic_role(self, **kw):
        self._n += 1
        return (f"arn:aws:iam::123:role/agent-broker-{kw['request_id']}",
                StsCredentials("AKIA", "sec", f"tok{self._n}", "us-east-1", "2030-01-01T00:00:00Z"))

    def assume_dynamic_role(self, **kw):
        self._n += 1
        return StsCredentials("AKIA", "sec", f"tok{self._n}", "us-east-1", "2030-01-01T00:00:00Z")

    def delete_dynamic_policy(self, **kw):
        return True

    def delete_dynamic_role(self, **kw):
        return True


def _identity(cid: str):
    return lambda: Identity(
        conversation_id=cid, namespace="agent-sandbox",
        service_account=f"system:serviceaccount:agent-sandbox:sandbox-{cid}",
    )


def _app(tmp_path):
    """A minimal FastAPI app mounting only the AWS transport over a FakeIam and SQLite."""
    store = PermissionStore(StoreConfig(dsn=f"sqlite+aiosqlite:///{tmp_path / 'broker.db'}"))
    service = PermissionService(
        store=store, iam=FakeIam(), account_registry=REGISTRY,
        config=ServiceConfig(broker_principal_arn="arn:...:broker"),
    )
    transport = AwsPermissions()
    transport.set_service(service, is_admin=None)

    import contextlib

    @contextlib.asynccontextmanager
    async def lifespan(app):
        await create_schema(store, aws_store._Base)
        yield

    app = FastAPI(lifespan=lifespan)
    app.include_router(transport.routes(provider=None, authed=authenticate), prefix="/aws")
    return app


def test_request_approve_status_flow(tmp_path):
    app = _app(tmp_path)
    app.dependency_overrides[authenticate] = _identity("conv-1")
    with TestClient(app) as client:
        r = client.get("/aws/aws/accounts")
        assert r.status_code == 200 and "dev" in r.json()["accounts"]

        r = client.post("/aws/aws/request", json={"target_account": "dev", "policy_document": POLICY, "justification": "read"})
        assert r.status_code == 201, r.text
        rid = r.json()["request_id"]
        assert r.json()["status"] == "pending"

        r = client.get(f"/aws/aws/{rid}")
        assert r.json()["status"] == "pending"
        assert "credentials" not in r.json()

        r = client.post(f"/aws/aws/{rid}/approve", json={"approver": "alice@x"})
        assert r.status_code == 200 and r.json()["status"] == "active"
        assert "approved by alice@x" in r.json()["agent_message"]
        assert "aws --profile dev" in r.json()["agent_message"]
        # The agent's own status view carries no wake-up prose.
        assert "agent_message" not in client.get(f"/aws/aws/{rid}").json()
        r = client.get(f"/aws/aws/{rid}")
        assert r.json()["status"] == "active"
        assert r.json()["credentials"]["session_token"]


def test_answering_a_superseded_request_is_a_409_naming_its_replacement(tmp_path):
    app = _app(tmp_path)
    app.dependency_overrides[authenticate] = _identity("conv-1")
    with TestClient(app) as client:
        body = {"target_account": "dev", "policy_document": POLICY, "justification": "read"}
        old = client.post("/aws/aws/request", json=body).json()["request_id"]
        new = client.post("/aws/aws/escalate", json={**body, "parent_request_id": old}).json()["request_id"]
        for verb in ("approve", "deny"):
            r = client.post(f"/aws/aws/{old}/{verb}", json={"approver": "alice@x"})
            assert r.status_code == 409, r.text
            detail = r.json()["detail"]
            assert detail["status"] == "superseded" and detail["superseded_by"] == new
        assert client.post(f"/aws/aws/{new}/approve", json={"approver": "alice@x"}).status_code == 200
        r = client.post(f"/aws/aws/{new}/approve", json={"approver": "alice@x"})
        assert r.status_code == 409 and r.json()["detail"]["status"] == "active"


def test_deny_tells_the_agent_who_denied_and_why(tmp_path):
    app = _app(tmp_path)
    app.dependency_overrides[authenticate] = _identity("conv-1")
    with TestClient(app) as client:
        r = client.post("/aws/aws/request", json={"target_account": "dev", "policy_document": POLICY, "justification": "read"})
        rid = r.json()["request_id"]
        r = client.post(f"/aws/aws/{rid}/deny", json={"approver": "alice@x", "reason": "too broad"})
        assert r.status_code == 200 and r.json()["status"] == "denied"
        msg = r.json()["agent_message"]
        assert "denied by alice@x" in msg and "too broad" in msg


def test_pending_route_lists_a_named_conversations_pending_requests(tmp_path):
    app = _app(tmp_path)
    app.dependency_overrides[authenticate] = _identity("conv-A")
    with TestClient(app) as client:
        r = client.post("/aws/aws/request", json={"target_account": "dev", "policy_document": POLICY, "justification": "write"})
        assert r.status_code == 201 and r.json()["status"] == "pending"
        rid = r.json()["request_id"]

    app.dependency_overrides[authenticate] = _identity("agent-host")
    with TestClient(app) as client:
        r = client.get("/aws/aws/pending", params={"conversation_id": "conv-A"})
        assert r.status_code == 200, r.text
        ids = [x["request_id"] for x in r.json()["requests"]]
        assert rid in ids, ids
        r = client.get("/aws/aws/pending", params={"conversation_id": "conv-OTHER"})
        assert r.json()["requests"] == []
        r = client.get("/aws/aws/pending")
        assert r.status_code == 400


def test_blocked_policy_is_rejected(tmp_path):
    app = _app(tmp_path)
    app.dependency_overrides[authenticate] = _identity("conv-1")
    bad = {"Version": "2012-10-17", "Statement": [{"Effect": "Allow", "Action": "iam:CreateRole", "Resource": "*"}]}
    with TestClient(app) as client:
        r = client.post("/aws/aws/request", json={"target_account": "dev", "policy_document": bad, "justification": "x"})
    assert r.status_code == 400
    assert "errors" in r.json()["detail"]


def test_cross_conversation_isolation_over_http(tmp_path):
    app = _app(tmp_path)
    with TestClient(app) as client:
        app.dependency_overrides[authenticate] = _identity("conv-1")
        rid = client.post("/aws/aws/request", json={"target_account": "dev", "policy_document": POLICY, "justification": "x"}).json()["request_id"]
        app.dependency_overrides[authenticate] = _identity("conv-2")
        assert client.get(f"/aws/aws/{rid}").status_code == 404


class _FakeAuthorizer:
    def __init__(self, allowed):
        self.allowed = allowed

    async def check(self, *, user, relation, obj):
        return (user, relation, obj) in self.allowed

    async def grant(self, *, user, relation, obj):
        pass


def test_can_approve_route_reflects_the_openfga_check(tmp_path):
    """The read-only /can-approve route answers per viewer without mutating."""
    # The authorizer is seeded the way seed_approver_tuples() does, as `user:<id>`.
    authz = _FakeAuthorizer({("user:alice@x", "approver", "aws_account:dev/dev.read")})
    store = PermissionStore(StoreConfig(dsn=f"sqlite+aiosqlite:///{tmp_path / 'ca.db'}"))
    service = PermissionService(
        store=store, iam=FakeIam(), account_registry=REGISTRY,
        config=ServiceConfig(broker_principal_arn="arn:...:broker"), authorizer=authz,
    )
    transport = AwsPermissions()
    transport.set_service(service, is_admin=None)

    import contextlib

    @contextlib.asynccontextmanager
    async def lifespan(app):
        await create_schema(store, aws_store._Base)
        yield

    app = FastAPI(lifespan=lifespan)
    app.include_router(transport.routes(provider=None, authed=authenticate), prefix="/aws")
    app.dependency_overrides[authenticate] = _identity("conv-1")

    with TestClient(app) as client:
        rid = client.post(
            "/aws/aws/request",
            json={"target_account": "dev", "policy_document": POLICY, "justification": "x"},
        ).json()["request_id"]

        r = client.post(f"/aws/aws/{rid}/can-approve", json={"approver": {"id": "alice@x", "email": "alice@x"}})
        assert r.status_code == 200
        assert r.json() == {"can_approve": True, "pending": True, "reason": None}

        r = client.post(f"/aws/aws/{rid}/can-approve", json={"approver": {"id": "bob@x", "email": "bob@x"}})
        assert r.status_code == 200
        assert r.json() == {"can_approve": False, "pending": True, "reason": "not_eligible"}

        assert client.get(f"/aws/aws/{rid}").json()["status"] == "pending"

        # Revoked means gone, not that alice lacks the rights.
        assert client.delete(f"/aws/aws/{rid}").status_code == 200
        r = client.post(f"/aws/aws/{rid}/can-approve", json={"approver": {"id": "alice@x", "email": "alice@x"}})
        assert r.json() == {"can_approve": False, "pending": False, "reason": "not_pending"}


def test_approve_requires_approver_identity(tmp_path):
    """approve/deny are gated on is_approver, so a sandbox identity gets 403."""
    store = PermissionStore(StoreConfig(dsn=f"sqlite+aiosqlite:///{tmp_path / 'b.db'}"))
    service = PermissionService(store=store, iam=FakeIam(), account_registry=REGISTRY,
                                config=ServiceConfig(broker_principal_arn="arn:...:broker"))
    transport = AwsPermissions()
    transport.set_service(service, is_admin=lambda identity: identity.is_approver)

    import contextlib
    from fastapi import FastAPI

    @contextlib.asynccontextmanager
    async def lifespan(app):
        await create_schema(store, aws_store._Base)
        yield

    app = FastAPI(lifespan=lifespan)
    app.include_router(transport.routes(provider=None, authed=authenticate), prefix="/aws")

    with TestClient(app) as client:
        app.dependency_overrides[authenticate] = _identity("conv-1")
        rid = client.post("/aws/aws/request", json={"target_account": "dev", "policy_document": POLICY, "justification": "x"}).json()["request_id"]
        assert client.post(f"/aws/aws/{rid}/approve").status_code == 403

        app.dependency_overrides[authenticate] = lambda: Identity(
            conversation_id="", namespace="agent-sandbox",
            service_account="system:serviceaccount:agent-manager:agent-host", is_approver=True,
        )
        assert client.post(f"/aws/aws/{rid}/approve").status_code == 200


class _Access:
    def __init__(self, owner):
        self.owner = owner


class _Owners:
    """conv-A is the owner's; every other conversation is someone else's."""

    async def access(self, cid):
        return _Access("owner-id" if cid == "conv-A" else "someone-else")


def _inbox_app(tmp_path, *, is_admin=None):
    """The AWS transport with alice@x an approver of dev's reads and conv-A owned by owner-id."""
    authz = _FakeAuthorizer({("user:alice@x", "approver", "aws_account:dev/dev.read")})
    store = PermissionStore(StoreConfig(dsn=f"sqlite+aiosqlite:///{tmp_path / 'inbox.db'}"))
    service = PermissionService(
        store=store, iam=FakeIam(), account_registry=REGISTRY,
        config=ServiceConfig(broker_principal_arn="arn:...:broker"), authorizer=authz, owners=_Owners(),
    )
    transport = AwsPermissions()
    transport.set_service(service, is_admin=is_admin)

    import contextlib

    @contextlib.asynccontextmanager
    async def lifespan(app):
        await create_schema(store, aws_store._Base)
        yield

    app = FastAPI(lifespan=lifespan)
    app.include_router(transport.routes(provider=None, authed=authenticate), prefix="/aws")
    return app


ALICE = {"id": "alice-id", "email": "alice@x"}
OWNER = {"id": "owner-id", "email": "owner@x"}
BOB = {"id": "bob-id", "email": "bob@x"}


def _ask(client, cid, **extra):
    client.app.dependency_overrides[authenticate] = _identity(cid)
    body = {"target_account": "dev", "policy_document": POLICY, "justification": "read", **extra}
    r = client.post("/aws/aws/request", json=body)
    assert r.status_code == 201, r.text
    return r.json()["request_id"]


def _inbox(client, approver):
    client.app.dependency_overrides[authenticate] = _identity("agent-host")
    r = client.post("/aws/aws/inbox", json={"approver": approver})
    assert r.status_code == 200, r.text
    return r.json()["requests"]


def test_inbox_lists_requests_across_conversations_for_their_approver(tmp_path):
    with TestClient(_inbox_app(tmp_path)) as client:
        a = _ask(client, "conv-A", summary="Fixing the nightly deploy job")
        b = _ask(client, "conv-B")

        rows = _inbox(client, ALICE)
        assert [r["request_id"] for r in rows] == [a, b]
        row = rows[0]
        assert row["contrib"] == "aws" and row["kind"] == "aws.permissions"
        assert row["conversation_id"] == "conv-A" and row["owner"] == "owner-id"
        assert row["summary"] == "Fixing the nightly deploy job"
        assert row["mine"] is False and row["can_decide"] is True
        assert row["data"]["account"] == "dev" and "Reason: read" in row["message"]
        assert isinstance(row["created_at"], int) and row["created_at"] > 0
        assert row["expires_at"] is None
        assert rows[1]["owner"] == "someone-else" and rows[1]["summary"] is None


def test_inbox_lists_the_owners_own_request_read_only(tmp_path):
    with TestClient(_inbox_app(tmp_path)) as client:
        a = _ask(client, "conv-A")
        _ask(client, "conv-B")
        rows = _inbox(client, OWNER)
        assert [(r["request_id"], r["mine"], r["can_decide"]) for r in rows] == [(a, True, False)]


def test_inbox_leaves_out_what_the_approver_cannot_decide(tmp_path):
    with TestClient(_inbox_app(tmp_path)) as client:
        a = _ask(client, "conv-A")
        assert _inbox(client, BOB) == []

        r = client.post(f"/aws/aws/{a}/approve", json={"approver": ALICE})
        assert r.status_code == 200 and r.json()["status"] == "active"
        assert _inbox(client, ALICE) == []
        assert _inbox(client, OWNER) == []


def test_inbox_drops_a_revoked_request(tmp_path):
    with TestClient(_inbox_app(tmp_path)) as client:
        a = _ask(client, "conv-A")
        assert client.delete(f"/aws/aws/{a}").status_code == 200
        assert _inbox(client, ALICE) == []


def test_inbox_needs_an_approver_and_the_agent_host(tmp_path):
    app = _inbox_app(tmp_path, is_admin=lambda identity: identity.is_approver)
    with TestClient(app) as client:
        app.dependency_overrides[authenticate] = _identity("conv-A")
        assert client.post("/aws/aws/inbox", json={"approver": ALICE}).status_code == 403

        app.dependency_overrides[authenticate] = lambda: Identity(
            conversation_id="", namespace="agent-sandbox",
            service_account="system:serviceaccount:agent-manager:agent-host", is_approver=True,
        )
        assert client.post("/aws/aws/inbox", json={}).status_code == 400
        assert client.post("/aws/aws/inbox", json={"approver": ALICE}).json() == {"requests": []}


def test_a_requests_summary_is_one_line_of_at_most_300_chars(tmp_path):
    with TestClient(_inbox_app(tmp_path)) as client:
        _ask(client, "conv-A", summary="Fixing\n  the deploy " + "x" * 400)
        _ask(client, "conv-B", summary=42)
        a, b = _inbox(client, ALICE)
        assert len(a["summary"]) == 300 and a["summary"].startswith("Fixing the deploy x")
        assert a["summary"].endswith("…")
        assert b["summary"] is None


def test_an_escalation_without_a_summary_keeps_its_parents(tmp_path):
    with TestClient(_inbox_app(tmp_path)) as client:
        parent = _ask(client, "conv-A", summary="Fixing the deploy job")
        body = {"target_account": "dev", "policy_document": POLICY, "justification": "more",
                "parent_request_id": parent}
        r = client.post("/aws/aws/escalate", json=body)
        assert r.status_code == 201, r.text
        child = r.json()["request_id"]
        summaries = {row["request_id"]: row["summary"] for row in _inbox(client, ALICE)}
        assert summaries[child] == "Fixing the deploy job"
