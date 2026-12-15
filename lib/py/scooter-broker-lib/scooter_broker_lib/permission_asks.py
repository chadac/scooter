"""`ask`: one approval card per request, and the scoped grants an approval leaves.

A request whose strictest capability is `ask` is denied with `ask:<request id>` until
each capability it needs is covered by a live grant in this conversation (see
permission_grants). Its card offers:

- "Allow once": one grant per capability, used up by the one retry of this exact request;
- "Allow for <ttl>": one grant per capability at the request's scope, for the rule's ttl;
- "Deny".

An agent may also ask ahead with the `permissions_request` tool, for a scope it names
(globs allowed) and up to the rule's ttl. The cards live in the shared approvals table
under the `permissions` contrib, mounted at /permissions/approvals; grants are listed and
changed at /permissions/grants.

Who may approve: every needed capability's rule approvers (Nix has already filled in the
contrib's and the deployment's), checked as `approver` on `permission:<provider>/<capability>`.
With no approvers, the conversation owner, as every other approval. `selfApprove = false`
keeps the owner from approving their own agent's request.
"""

from __future__ import annotations

import logging
from dataclasses import asdict, dataclass, field
from typing import TYPE_CHECKING, Any, Iterable, Mapping

from .approvals import Approvals, ApprovalRequest, Approver, Card, Decision as Answer, TooManyPending
from .authz import Authorizer, NoopAuthorizer, approver_tuple, sync_tuples, user_object
from .forge.policy import Decision
from .grants import Grants
from .permission_grants import GrantStore, PermissionGrantSource, covers, scope_text
from .permissions import Asked, Need, Scope
from .types import Identity, Provider

if TYPE_CHECKING:
    from .permissions import Permissions

logger = logging.getLogger(__name__)

CONTRIB = "permissions"
KIND = "permissions.ask"
FGA_TYPE = "permission"
APPROVE = "approve"
ONCE = "approve-once"
DENY = "deny"


def fga_object(provider: str, capability: str) -> str:
    return f"{FGA_TYPE}:{provider}/{capability}"


@dataclass
class Asking:
    """One capability on a card, with what its rule says about approving it."""

    capability: str
    description: str
    scope: dict[str, Any]
    ttl: int
    approvers: list[str] = field(default_factory=list)
    self_approve: bool = True


@dataclass
class Ask:
    """One card: the capabilities a request (or the agent, ahead of time) needs approved."""

    provider: str
    needs: list[dict[str, Any]]
    what: str
    # The request's allow-once key; None offers no "Allow once".
    once: str | None = None
    # Asked ahead: the duration wanted, and why.
    seconds: int | None = None
    reason: str = ""
    detail: str = ""

    @property
    def asking(self) -> list[Asking]:
        return [Asking(**n) for n in self.needs]

    def duration(self, n: Asking) -> int:
        return min(self.seconds, n.ttl) if self.seconds else n.ttl


def _duration(seconds: int) -> str:
    for unit, size in (("d", 86400), ("h", 3600), ("m", 60)):
        if seconds >= size and seconds % size == 0:
            return f"{seconds // size}{unit}"
    return f"{seconds}s"


def card(req: ApprovalRequest[Ask]) -> Card:
    a = req.payload
    lines = []
    for n in a.asking:
        doing = n.description.rstrip(".") or n.capability
        at = f" at {scope_text(n.scope)}" if n.scope else ""
        lines.append(f"- {a.provider}:{n.capability} ({doing}){at}, for up to {_duration(a.duration(n))}")
    head = "The agent asks ahead for" if a.seconds else f"The agent needs approval for {a.what} on {a.provider}"
    message = f"{head}:\n" + "\n".join(lines)
    if a.reason:
        message += f"\n\nWhy: {a.reason}"
    if a.detail:
        message += f"\n\n{a.detail}"
    durations = {a.duration(n) for n in a.asking}
    options = [{"optionId": APPROVE, "kind": "allow_always",
                "name": f"Allow for {_duration(durations.pop())}" if len(durations) == 1 else "Allow for the times above"}]
    if a.once:
        options.insert(0, {"optionId": ONCE, "name": "Allow once", "kind": "allow_once"})
    options.append({"optionId": DENY, "name": "Deny", "kind": "reject_once"})
    return Card(message=message, options=options,
                data={"provider": a.provider, "what": a.what, "needs": a.needs, "once": a.once is not None})


def _payload(**raw: Any) -> Ask:
    """An Ask from its stored JSON, including a row from before cards had scopes."""
    if "needs" not in raw:
        raw = {"provider": raw["provider"], "what": raw["what"], "needs": [{
            "capability": raw["capability"], "description": raw.get("description", ""), "scope": {},
            "ttl": raw["ttl"], "approvers": raw.get("approvers", []), "self_approve": raw.get("self_approve", True),
        }]}
    return Ask(**raw)


class AskError(ValueError):
    """A `permissions_request` the rules can't take; the message says why."""


@dataclass
class PermissionAsks:
    approvals: Approvals[Ask]
    owners: Any
    authorizer: Authorizer = field(default_factory=NoopAuthorizer)
    # The approver claim the FGA tuples are written with, as the AWS contrib's.
    approver_claim: str = "email"
    store: GrantStore = field(init=False)
    perms: dict[str, "Permissions"] = field(default_factory=dict, init=False)

    def __post_init__(self) -> None:
        self.approvals.may_approve = self.may_approve
        self.approvals.on(APPROVE)(self._approved)
        self.approvals.on(ONCE)(self._approved_once)
        self.approvals.on(DENY)(self._denied)
        self.store = GrantStore(self.approvals._ready)

    @classmethod
    def build(cls, store_config: Any, owners: Any, authorizer: Authorizer, cards: Any = None) -> "PermissionAsks":
        approvals: Approvals[Ask] = Approvals(contrib=CONTRIB, kind=KIND, payload=_payload, render=card,
                                              gated=frozenset({APPROVE, ONCE}), max_pending=10)
        approvals.configure(store_config, cards)
        return cls(approvals, owners, authorizer)

    async def ask(self, perms: "Permissions", needs: tuple[Need, ...], identity: Identity, asked: Asked) -> Decision:
        cid = identity.conversation_id
        names = ",".join(n.capability for n in needs)
        if not cid:
            return Decision.deny(f"{perms.provider}:{names} needs approval, and there is no conversation to ask in")
        live = await self.store.live(cid, perms.provider)
        missing = [n for n in needs if not any(
            g.once is None and g.capability == n.capability and covers(perms.hooks, n.capability, g.scope, n.scope)
            for g in live
        )]
        if not missing:
            return Decision.allow(f"{perms.provider}:{names} approved")
        if asked.once and await self.store.use_once(cid, perms.provider, asked.once):
            return Decision.allow(f"{perms.provider}:{names} approved once")
        pending = await self.approvals.pending(conversation_id=cid)
        wanted = [self._asking(perms, n) for n in missing]
        req = next((p for p in pending if p.payload.provider == perms.provider and not p.payload.seconds
                    and p.payload.once == asked.once and p.payload.needs == wanted), None)
        if req is None:
            detail = ""
            if perms.hooks and asked.request is not None:
                try:
                    detail = await perms.hooks.detail(asked.request, tuple(missing))
                except Exception:
                    logger.exception("permission card detail failed", extra={"provider": perms.provider})
            try:
                req = await self._raise(cid, Ask(perms.provider, wanted, asked.what, asked.once, detail=detail))
            except AskError as e:
                return Decision.deny(str(e))
        ahead = "; ".join(f"{n.capability} by {list(c.scope)}" for n in missing
                          if (c := perms.capability(n.capability)) is not None and c.scope)
        return Decision.deny(
            f"ask:{req.id} {perms.provider}:{','.join(n.capability for n in missing)} needs approval for {asked.what}. "
            "A card is in the conversation: stop, tell the user you are waiting, and retry once it is approved."
            + (f" For many such calls, permissions_request can ask ahead for a scope ({ahead})." if ahead else "")
        )

    async def request(self, identity: Identity, provider: str, capability: str, scope: Scope,
                      minutes: int, reason: str, summary: str = "") -> ApprovalRequest[Ask]:
        """Ask ahead for `capability` at `scope` for `minutes`; AskError when the rules won't take it."""
        perms = self.perms.get(provider)
        cap = perms.capability(capability) if perms else None
        if perms is None or cap is None:
            raise AskError(f"{provider}:{capability} is not a capability here")
        effect = perms.rule(capability).on("mcp")
        if effect != "ask":
            raise AskError(f"{provider}:{capability} is {'already allowed' if effect == 'allow' else 'denied'}; there is nothing to ask for")
        # A card the conversation could never use is not raised.
        if unmet := await perms.unmet(perms.requires(capability), identity):
            raise AskError(unmet)
        if set(scope) != set(cap.scope):
            raise AskError(f"{provider}:{capability} is scoped by {list(cap.scope) or 'nothing'}; give exactly those keys "
                           "(a glob such as \"*\" for any value)")
        if not all(isinstance(v, str) or (isinstance(v, list) and v and all(isinstance(s, str) for s in v))
                   for v in scope.values()):
            raise AskError("each scope value is a string or a non-empty list of strings, each a glob")
        ttl = perms.rule(capability).ttl
        if not isinstance(minutes, int) or minutes <= 0 or minutes * 60 > ttl:
            raise AskError(f"minutes must be from 1 to {ttl // 60}, the most {provider}:{capability} allows")
        if not identity.conversation_id:
            raise AskError("there is no conversation to ask in")
        wanted = [self._asking(perms, Need(capability, dict(scope)))]
        for p in await self.approvals.pending(conversation_id=identity.conversation_id):
            if p.payload.provider == provider and p.payload.needs == wanted and p.payload.seconds == minutes * 60:
                return p
        what = f"use {provider}:{capability}"
        ask = Ask(provider, wanted, what, seconds=minutes * 60, reason=reason)
        return await self._raise(identity.conversation_id, ask, summary)

    def _asking(self, perms: "Permissions", n: Need) -> dict[str, Any]:
        rule, cap = perms.rule(n.capability), perms.capability(n.capability)
        return asdict(Asking(n.capability, cap.description if cap else "", dict(n.scope), rule.ttl,
                             list(rule.approvers), rule.self_approve))

    async def _raise(self, cid: str, ask: Ask, summary: str | None = None) -> ApprovalRequest[Ask]:
        access = await self.owners.access(cid) if self.owners else None
        owner = access.owner if access else None
        if not owner:
            raise AskError(f"{ask.provider} needs approval, and this conversation has no owner to ask")
        try:
            return await self.approvals.request(cid, ask, owner=owner, summary=summary)
        except TooManyPending as e:
            raise AskError(str(e)) from None

    async def may_approve(self, req: ApprovalRequest[Ask], who: Approver) -> bool:
        a = req.payload
        for n in a.asking:
            if who.id == req.owner and not n.self_approve:
                return False
            if not n.approvers:
                if who.id != req.owner:
                    return False
                continue
            principal = (who.email if self.approver_claim == "email" else who.name if self.approver_claim == "name" else None) or who.id
            if not await self.authorizer.check(user=user_object(principal), relation="approver",
                                               obj=fga_object(a.provider, n.capability)):
                return False
        return True

    async def _approved_once(self, req: ApprovalRequest[Ask], who: Approver) -> Answer:
        return await self._approved(req, who, once=True)

    async def _approved(self, req: ApprovalRequest[Ask], who: Approver, once: bool = False) -> Answer:
        a = req.payload
        key = a.once if once else None
        for n in a.asking:
            await self.store.add(req.conversation_id, a.provider, n.capability, n.scope, seconds=a.duration(n),
                                 approved_by=who.id, request_id=req.id, once=key)
        names = ", ".join(f"{a.provider}:{n.capability}" for n in a.asking)
        if key:
            return Answer(f"The user approved {names} once. Retry {a.what} exactly as before; it works one time.")
        if a.seconds:
            return Answer(f"The user approved {names} for {_duration(a.seconds)}.")
        return Answer(f"The user approved {names}. Retry {a.what}.")

    async def _denied(self, req: ApprovalRequest[Ask], who: Approver) -> Answer:
        a = req.payload
        names = ", ".join(f"{a.provider}:{n.capability}" for n in a.asking)
        return Answer(f"The user denied {names}, so do not retry {a.what}.")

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
        """The `permissions` provider: approval and grant routes, the agent's tools, and approver sync at startup."""
        from .permission_tools import tools

        self.perms = {p.name: p.permissions for p in providers if p.permissions is not None}

        async def on_startup() -> None:
            await self.sync_approvers(self.perms.values())

        source = PermissionGrantSource(self.store, self.approvals, self.perms)
        return Provider(name=CONTRIB, transports=[self.approvals, Grants(CONTRIB, source), tools(self)],
                        on_startup=on_startup)
