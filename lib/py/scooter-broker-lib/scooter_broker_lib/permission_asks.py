"""`ask`: one approval card per capability, and the grant an approval leaves for its rule's ttl.

A request whose strictest capability is `ask` is denied with `ask:<request ids>`
until each of those capabilities has an approval younger than its ttl in this
conversation. The cards live in the shared approvals table under the
`permissions` contrib, mounted at /permissions/approvals.

Who may approve: the rule's approvers (Nix has already filled in the contrib's
and the deployment's), checked as `approver` on `permission:<provider>/<capability>`.
With no approvers, the conversation owner, as every other approval. `selfApprove =
false` keeps the owner from approving their own agent's request.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Iterable

from .approvals import Approvals, ApprovalRequest, Approver, Card, Decision as Answer, TooManyPending
from .authz import Authorizer, NoopAuthorizer, approver_tuple, sync_tuples, user_object
from .forge.policy import Decision
from .types import Identity, Provider

if TYPE_CHECKING:
    from .permissions import Permissions

logger = logging.getLogger(__name__)

CONTRIB = "permissions"
KIND = "permissions.ask"
FGA_TYPE = "permission"


def fga_object(provider: str, capability: str) -> str:
    return f"{FGA_TYPE}:{provider}/{capability}"


@dataclass
class Ask:
    """One capability a request needs approved."""

    provider: str
    capability: str
    description: str
    what: str
    ttl: int
    approvers: list[str] = field(default_factory=list)
    self_approve: bool = True


def _duration(seconds: int) -> str:
    for unit, size in (("d", 86400), ("h", 3600), ("m", 60)):
        if seconds >= size and seconds % size == 0:
            return f"{seconds // size}{unit}"
    return f"{seconds}s"


def card(req: ApprovalRequest[Ask]) -> Card:
    a = req.payload
    doing = a.description.rstrip(".") or a.capability
    return Card(
        message=(f"The agent wants to use {a.provider}: {doing} ({a.what}). "
                 f"Approving allows {a.provider}:{a.capability} in this conversation for {_duration(a.ttl)}."),
        data={"provider": a.provider, "capability": a.capability, "what": a.what, "ttl": a.ttl},
    )


@dataclass
class PermissionAsks:
    approvals: Approvals[Ask]
    owners: Any
    authorizer: Authorizer = field(default_factory=NoopAuthorizer)
    # The approver claim the FGA tuples are written with, as the AWS contrib's.
    approver_claim: str = "email"

    def __post_init__(self) -> None:
        self.approvals.may_approve = self.may_approve
        self.approvals.on("approve")(self._approved)
        self.approvals.on("deny")(self._denied)

    @classmethod
    def build(cls, store_config: Any, owners: Any, authorizer: Authorizer, cards: Any = None) -> "PermissionAsks":
        approvals: Approvals[Ask] = Approvals(contrib=CONTRIB, kind=KIND, payload=Ask, render=card, max_pending=10)
        approvals.configure(store_config, cards)
        return cls(approvals, owners, authorizer)

    async def ask(self, perms: "Permissions", capabilities: tuple[str, ...], identity: Identity, what: str) -> Decision:
        cid = identity.conversation_id
        if not cid:
            return Decision.deny(f"{perms.provider}:{','.join(capabilities)} needs approval, and there is no conversation to ask in")
        missing = await self._unapproved(perms, capabilities, cid)
        if not missing:
            return Decision.allow(f"{perms.provider}:{','.join(capabilities)} approved")
        pending = await self.approvals.pending(conversation_id=cid)
        ids, owner = [], None
        for c in missing:
            req = next((p for p in pending if (p.payload.provider, p.payload.capability) == (perms.provider, c)), None)
            if req is None:
                if owner is None:
                    access = await self.owners.access(cid) if self.owners else None
                    owner = access.owner if access else None
                    if not owner:
                        return Decision.deny(f"{perms.provider}:{c} needs approval, and this conversation has no owner to ask")
                rule, cap = perms.rule(c), perms.capability(c)
                ask = Ask(perms.provider, c, cap.description if cap else "", what, rule.ttl,
                          list(rule.approvers), rule.self_approve)
                try:
                    req = await self.approvals.request(cid, ask, owner=owner)
                except TooManyPending as e:
                    return Decision.deny(str(e))
            ids.append(req.id)
        return Decision.deny(
            f"ask:{','.join(ids)} {perms.provider}:{','.join(missing)} needs approval for {what}. "
            "A card is in the conversation: stop, tell the user you are waiting, and retry once it is approved."
        )

    async def _unapproved(self, perms: "Permissions", capabilities: tuple[str, ...], cid: str) -> list[str]:
        now = int(time.time() * 1000)
        longest = max(perms.rule(c).ttl for c in capabilities)
        approved = await self.approvals.answered(conversation_id=cid, status="approve", since=now - longest * 1000)
        live = {
            r.payload.capability for r in approved
            if r.payload.provider == perms.provider and (r.decided_at or 0) + perms.rule(r.payload.capability).ttl * 1000 > now
        }
        return [c for c in capabilities if c not in live]

    async def may_approve(self, req: ApprovalRequest[Ask], who: Approver) -> bool:
        a = req.payload
        if who.id == req.owner and not a.self_approve:
            return False
        if not a.approvers:
            return who.id == req.owner
        principal = (who.email if self.approver_claim == "email" else who.name if self.approver_claim == "name" else None) or who.id
        return await self.authorizer.check(user=user_object(principal), relation="approver", obj=fga_object(a.provider, a.capability))

    async def _approved(self, req: ApprovalRequest[Ask], who: Approver) -> Answer:
        a = req.payload
        return Answer(f"The user approved {a.provider}:{a.capability} for {_duration(a.ttl)}. Retry {a.what}.")

    async def _denied(self, req: ApprovalRequest[Ask], who: Approver) -> Answer:
        a = req.payload
        return Answer(f"The user denied {a.provider}:{a.capability}, so do not retry {a.what}.")

    async def sync_approvers(self, perms: Iterable["Permissions"]) -> None:
        """Make `approver` tuples on `permission:` objects match every `ask` rule's approvers."""
        desired = {
            approver_tuple(entry, fga_object(p.provider, cid))
            for p in perms for cid, rule in p.rules.items() if rule.effect == "ask" for entry in rule.approvers
        }
        try:
            await sync_tuples(self.authorizer, relation="approver", object_type=FGA_TYPE, desired=desired)
        except Exception:
            logger.exception("failed syncing permission approver tuples")

    def provider(self, providers: Iterable[Provider]) -> Provider:
        """The `permissions` provider that mounts the approval routes and syncs approvers at startup."""
        perms = [p.permissions for p in providers if p.permissions is not None]

        async def on_startup() -> None:
            await self.sync_approvers(perms)

        return Provider(name=CONTRIB, transports=[self.approvals], on_startup=on_startup)
