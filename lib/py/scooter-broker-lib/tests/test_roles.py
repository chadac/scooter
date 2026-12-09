"""User roles: expansion, DB additions, the FGA-off authorizer, and tuple sync."""

from __future__ import annotations

import json

from scooter_broker_lib.authz import EntryAuthorizer, approver_tuple, sync_tuples
from scooter_broker_lib.roles import RoleDirectory, parse_roles, role_tuples

ROLES = json.dumps({
    "admin": {"description": "", "members": ["Chad@Example.com"]},
    "ops": {"description": "", "members": ["user:u-ops", "role:admin"]},
})


def test_admin_always_exists():
    assert parse_roles("{}")["admin"].members == ()


async def test_includes_expand_and_emails_ignore_case():
    roles = RoleDirectory.from_json(ROLES)
    assert await roles.roles_of(email="chad@example.COM") == {"admin", "ops"}
    assert await roles.roles_of(id="u-ops") == {"ops"}
    assert await roles.roles_of(id="nobody", email="x@example.com") == frozenset()
    assert await roles.has("chad@example.com", "ops")
    assert await roles.has("u-ops", "ops")


async def test_db_additions_join_declared_roles_only():
    async def load():
        return [("admin", "Dana@Example.com"), ("gone", "eve@example.com")]

    roles = RoleDirectory.from_json(ROLES, extra=load)
    # ops includes admin, so DB-added admins are in ops.
    assert await roles.roles_of(email="dana@example.com") == {"admin", "ops"}
    assert await roles.roles_of(email="eve@example.com") == frozenset()
    assert await roles.extra_members("admin") == {"dana@example.com"}


async def test_a_db_error_keeps_the_nix_members():
    async def load():
        raise RuntimeError("db down")

    roles = RoleDirectory.from_json(ROLES, extra=load)
    assert await roles.has("chad@example.com", "admin")


async def test_db_additions_are_cached():
    calls = []
    now = [0.0]

    async def load():
        calls.append(now[0])
        return []

    roles = RoleDirectory.from_json(ROLES, extra=load, clock=lambda: now[0], cache_seconds=30)
    await roles.members("admin")
    await roles.members("admin")
    now[0] = 31
    await roles.members("admin")
    assert calls == [0.0, 31]


def test_role_tuples_use_usersets_for_included_roles():
    declared = parse_roles(ROLES)
    assert role_tuples(declared, {"admin": frozenset({"dana@example.com"})}) == {
        ("user:chad@example.com", "member", "role:admin"),
        ("user:dana@example.com", "member", "role:admin"),
        ("user:u-ops", "member", "role:ops"),
        ("role:admin#member", "member", "role:ops"),
    }


def test_approver_tuple_forms():
    assert approver_tuple("role:ops", "aws_account:dev") == ("role:ops#member", "approver", "aws_account:dev")
    assert approver_tuple("user:u1", "aws_account:dev") == ("user:u1", "approver", "aws_account:dev")
    assert approver_tuple("a@b.c", "aws_account:dev") == ("user:a@b.c", "approver", "aws_account:dev")


async def test_entry_authorizer_allows_anyone_only_without_entries():
    authz = EntryAuthorizer(RoleDirectory.from_json(ROLES))
    assert await authz.check(user="user:anyone", relation="approver", obj="aws_account:dev")
    await authz.grant(user="role:ops#member", relation="approver", obj="aws_account:dev")
    assert await authz.check(user="user:u-ops", relation="approver", obj="aws_account:dev")
    assert await authz.check(user="user:chad@example.com", relation="approver", obj="aws_account:dev")
    assert not await authz.check(user="user:anyone", relation="approver", obj="aws_account:dev")
    assert await authz.check(user="user:u-ops", relation="member", obj="role:ops")


async def test_sync_writes_missing_and_deletes_stale():
    authz = EntryAuthorizer(RoleDirectory.from_json(ROLES))
    await authz.grant(user="user:old", relation="approver", obj="aws_account:dev")
    await authz.grant(user="user:keep", relation="approver", obj="aws_account:dev")
    await authz.grant(user="user:other", relation="approver", obj="other:x")
    written, deleted = await sync_tuples(
        authz, relation="approver", object_type="aws_account",
        desired={("user:keep", "approver", "aws_account:dev"), ("user:new", "approver", "aws_account:dev")},
    )
    assert (written, deleted) == (1, 1)
    assert await authz.read(relation="approver", object_type="aws_account") == [
        ("user:keep", "approver", "aws_account:dev"),
        ("user:new", "approver", "aws_account:dev"),
    ]
    # Another type's tuples are not this sync's to touch.
    assert await authz.read(relation="approver", object_type="other") == [("user:other", "approver", "other:x")]


async def test_sync_without_a_readable_store_writes_but_never_deletes():
    class Unreadable(EntryAuthorizer):
        async def read(self, *, relation, object_type):
            raise RuntimeError("fga down")

    authz = Unreadable(RoleDirectory.from_json(ROLES))
    await authz.grant(user="user:old", relation="approver", obj="aws_account:dev")
    written, deleted = await sync_tuples(
        authz, relation="approver", object_type="aws_account",
        desired={("user:new", "approver", "aws_account:dev")},
    )
    assert (written, deleted) == (1, 0)
