"""What an approved `ask` leaves: a grant of one capability at a scope, until it expires.

A grant from "Allow once" carries the request's `once` key and is used up by the one
request with that key. The Approvals tab lists grants through `PermissionGrantSource`,
where an approver may extend (never past the rule's ttl from now), revive or revoke one.
"""

from __future__ import annotations

import json
import time
import uuid
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Callable, Mapping

from sqlalchemy import select, update

from scooter_schema.broker import PermissionGrants as _Row

from .grants import ACTIVE, EXPIRED, EXTEND, REVIVE, REVOKE, REVOKED, GrantChange, GrantError, GrantVerb, GrantView
from .permissions import AskHooks, Scope, glob_match

if TYPE_CHECKING:
    from .approvals import Approvals, Approver
    from .permissions import Permissions

PRESETS = (15, 30, 60, 240, 480, 1440)


def _now_ms() -> int:
    return int(time.time() * 1000)


@dataclass(frozen=True)
class Grant:
    id: str
    conversation_id: str
    provider: str
    capability: str
    scope: Scope
    request_id: str
    approved_by: str
    created_at: int
    expires_at: int
    once: str | None = None
    used_at: int | None = None
    revoked_at: int | None = None
    revoked_by: str | None = None
    parent_id: str | None = None

    def active(self, now: int | None = None) -> bool:
        return (self.revoked_at is None and self.used_at is None
                and self.expires_at > (now if now is not None else _now_ms()))


def covers(hooks: AskHooks | None, capability: str, approved: Scope, actual: Scope) -> bool:
    """Whether a grant's scope covers a request's: every approved key, by its hook or glob."""
    for key, want in approved.items():
        if key not in actual:
            return False
        got = actual[key]
        custom = hooks.covers(capability, key, want, got) if hooks else None
        if custom is not None:
            if not custom:
                return False
            continue
        globs = want if isinstance(want, list) else [want]
        if not isinstance(got, str) or not any(isinstance(g, str) and glob_match(g, got, sep=None) for g in globs):
            return False
    return True


def _grant(row: _Row) -> Grant:
    return Grant(
        id=row.id, conversation_id=row.conversation_id, provider=row.provider, capability=row.capability,
        scope=json.loads(row.scope), request_id=row.request_id, approved_by=row.approved_by,
        created_at=row.created_at, expires_at=row.expires_at, once=row.once_key, used_at=row.used_at,
        revoked_at=row.revoked_at, revoked_by=row.revoked_by, parent_id=row.parent_id,
    )


def _live(now: int) -> tuple:
    return (_Row.revoked_at.is_(None), _Row.used_at.is_(None), _Row.expires_at > now)


@dataclass
class GrantStore:
    """Grants in the broker database's `permission_grants` table."""

    sessions: Callable[[], Any]

    async def add(self, conversation_id: str, provider: str, capability: str, scope: Scope, *, seconds: int,
                  approved_by: str, request_id: str, once: str | None = None, parent_id: str | None = None) -> Grant:
        now = _now_ms()
        row = _Row(
            id=str(uuid.uuid4()), conversation_id=conversation_id, provider=provider, capability=capability,
            scope=json.dumps(dict(scope), sort_keys=True), once_key=once, request_id=request_id,
            approved_by=approved_by, created_at=now, expires_at=now + seconds * 1000, parent_id=parent_id,
        )
        async with self.sessions()() as s, s.begin():
            s.add(row)
        return _grant(row)

    async def get(self, grant_id: str) -> Grant | None:
        async with self.sessions()() as s:
            row = await s.get(_Row, grant_id)
        return _grant(row) if row else None

    async def live(self, conversation_id: str, provider: str) -> list[Grant]:
        q = select(_Row).where(_Row.conversation_id == conversation_id, _Row.provider == provider, *_live(_now_ms()))
        async with self.sessions()() as s:
            return [_grant(r) for r in (await s.scalars(q)).all()]

    async def all(self, conversation_id: str) -> list[Grant]:
        q = select(_Row).where(_Row.conversation_id == conversation_id).order_by(_Row.created_at.desc())
        async with self.sessions()() as s:
            return [_grant(r) for r in (await s.scalars(q)).all()]

    async def use_once(self, conversation_id: str, provider: str, once: str) -> bool:
        """Use up the live allow-once grants for this exact request; False when there are none."""
        now = _now_ms()
        async with self.sessions()() as s, s.begin():
            done = await s.execute(
                update(_Row)
                .where(_Row.conversation_id == conversation_id, _Row.provider == provider, _Row.once_key == once,
                       *_live(now))
                .values(used_at=now)
                .execution_options(synchronize_session=False)
            )
        return done.rowcount > 0

    async def _end(self, *where: Any, **values: Any) -> int:
        async with self.sessions()() as s, s.begin():
            done = await s.execute(
                update(_Row).where(*where, *_live(_now_ms())).values(**values)
                .execution_options(synchronize_session=False)
            )
        return done.rowcount

    async def set_expiry(self, grant_id: str, expires_at: int) -> Grant | None:
        return await self.get(grant_id) if await self._end(_Row.id == grant_id, expires_at=expires_at) else None

    async def revoke(self, grant_id: str, by: str) -> Grant | None:
        done = await self._end(_Row.id == grant_id, revoked_at=_now_ms(), revoked_by=by)
        return await self.get(grant_id) if done else None

    async def revoke_conversation(self, conversation_id: str, by: str) -> int:
        return await self._end(_Row.conversation_id == conversation_id, revoked_at=_now_ms(), revoked_by=by)


def scope_text(scope: Scope) -> str:
    return ", ".join(f"{k} = {json.dumps(v)}" for k, v in sorted(scope.items())) or "everywhere"


def iso(ms: int) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ms / 1000))


@dataclass
class PermissionGrantSource:
    """The Approvals tab's view of permission grants; whoever could approve the request may change its grant."""

    store: GrantStore
    approvals: "Approvals[Any]"
    # Each provider's loaded permissions, for its rule's ttl.
    perms: Mapping[str, "Permissions"] = field(default_factory=dict)

    def _ttl_minutes(self, g: Grant) -> int:
        p = self.perms.get(g.provider)
        if p is None or p.rule(g.capability).effect != "ask":
            return 0
        return p.rule(g.capability).ttl // 60

    def view(self, g: Grant) -> GrantView:
        now = _now_ms()
        top = self._ttl_minutes(g)
        presets = [m for m in PRESETS if m <= top] or ([top] if top else [])
        if g.active(now):
            status = ACTIVE
            verbs = [GrantVerb(REVOKE, "Revoke")]
            if presets and g.once is None:
                verbs = [GrantVerb(EXTEND, "Extend", presets), *verbs]
        else:
            status = REVOKED if g.revoked_at is not None else EXPIRED
            verbs = [GrantVerb(REVIVE, "Revive", presets)] if presets and g.once is None else []
        once = " once" if g.once else ""
        return GrantView(
            id=g.id, conversation_id=g.conversation_id, title=f"{g.provider}: {g.capability}{once}",
            scope=[f"{g.provider}:{g.capability}", scope_text(g.scope)], status=status,
            granted_by=g.approved_by, granted_at=g.created_at, expires_at=g.expires_at, verbs=verbs,
            parent_id=g.parent_id, ended_at=g.revoked_at or g.used_at, ended_by=g.revoked_by,
        )

    async def list(self, conversation_id: str) -> list[GrantView]:
        return [self.view(g) for g in await self.store.all(conversation_id)]

    async def get(self, grant_id: str) -> GrantView | None:
        g = await self.store.get(grant_id)
        return self.view(g) if g else None

    async def may_act(self, grant: GrantView, verb: str, who: "Approver") -> bool:
        g = await self.store.get(grant.id)
        req = await self.approvals.get(g.request_id) if g else None
        return req is not None and await self.approvals.allowed(req, who)

    async def act(self, grant: GrantView, verb: str, who: "Approver", minutes: int | None) -> GrantChange:
        g = await self.store.get(grant.id)
        if g is None:
            raise GrantError("no such grant", 404)
        what = f"{g.provider}:{g.capability} ({scope_text(g.scope)})"
        if verb == REVOKE:
            done = await self.store.revoke(g.id, who.id)
            if done is None:
                raise GrantError("the grant already ended", 409)
            return GrantChange(self.view(done), f"The user revoked {what}; ask again if you still need it.")
        seconds = (minutes or 0) * 60
        if verb == REVIVE:
            new = await self.store.add(g.conversation_id, g.provider, g.capability, g.scope, seconds=seconds,
                                       approved_by=who.id, request_id=g.request_id, parent_id=g.id)
            return GrantChange(self.view(new), f"The user renewed {what} until {iso(new.expires_at)}.")
        # Never past the rule's ttl from now.
        until = min(max(g.expires_at, _now_ms()) + seconds * 1000, _now_ms() + self._ttl_minutes(g) * 60_000)
        done = await self.store.set_expiry(g.id, until)
        if done is None:
            raise GrantError("the grant already ended; revive it instead", 409)
        return GrantChange(self.view(done), f"The user extended {what} until {iso(done.expires_at)}.")

    async def revoke_conversation(self, conversation_id: str) -> int:
        return await self.store.revoke_conversation(conversation_id, "conversation deleted")
