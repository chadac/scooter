"""User roles: `scooter.roles` from Nix plus members admins add in the DB."""

from __future__ import annotations

import json
import logging
import time
from dataclasses import dataclass
from typing import Awaitable, Callable, Iterable

logger = logging.getLogger(__name__)

ADMIN = "admin"
# How long DB-added members are trusted before the next read.
CACHE_SECONDS = 30.0

# (role, member) rows an admin added.
ExtraLoader = Callable[[], Awaitable[Iterable[tuple[str, str]]]]


@dataclass(frozen=True)
class RoleDef:
    description: str
    # Locked members from Nix, as written there.
    members: tuple[str, ...]


def normalize_member(member: str) -> str:
    """Emails compare case-insensitively; `user:` and `role:` entries are exact."""
    m = member.strip()
    if m.startswith(("user:", "role:")):
        return m
    return m.lower()


def parse_roles(text: str) -> dict[str, RoleDef]:
    """The SCOOTER_ROLES JSON (`{name: {description, members}}`) as RoleDefs; `admin` always exists."""
    raw = json.loads(text or "{}")
    roles = {
        name: RoleDef(
            description=str(r.get("description", "")),
            members=tuple(normalize_member(m) for m in r.get("members", [])),
        )
        for name, r in raw.items()
    }
    roles.setdefault(ADMIN, RoleDef(description="", members=()))
    return roles


class RoleDirectory:
    """Resolves who is in which role, from Nix plus a cached read of the DB additions."""

    def __init__(
        self,
        declared: dict[str, RoleDef],
        *,
        extra: ExtraLoader | None = None,
        cache_seconds: float = CACHE_SECONDS,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._declared = declared
        self._extra_loader = extra
        self._cache_seconds = cache_seconds
        self._clock = clock
        self._extra: dict[str, set[str]] = {}
        self._loaded_at: float | None = None
        self._expanded: dict[str, frozenset[str]] = self._expand()

    @classmethod
    def from_json(cls, text: str, **kw) -> "RoleDirectory":
        return cls(parse_roles(text), **kw)

    def declared(self) -> dict[str, RoleDef]:
        return dict(self._declared)

    async def refresh(self, *, force: bool = False) -> None:
        """Re-read the DB additions when the cache is stale; on error keep what we had."""
        if self._extra_loader is None:
            return
        now = self._clock()
        if not force and self._loaded_at is not None and now - self._loaded_at < self._cache_seconds:
            return
        try:
            rows = await self._extra_loader()
        except Exception:
            # Locked Nix members still work without the DB.
            logger.exception("reading role_members failed; using the members already loaded")
            self._loaded_at = now
            return
        extra: dict[str, set[str]] = {}
        for role, member in rows:
            # Rows for roles Nix no longer declares are stale.
            if role in self._declared:
                extra.setdefault(role, set()).add(normalize_member(member))
        self._extra = extra
        self._loaded_at = now
        self._expanded = self._expand()

    def _expand(self) -> dict[str, frozenset[str]]:
        out: dict[str, frozenset[str]] = {}

        def walk(role: str, seen: frozenset[str]) -> set[str]:
            if role in out:
                return set(out[role])
            d = self._declared.get(role)
            if d is None or role in seen:
                return set()
            members: set[str] = set()
            for m in (*d.members, *self._extra.get(role, ())):
                if m.startswith("role:"):
                    members |= walk(m[len("role:"):], seen | {role})
                else:
                    members.add(m)
            return members

        for name in self._declared:
            out[name] = frozenset(walk(name, frozenset()))
        return out

    async def members(self, role: str) -> frozenset[str]:
        """Everyone in `role`, expanded: lowercased emails and `user:<id>` entries."""
        await self.refresh()
        return self._expanded.get(role, frozenset())

    async def extra_members(self, role: str) -> frozenset[str]:
        """Only the members an admin added to `role` in the DB."""
        await self.refresh()
        return frozenset(self._extra.get(role, ()))

    async def has(self, principal: str, role: str) -> bool:
        """Whether a principal (an email or a user id) is in `role`."""
        return bool(_keys(principal) & await self.members(role))

    async def roles_of(self, *, id: str = "", email: str = "") -> frozenset[str]:
        """Every role a user with this id and email is in."""
        await self.refresh()
        keys = _keys(id, email=email)
        return frozenset(r for r, ms in self._expanded.items() if keys & ms)


def _keys(principal: str, *, email: str = "") -> set[str]:
    """The member strings a principal can match: as an email, and as a user id."""
    keys: set[str] = set()
    for p in (principal, email):
        p = p.strip()
        if not p:
            continue
        if "@" in p:
            keys.add(p.lower())
        keys.add(f"user:{p}")
    return keys


def role_tuples(declared: dict[str, RoleDef], extra: dict[str, frozenset[str]]) -> set[tuple[str, str, str]]:
    """The OpenFGA `member` tuples for every role: direct users, and included roles as usersets."""
    from .authz import role_userset, user_object

    out: set[tuple[str, str, str]] = set()
    for name, d in declared.items():
        for m in (*d.members, *extra.get(name, ())):
            if m.startswith("role:"):
                out.add((role_userset(m[len("role:"):]), "member", f"role:{name}"))
            else:
                out.add((user_object(m[len("user:"):] if m.startswith("user:") else m), "member", f"role:{name}"))
    return out
