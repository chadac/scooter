"""The authorization contract a provider is authorized against, not an implementation.

The protocol a provider is typed against, plus the stand-ins used when FGA is
unconfigured; the OpenFGA implementation stays in the broker app, which hands
the built authorizer to each provider through `BrokerContext`. A contrib can only
receive an authorizer, never build one, or the gate would be advisory.
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Iterable, Protocol

if TYPE_CHECKING:
    from .roles import RoleDirectory

logger = logging.getLogger(__name__)

Tuple = tuple[str, str, str]  # (user, relation, object)


class Authorizer(Protocol):
    async def check(self, *, user: str, relation: str, obj: str) -> bool:
        """True if `user` has `relation` to `obj`."""
        ...

    async def grant(self, *, user: str, relation: str, obj: str) -> None:
        """Record a relationship tuple; a provider seeds its own tuples because it owns its object namespace."""
        ...

    async def revoke(self, *, user: str, relation: str, obj: str) -> None:
        """Delete a relationship tuple; deleting one that is absent is not an error."""
        ...

    async def read(self, *, relation: str, object_type: str) -> list[Tuple]:
        """Every tuple with `relation` on an object of `object_type`."""
        ...


class NoopAuthorizer:
    """The allow-everything stand-in, for tests and a broker with no role directory."""

    async def check(self, *, user: str, relation: str, obj: str) -> bool:
        return True

    async def grant(self, *, user: str, relation: str, obj: str) -> None:
        return None

    async def revoke(self, *, user: str, relation: str, obj: str) -> None:
        return None

    async def read(self, *, relation: str, object_type: str) -> list[Tuple]:
        return []


class EntryAuthorizer:
    """FGA off: in-memory tuples, roles from the directory; no tuples allows anyone."""

    def __init__(self, roles: "RoleDirectory") -> None:
        self._roles = roles
        self._tuples: set[Tuple] = set()

    async def check(self, *, user: str, relation: str, obj: str) -> bool:
        if obj.startswith("role:") and relation == "member":
            return await self._roles.has(principal_of(user), obj[len("role:"):])
        holders = {u for (u, r, o) in self._tuples if r == relation and o == obj}
        if not holders:
            return True
        if user in holders:
            return True
        principal = principal_of(user)
        for h in holders:
            role = role_of_userset(h)
            if role is not None and await self._roles.has(principal, role):
                return True
        return False

    async def grant(self, *, user: str, relation: str, obj: str) -> None:
        self._tuples.add((user, relation, obj))

    async def revoke(self, *, user: str, relation: str, obj: str) -> None:
        self._tuples.discard((user, relation, obj))

    async def read(self, *, relation: str, object_type: str) -> list[Tuple]:
        prefix = f"{object_type}:"
        return sorted(t for t in self._tuples if t[1] == relation and t[2].startswith(prefix))


def user_object(user: str) -> str:
    """The OpenFGA user id for a human, shared by every provider's tuples."""
    return f"user:{user}"


def role_userset(role: str) -> str:
    """The OpenFGA userset for everyone in `role`."""
    return f"role:{role}#member"


def principal_of(user: str) -> str:
    """`user:<x>` -> `x`; anything else unchanged."""
    return user[len("user:"):] if user.startswith("user:") else user


def role_of_userset(user: str) -> str | None:
    """`role:<name>#member` -> name, else None."""
    if user.startswith("role:") and user.endswith("#member"):
        return user[len("role:"):-len("#member")]
    return None


def entry_user(entry: str) -> str:
    """An approver-list entry as a tuple's user: `role:<n>` is the role's userset, `user:<x>` and a bare `x` are `user:<x>`."""
    if entry.startswith("role:"):
        return role_userset(entry[len("role:"):])
    return user_object(principal_of(entry))


def approver_tuple(entry: str, obj: str, relation: str = "approver") -> Tuple:
    """The tuple that makes approver-list `entry` an approver of `obj`."""
    return (entry_user(entry), relation, obj)


async def sync_tuples(
    authorizer: Authorizer, *, relation: str, object_type: str, desired: Iterable[Tuple]
) -> tuple[int, int]:
    """Make `relation` tuples on `object_type` exactly `desired`, deleting the rest."""
    want = set(desired)
    try:
        have = set(await authorizer.read(relation=relation, object_type=object_type))
    except Exception:
        # Grant anyway; deletes wait for a readable store.
        logger.exception("reading tuples failed; writing without deleting", extra={"fga_type": object_type})
        have = set()
        want_only = True
    else:
        want_only = False
    written = deleted = 0
    for user, rel, obj in sorted(want - have):
        try:
            await authorizer.grant(user=user, relation=rel, obj=obj)
            written += 1
        except Exception:
            logger.exception("failed writing tuple", extra={"fga_user": user, "relation": rel, "fga_object": obj})
    for user, rel, obj in [] if want_only else sorted(have - want):
        try:
            await authorizer.revoke(user=user, relation=rel, obj=obj)
            deleted += 1
        except Exception:
            logger.exception("failed deleting tuple", extra={"fga_user": user, "relation": rel, "fga_object": obj})
    return written, deleted
