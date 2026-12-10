"""The provider must use the authorizer it is handed, not one it made itself."""

from __future__ import annotations

import json

import pytest

from scooter_broker_lib.context import BrokerContext
from scooter_broker_lib.store import StoreConfig


class _Sentinel:
    """Stands in for the app-built authorizer."""

    async def check(self, *, user: str, relation: str, obj: str) -> bool:
        return True

    async def grant(self, *, user: str, relation: str, obj: str) -> None:
        return None


@pytest.fixture
def _aws_env(monkeypatch, tmp_path):
    accounts = tmp_path / "accounts.json"
    accounts.write_text(json.dumps({
        "dev": {
            "account_id": "123456789012",
            "broker_role_arn": "arn:aws:iam::123456789012:role/base",
            "enabled": True,
            "approvers": ["alice@example.com", "role:aws-admins"],
            # As Nix folds it, with the account's approvers.
            "permissions": {
                "capabilities": {"dev.secrets.read": {"match": [{"iam": {"account": "dev", "actions": ["secretsmanager:GetSecretValue"]}}]}},
                "rules": {"dev.secrets.read": {"effect": "ask", "ttl": 900, "approvers": ["sec@example.com"]}},
                "unclassified": {"effect": "ask", "approvers": ["alice@example.com", "role:aws-admins"]},
            },
        }
    }))
    monkeypatch.setenv("AWS_ENABLED", "true")
    monkeypatch.setenv("AWS_ACCOUNTS_FILE", str(accounts))
    # The module-level settings were read at import, before these env vars existed.
    import scooter_contrib_aws.config as cfg
    import scooter_contrib_aws.broker_provider as bp
    fresh = cfg.AwsSettings()
    monkeypatch.setattr(cfg, "settings", fresh)
    monkeypatch.setattr(bp, "settings", fresh)
    return tmp_path


def _context(tmp_path, authorizer):
    return BrokerContext(
        authorizer=authorizer,
        store_config=StoreConfig(dsn=f"sqlite+aiosqlite:///{tmp_path / 'aws.db'}"),
    )


def test_service_gets_the_authorizer_it_was_given(_aws_env, monkeypatch):
    import scooter_contrib_aws.broker_provider as aws_provider

    captured: dict = {}
    real_service = aws_provider.PermissionService

    def _capture(**kwargs):
        captured.update(kwargs)
        return real_service(**kwargs)

    monkeypatch.setattr(aws_provider, "PermissionService", _capture)

    sentinel = _Sentinel()
    provider = aws_provider.aws(_context(_aws_env, sentinel))

    assert captured, "the factory never built a PermissionService"
    assert captured["authorizer"] is sentinel
    assert provider.enabled, "aws_enabled + a registry should enable the provider"


def test_the_transport_is_mounted_on_the_provider(_aws_env):
    """The provider must carry its permissions and grants transports."""
    import scooter_contrib_aws.broker_provider as aws_provider

    provider = aws_provider.aws(_context(_aws_env, _Sentinel()))
    assert [t.name for t in provider.transports] == ["aws-permissions", "grants"]


class _Recording(_Sentinel):
    def __init__(self, existing=()):
        self.tuples = set(existing)
        self.granted = []
        self.revoked = []

    async def grant(self, *, user: str, relation: str, obj: str) -> None:
        self.granted.append((user, obj))
        self.tuples.add((user, relation, obj))

    async def revoke(self, *, user: str, relation: str, obj: str) -> None:
        self.revoked.append((user, obj))
        self.tuples.discard((user, relation, obj))

    async def read(self, *, relation: str, object_type: str):
        return [t for t in self.tuples if t[1] == relation and t[2].startswith(f"{object_type}:")]


async def test_startup_seeds_account_and_rule_approvers(_aws_env):
    import scooter_contrib_aws.broker_provider as aws_provider

    authz = _Recording()
    provider = aws_provider.aws(_context(_aws_env, authz))
    await provider.on_startup()
    await provider.on_shutdown()
    # A role entry becomes its members' userset.
    assert authz.granted == [
        ("role:aws-admins#member", "aws_account:dev"),
        ("role:aws-admins#member", "aws_account:dev/unclassified"),
        ("user:alice@example.com", "aws_account:dev"),
        ("user:alice@example.com", "aws_account:dev/unclassified"),
        ("user:sec@example.com", "aws_account:dev/dev.secrets.read"),
    ]


async def test_startup_revokes_approvers_the_registry_dropped(_aws_env):
    import scooter_contrib_aws.broker_provider as aws_provider

    authz = _Recording({
        ("user:alice@example.com", "approver", "aws_account:dev"),
        ("user:gone@example.com", "approver", "aws_account:dev"),
    })
    provider = aws_provider.aws(_context(_aws_env, authz))
    await provider.on_startup()
    await provider.on_shutdown()
    assert authz.revoked == [("user:gone@example.com", "aws_account:dev")]
    assert ("user:alice@example.com", "aws_account:dev") not in authz.granted


async def test_role_approvers_are_enforced_without_fga(_aws_env):
    """FGA off: the EntryAuthorizer checks the seeded entries against the role directory."""
    import scooter_contrib_aws.broker_provider as aws_provider
    from scooter_broker_lib.authz import EntryAuthorizer
    from scooter_broker_lib.roles import RoleDirectory

    roles = RoleDirectory.from_json(json.dumps({"aws-admins": {"description": "", "members": ["Bob@Example.com"]}}))
    authz = EntryAuthorizer(roles)
    provider = aws_provider.aws(_context(_aws_env, authz))
    await provider.on_startup()
    await provider.on_shutdown()
    assert await authz.check(user="user:bob@example.com", relation="approver", obj="aws_account:dev")
    assert await authz.check(user="user:alice@example.com", relation="approver", obj="aws_account:dev")
    assert not await authz.check(user="user:eve@example.com", relation="approver", obj="aws_account:dev")
    # Only the capability's own approvers may answer for it.
    assert not await authz.check(user="user:bob@example.com", relation="approver", obj="aws_account:dev/dev.secrets.read")
    assert await authz.check(user="user:bob@example.com", relation="approver", obj="aws_account:dev/unclassified")
