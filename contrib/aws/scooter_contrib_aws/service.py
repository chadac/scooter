"""Permission service: the request lifecycle behind the thin transport routes.

Wires the policy guardrails, the store, the IamProvisioner and the in-memory
credential cache; see models.RequestStatus for the states a request moves through.
"""

from __future__ import annotations

import asyncio
import logging
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

logger = logging.getLogger(__name__)

from . import permissions, policy
from scooter_broker_lib.approvals import task_summary
from scooter_broker_lib.authz import Authorizer, NoopAuthorizer, user_object

from .objects import aws_account_object
from .iam import IamProvisioner
from .models import PermissionRequest, RequestStatus, RiskLevel, StsCredentials, waiting
from .permissions import GrantPart, Obligation
from .store import PermissionStore


# `approved_by` when the permissions grant without a human.
AUTO_APPROVE_PRINCIPAL = "system:auto-approve"

# Re-vend an STS token this many seconds before its expiry so status() never hands out one that expires mid-call.
_CREDS_REFRESH_SKEW = 300

# A request whose teardown keeps failing is forced to EXPIRED once its creds lapsed longer ago than this.
_FORCE_EXPIRE_GRACE_HOURS = 2

# STS session bounds; role chaining caps it at an hour.
_STS_MIN, _STS_MAX = 900, 3600

# Open requests one inbox read considers, oldest first.
_INBOX_LIMIT = 500


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _aws_error_reasons(exc: Exception, *, context: str) -> list[str]:
    """Turn an IAM/STS exception into a list of reasons, prefixed by `context`, with every AWS detail kept."""
    reasons = [context]
    err = getattr(exc, "response", None)
    if isinstance(err, dict):
        e = err.get("Error", {}) or {}
        meta = err.get("ResponseMetadata", {}) or {}
        code = e.get("Code")
        msg = e.get("Message")
        op = getattr(exc, "operation_name", None)
        detail = "AWS error"
        if op:
            detail += f" on {op}"
        if code:
            detail += f" [{code}]"
        if msg:
            detail += f": {msg}"
        reasons.append(detail)
        http = meta.get("HTTPStatusCode")
        rid = meta.get("RequestId")
        extra = []
        if http:
            extra.append(f"HTTP {http}")
        if rid:
            extra.append(f"request-id {rid}")
        arn = e.get("Type") or meta.get("HTTPHeaders", {}).get("x-amzn-invoked-arn")
        if arn:
            extra.append(f"arn {arn}")
        if extra:
            reasons.append("(" + ", ".join(extra) + ")")
    else:
        reasons.append(f"{type(exc).__name__}: {exc}")
    return reasons


@dataclass
class ServiceConfig:
    """Grant length cap, broker principal and approver claim."""

    role_ttl_hours: int = 12
    broker_principal_arn: str = ""  # the broker IRSA role ARN the dynamic roles trust
    # Which identity claim ("email" | "id" | "name") an approver is authorized by; must match how the FGA `approver` tuples are seeded.
    approver_claim: str = "email"


class RequestError(Exception):
    """Validation / authorization failure with a list of human-readable reasons."""

    def __init__(self, reasons: list[str]) -> None:
        super().__init__("; ".join(reasons))
        self.reasons = reasons


@dataclass(frozen=True)
class ApprovalCheck:
    """can_approve's answer: whether, and if not why, with the request's status."""

    can_approve: bool
    reason: str | None = None  # not_pending | already_approved | not_eligible | error
    status: str | None = None  # None for an unknown request
    # An ask still waits, though parts may be live.
    pending: bool = False


@dataclass(frozen=True)
class InboxItem:
    """A request waiting on a person, as one approver sees it."""

    request: PermissionRequest
    owner: str | None  # the conversation's owner; None when unknown
    mine: bool  # the approver owns the conversation
    can_decide: bool  # the approver may both approve and deny it


class NotPending(RequestError):
    """An approve/deny for a request that no longer awaits an answer."""

    def __init__(self, req: PermissionRequest, superseded_by: str | None = None) -> None:
        reason = f"Request '{req.request_id}' is {req.status.value}, not pending"
        if superseded_by:
            reason += f"; it was replaced by '{superseded_by}'"
        super().__init__([reason])
        self.status = req.status
        self.superseded_by = superseded_by


class PermissionService:
    def __init__(
        self,
        *,
        store: PermissionStore,
        iam: IamProvisioner,
        account_registry: dict[str, dict],
        config: ServiceConfig,
        on_request=None,  # async (PermissionRequest) -> None that asks the host to raise the approval interrupt
        on_withdraw=None,  # async (PermissionRequest) -> None that asks the host to drop a superseded or revoked interrupt
        authorizer: Authorizer | None = None,  # per-account approve/deny gate; None means NoopAuthorizer
        owners=None,  # OwnerResolver: who approves an ask with no approvers
    ) -> None:
        self._store = store
        self._iam = iam
        self._registry = account_registry
        self._config = config
        self._on_request = on_request
        self._on_withdraw = on_withdraw
        self._authz: Authorizer = authorizer or NoopAuthorizer()
        self._owners = owners
        # request_id -> StsCredentials, in-memory only.
        self._creds: dict[str, StsCredentials] = {}

    # --- account discovery -------------------------------------------------
    async def accounts(self) -> dict[str, dict]:
        out: dict[str, dict] = {}
        for name, acct in self._registry.items():
            if not acct.get("enabled", False):
                continue
            try:
                summary = self._permissions_for(name).summary()
            except RequestError:
                summary = None  # requests to it are refused with the reason
            out[name] = {
                "account_id": acct.get("account_id"),
                # Human-written summary the agent uses to pick the right account.
                "description": acct.get("description", ""),
                "allowed_policy": acct.get("allowed_policy"),
                "allowed_managed_policies": acct.get("allowed_managed_policies", []),
                # Each capability's effect and ttl here.
                "permissions": summary,
            }
        return out

    # --- request (agent) ---------------------------------------------------
    async def request(
        self,
        *,
        conversation_id: str,
        target_account: str,
        justification: str,
        policy_document: dict | None = None,
        managed_policy_arns: list[str] | None = None,
        conversation_url: str | None = None,
        parent_request_id: str | None = None,
        summary: str | None = None,
    ) -> PermissionRequest:
        managed_policy_arns = managed_policy_arns or []
        risk, policy_summary, parts, needed = self._vet(target_account, policy_document, managed_policy_arns)
        summary = task_summary(summary)
        if summary is None and parent_request_id:
            # An escalation without its own summary keeps its parent's.
            parent = await self._store.get(parent_request_id)
            if parent is not None and parent.conversation_id == conversation_id:
                summary = parent.summary

        req = PermissionRequest(
            request_id=uuid.uuid4().hex[:12],
            conversation_id=conversation_id,
            target_account=target_account,
            justification=justification,
            status=RequestStatus.PENDING,
            risk_level=risk,
            policy_document=policy_document,
            managed_policy_arns=managed_policy_arns,
            policy_summary=policy_summary,
            conversation_url=conversation_url,
            parent_request_id=parent_request_id,
            requested_at=_now(),
            summary=summary,
        )
        now = datetime.now(timezone.utc)
        await self._carry_over(req, parts, now)
        for p in parts:
            if not p.obligations and p.live_from is None:
                p.start(now)
        waiting_parts = [p for p in parts if p.live_from is None]
        needed = [o for o in needed if any(o.id in p.obligations for p in waiting_parts)]
        for o in needed:
            o.parts = [p.label() for p in waiting_parts if o.id in p.obligations]
        req.approval_obligations = [o.to_json() for o in needed] or None
        req.parts = [p.to_json() for p in parts]
        await self._store.insert(req)

        # Live grants keep working until this one is live.
        await self._supersede_pending_siblings(req)

        if permissions.grant_expiry(parts, now)[0]:
            logger.info(
                "granting the allowed parts of a request",
                extra={
                    "conversation_id": req.conversation_id,
                    "request_id": req.request_id,
                    "target_account": target_account,
                    "waiting": [o.id for o in needed],
                },
            )
            req = await self._provision(req, parts, approver=AUTO_APPROVE_PRINCIPAL)
        if needed:
            await self._notify(req)
        return req

    def _vet(
        self, target_account: str, policy_document: dict | None, managed_policy_arns: list[str],
    ) -> tuple[RiskLevel, str, list[GrantPart], list[Obligation]]:
        """Check bounds and permissions; return risk, summary, parts, obligations."""
        acct = self._registry.get(target_account)
        if acct is None or not acct.get("enabled", False):
            raise RequestError([f"Account '{target_account}' is not available"])
        if policy_document is None and not managed_policy_arns:
            raise RequestError(["Must supply policy_document and/or managed_policy_arns"])
        perms = self._permissions_for(target_account)

        # Managed-policy ARNs must be allowlisted for the account.
        allowed_managed = set(acct.get("allowed_managed_policies", []))
        for arn in managed_policy_arns:
            if arn not in allowed_managed:
                raise RequestError([f"Managed policy '{arn}' is not allowed for this account"])

        errors: list[str] = []
        if policy_document is not None:
            errors += policy.validate_policy(policy_document, target_account)
            allowed_policy = acct.get("allowed_policy") or {"Statement": [{"Action": ["*"], "Resource": ["*"]}]}
            errors += policy.validate_policy_within_bounds(policy_document, allowed_policy)
        if errors:
            raise RequestError(errors)
        parts, needed, denied = permissions.plan(perms, permissions.request_parts(policy_document, managed_policy_arns))
        if denied:
            raise RequestError(denied)

        risk = RiskLevel.LOW
        summary = ""
        if policy_document is not None:
            risk = policy.classify_risk(policy_document, target_account)
            summary = policy.summarize_policy(policy_document)
        return risk, summary, parts, needed

    def _permissions_for(self, target_account: str) -> permissions.AccountPermissions:
        """The account's permissions; refuses a registry rendered without them."""
        raw = self._registry[target_account].get("permissions")
        if raw is None:
            raise RequestError([
                f"Account '{target_account}' has no permissions; the account registry must be "
                "rendered by the contribs.aws Nix module"
            ])
        try:
            return permissions.AccountPermissions.from_json(target_account, raw)
        except ValueError as e:
            raise RequestError([str(e)]) from e

    async def _carry_over(self, req: PermissionRequest, parts: list[GrantPart], now: datetime) -> None:
        """Keep a replaced grant's still-live approved parts live."""
        live: dict[tuple, GrantPart] = {}
        for sib in await self._siblings(req):
            if sib.status == RequestStatus.ACTIVE:
                for p in map(GrantPart.from_json, sib.parts or []):
                    if p.obligations and p.live(now):
                        live[p.key()] = p
        for p in parts:
            old = live.get(p.key())
            if p.obligations and old is not None and set(p.obligations) <= set(old.obligations):
                p.live_from, p.expires_at = old.live_from, old.expires_at

    async def _notify(self, req: PermissionRequest) -> None:
        # Best-effort notify so the agent-host raises the approval interrupt; a failure must not fail the request.
        if self._on_request is not None:
            try:
                await self._on_request(req)
            except Exception:
                logger.exception(
                    "on_request notify failed",
                    extra={
                        "conversation_id": req.conversation_id,
                        "request_id": req.request_id,
                        "target_account": req.target_account,
                    },
                )

    async def _withdraw(self, req: PermissionRequest) -> None:
        # Best effort: a card left behind is answered with a harmless NotPending.
        if self._on_withdraw is not None:
            try:
                await self._on_withdraw(req)
            except Exception:
                logger.exception(
                    "on_withdraw notify failed",
                    extra={
                        "conversation_id": req.conversation_id,
                        "request_id": req.request_id,
                        "target_account": req.target_account,
                    },
                )

    async def _not_pending(self, req: PermissionRequest) -> NotPending:
        """The refusal for answering `req`, naming the request that replaced it."""
        superseded_by = None
        if req.status == RequestStatus.SUPERSEDED:
            newer = [r for r in await self._siblings(req) if r.requested_at > req.requested_at]
            if newer:
                superseded_by = max(newer, key=lambda r: r.requested_at).request_id
        return NotPending(req, superseded_by)

    # --- approver identity -------------------------------------------------
    def resolve_approver(self, approver, *, fallback: str) -> str:
        """Turn the request body's `approver` (an identity dict or a plain string) into the principal the FGA check and approved_by use."""
        if isinstance(approver, dict):
            claim = self._config.approver_claim or "email"
            return approver.get(claim) or approver.get("id") or fallback
        if isinstance(approver, str) and approver:
            return approver[len("user:"):] if approver.startswith("user:") else approver
        return fallback

    async def _owner(self, conversation_id: str) -> str | None:
        """The conversation's owner, None when unknown; fails closed."""
        if self._owners is None:
            return None
        try:
            access = await self._owners.access(conversation_id)
        except Exception:
            logger.exception("owner lookup failed", extra={"conversation_id": conversation_id})
            return None
        return access.owner if access else None

    # --- approve / deny (approver) ----------------------------------------
    def _obligations(self, req: PermissionRequest) -> list[Obligation]:
        """Stored obligations; older requests need one account approval."""
        if req.approval_obligations is None:
            return [Obligation(id="0", rules=["account default"], objects=[aws_account_object(req.target_account)])]
        return [Obligation.from_json(o) for o in req.approval_obligations]

    def _open(self, req: PermissionRequest) -> list[Obligation]:
        """The obligations still waiting for an answer."""
        if req.approval_obligations is None and req.parts is None:
            return [] if req.approvals else self._obligations(req)
        ids = {o["id"] for o in waiting(req)}
        return [o for o in self._obligations(req) if o.id in ids]

    async def _eligible(
        self, approver: str, obligations: list[Obligation], conversation_id: str, approver_id: str | None = None,
    ) -> list[str]:
        """Obligation ids `approver` may satisfy; FGA errors propagate."""
        user = user_object(approver)
        allowed: dict[str, bool] = {}
        owner: str | None = None
        looked_up = False
        out: list[str] = []
        for o in obligations:
            if not o.objects or not o.self_approve:
                if not looked_up:
                    owner, looked_up = await self._owner(conversation_id), True
                is_owner = bool(approver_id) and approver_id == owner
                if is_owner and not o.self_approve:
                    continue
                if not o.objects:
                    if is_owner:
                        out.append(o.id)
                    continue
            for obj in o.objects:
                if obj not in allowed:
                    allowed[obj] = await self._authz.check(user=user, relation="approver", obj=obj)
                if allowed[obj]:
                    out.append(o.id)
                    break
        return out

    @staticmethod
    def _parts(req: PermissionRequest) -> list[GrantPart]:
        return [GrantPart.from_json(p) for p in req.parts or []]

    def _sts_duration(self, until: str | None) -> int:
        """An STS session no longer than the grant's remaining time."""
        if until is None:
            return _STS_MAX
        left = int((permissions._parse(until) - datetime.now(timezone.utc)).total_seconds())
        return max(_STS_MIN, min(_STS_MAX, left))

    @staticmethod
    def _approved_by(req: PermissionRequest, parts: list[GrantPart], approver: str) -> str:
        names = [AUTO_APPROVE_PRINCIPAL] if any(p.live_from and not p.obligations for p in parts) else []
        names += [a["approver"] for a in req.approvals] + [approver]
        return ", ".join(dict.fromkeys(n for n in names if n))

    async def _provision(self, req: PermissionRequest, parts: list[GrantPart], approver: str) -> PermissionRequest:
        """Create the policy, role and creds for the live `parts`."""
        now = datetime.now(timezone.utc)
        approved_at = now.isoformat()
        doc = permissions.live_policy(req.policy_document, parts, now)
        _, until = permissions.grant_expiry(parts, now)
        arns = [p.arn for p in parts if p.arn and p.live(now)]

        policy_arn = req.iam_policy_arn
        try:
            if policy_arn is None and doc is not None:
                policy_arn = self._iam.create_dynamic_policy(
                    target_account=req.target_account,
                    request_id=req.request_id,
                    policy_document=doc,
                )
                await self._store.update(req.request_id, iam_policy_arn=policy_arn)
            elif policy_arn is not None and doc is not None:
                self._iam.update_dynamic_policy(target_account=req.target_account, policy_arn=policy_arn, policy_document=doc)
            role_arn, creds = self._iam.create_dynamic_role(
                target_account=req.target_account,
                request_id=req.request_id,
                policy_arn=policy_arn,
                managed_policy_arns=arns,
                duration_seconds=self._sts_duration(until),
            )
        except Exception as exc:
            reasons = _aws_error_reasons(
                exc,
                context=(
                    f"AWS access could not be provisioned for account '{req.target_account}'. "
                    "This usually means the account's broker IAM isn't set up yet: create the "
                    "`agent-token-broker-base` role + the `agent-broker-permission-boundary` "
                    "policy in that account, and grant the broker IRSA `sts:AssumeRole` into "
                    "the base role with the matching ExternalId. See docs/AWS_PERMISSIONS_BROKER.md."
                ),
            )
            await self._store.update(
                req.request_id, status=RequestStatus.ERROR, approved_at=approved_at,
                approved_by=approver, deny_reason=" | ".join(reasons),
            )
            raise RequestError(reasons) from exc

        self._creds[req.request_id] = creds
        await self._store.update(
            req.request_id,
            status=RequestStatus.ACTIVE,
            approved_at=approved_at,
            approved_by=self._approved_by(req, parts, approver),
            iam_role_arn=role_arn,
            role_expires_at=until,
            credentials_issued_at=approved_at,
            expires_at=creds.expires_at,
            parts=[p.to_json() for p in parts],
        )
        # Only now that the new grant is live is the older active sibling torn down, so the agent never loses access in between.
        await self._supersede_active_siblings(req)
        return await self._store.get(req.request_id)  # type: ignore[return-value]

    async def _apply(self, req: PermissionRequest, parts: list[GrantPart], approver: str | None = None) -> PermissionRequest:
        """Rewrite an active grant's IAM to its live `parts`."""
        now = datetime.now(timezone.utc)
        doc = permissions.live_policy(req.policy_document, parts, now)
        _, until = permissions.grant_expiry(parts, now)
        role = req.iam_role_arn or ""
        try:
            if doc is not None and req.iam_policy_arn is not None:
                self._iam.update_dynamic_policy(
                    target_account=req.target_account, policy_arn=req.iam_policy_arn, policy_document=doc)
            elif doc is not None:
                arn = self._iam.create_dynamic_policy(
                    target_account=req.target_account, request_id=req.request_id, policy_document=doc)
                await self._store.update(req.request_id, iam_policy_arn=arn)
                self._iam.attach_managed_policy(target_account=req.target_account, role_arn=role, policy_arn=arn)
            for p in parts:
                if p.arn and p.live(now):
                    self._iam.attach_managed_policy(target_account=req.target_account, role_arn=role, policy_arn=p.arn)
        except Exception as exc:
            raise RequestError(_aws_error_reasons(
                exc, context=f"The grant on '{req.target_account}' could not be changed; it is as it was")) from exc
        fields: dict = {"parts": [p.to_json() for p in parts], "role_expires_at": until}
        if approver is not None:
            fields["approved_by"] = self._approved_by(req, parts, approver)
        await self._store.update(req.request_id, **fields)
        return await self._store.get(req.request_id)  # type: ignore[return-value]

    # --- supersede: keep one live grant per (conversation, account) --------
    async def _siblings(self, req: PermissionRequest) -> list[PermissionRequest]:
        """Other requests for the same conversation and account as `req`."""
        return [
            r
            for r in await self._store.list_for_conversation(req.conversation_id)
            if r.request_id != req.request_id and r.target_account == req.target_account
        ]

    async def _supersede_pending_siblings(self, req: PermissionRequest) -> None:
        """Supersede pending siblings, close active ones' asks, withdraw their cards."""
        for sib in await self._siblings(req):
            if sib.status in (RequestStatus.PENDING, RequestStatus.APPROVED):
                await self._store.update(sib.request_id, status=RequestStatus.SUPERSEDED)
            elif sib.status == RequestStatus.ACTIVE and self._open(sib):
                # The newer request asks again for whatever it still needs.
                parts = self._parts(sib)
                for p in parts:
                    if p.live_from is None:
                        p.denied = True
                await self._store.update(sib.request_id, parts=[p.to_json() for p in parts])
            else:
                continue
            logger.info(
                "superseded pending request",
                extra={
                    "conversation_id": sib.conversation_id,
                    "request_id": sib.request_id,
                    "superseded_by": req.request_id,
                    "target_account": sib.target_account,
                },
            )
            await self._withdraw(sib)

    async def _supersede_active_siblings(self, req: PermissionRequest) -> None:
        """Tear down and supersede older active siblings so one grant is live per (conversation, account); a teardown failure is logged, never fails the new grant."""
        for sib in await self._siblings(req):
            if sib.status != RequestStatus.ACTIVE:
                continue
            try:
                if sib.iam_role_arn:
                    self._iam.delete_dynamic_role(
                        target_account=sib.target_account,
                        role_arn=sib.iam_role_arn,
                        policy_arn=sib.iam_policy_arn,
                    )
                elif sib.iam_policy_arn:
                    self._iam.delete_dynamic_policy(
                        target_account=sib.target_account, policy_arn=sib.iam_policy_arn
                    )
            except Exception:
                logger.exception(
                    "IAM teardown failed while superseding sibling",
                    extra={
                        "conversation_id": sib.conversation_id,
                        "request_id": sib.request_id,
                        "target_account": sib.target_account,
                        "role_arn": sib.iam_role_arn,
                        "policy_arn": sib.iam_policy_arn,
                    },
                )
            self._creds.pop(sib.request_id, None)
            await self._store.update(sib.request_id, status=RequestStatus.SUPERSEDED)

    async def approve(self, *, request_id: str, approver: str, approver_id: str | None = None) -> PermissionRequest:
        """Record an approval; parts it completes go live now."""
        req = await self._store.get(request_id)
        if req is None:
            raise RequestError([f"Unknown request '{request_id}'"])
        if req.status == RequestStatus.PENDING and req.parts is None:
            raise RequestError([f"Request '{request_id}' was made before the broker's upgrade; ask the agent to request it again"])
        open_ = self._open(req)
        if req.status not in (RequestStatus.PENDING, RequestStatus.ACTIVE) or not open_:
            raise await self._not_pending(req)
        satisfied = await self._eligible(approver, open_, req.conversation_id, approver_id)
        if not satisfied:
            raise RequestError([f"'{approver}' is not authorized to approve what request '{request_id}' still needs"])
        if any(a["approver"] == approver for a in req.approvals):
            raise RequestError([f"'{approver}' has already approved request '{request_id}'"])

        # IAM first, so a failure leaves the ask open.
        met = {i for a in req.approvals for i in a.get("obligations", [])} | set(satisfied)
        now = datetime.now(timezone.utc)
        parts = self._parts(req)
        for p in parts:
            if p.live_from is None and not p.denied and set(p.obligations) <= met:
                p.start(now)
        if req.status == RequestStatus.ACTIVE:
            await self._apply(req, parts, approver)
        if not await self._store.add_approval(request_id, approver, _now(), satisfied):
            raise RequestError([f"'{approver}' has already approved request '{request_id}'"])
        req = await self._store.get(request_id)  # type: ignore[assignment]
        if req.status == RequestStatus.PENDING:
            if permissions.grant_expiry(parts, now)[0]:
                req = await self._provision(req, parts, approver)
            else:
                await self._store.update(request_id, parts=[p.to_json() for p in parts])
                req = await self._store.get(request_id)  # type: ignore[assignment]
        if self._open(req):
            # The answered interrupt is gone; re-raise for the rest.
            await self._notify(req)
        return req

    async def deny(
        self, *, request_id: str, approver: str, reason: str | None = None, approver_id: str | None = None,
    ) -> PermissionRequest:
        """Refuse what still waits; an active grant keeps live parts."""
        req = await self._store.get(request_id)
        if req is None:
            raise RequestError([f"Unknown request '{request_id}'"])
        open_ = self._open(req)
        # Denying an active grant would orphan its role; revoke tears it down instead.
        if not (req.status == RequestStatus.PENDING or (req.status == RequestStatus.ACTIVE and open_)):
            raise await self._not_pending(req)
        # Anyone eligible for any obligation may deny it all.
        asked = self._obligations(req) if req.status == RequestStatus.PENDING else open_
        if not await self._eligible(approver, asked, req.conversation_id, approver_id):
            raise RequestError([f"'{approver}' is not authorized to deny request '{request_id}'"])
        if req.status == RequestStatus.ACTIVE:
            parts = self._parts(req)
            for p in parts:
                if p.live_from is None:
                    p.denied = True
            await self._store.update(
                request_id, parts=[p.to_json() for p in parts], denied_at=_now(), denied_by=approver, deny_reason=reason,
            )
            return await self._store.get(request_id)  # type: ignore[return-value]
        # A provisioned policy must be torn down before the request goes terminal, or the DB claims it is gone while IAM still has it.
        if req.iam_policy_arn and not self._iam.delete_dynamic_policy(
            target_account=req.target_account, policy_arn=req.iam_policy_arn
        ):
            raise RequestError(
                [f"Failed to delete IAM policy for '{request_id}'; not marking denied (will retry)"]
            )
        await self._store.update(
            request_id, status=RequestStatus.DENIED, denied_at=_now(),
            denied_by=approver, deny_reason=reason,
        )
        return await self._store.get(request_id)  # type: ignore[return-value]

    async def can_approve(self, *, request_id: str, approver: str, approver_id: str | None = None) -> ApprovalCheck:
        """Would approve() accept `approver` now, and if not, why? Fails closed."""
        req = await self._store.get(request_id)
        if req is None:
            return ApprovalCheck(False, "not_pending")
        status = req.status.value
        open_ = self._open(req)
        if req.status not in (RequestStatus.PENDING, RequestStatus.ACTIVE) or not open_:
            return ApprovalCheck(False, "not_pending", status)
        if any(a["approver"] == approver for a in req.approvals):
            return ApprovalCheck(False, "already_approved", status, True)
        try:
            eligible = await self._eligible(approver, open_, req.conversation_id, approver_id)
        except Exception:
            logger.exception("can_approve check failed", extra={"request_id": request_id})
            return ApprovalCheck(False, "error", status, True)
        if not eligible:
            return ApprovalCheck(False, "not_eligible", status, True)
        return ApprovalCheck(True, None, status, True)

    async def inbox(self, *, approver: str, approver_id: str | None = None) -> list[InboxItem]:
        """Requests still waiting on a person that `approver` owns or may decide, oldest first."""
        reqs = [r for r in await self._store.list_open(_INBOX_LIMIT) if self._open(r)]
        cids = list({r.conversation_id for r in reqs})
        owners = dict(zip(cids, await asyncio.gather(*(self._owner(c) for c in cids))))

        async def item(req: PermissionRequest) -> InboxItem | None:
            owner = owners[req.conversation_id]
            mine = bool(approver_id) and approver_id == owner
            # Nobody approves the same request twice.
            can = not any(a["approver"] == approver for a in req.approvals)
            if can:
                try:
                    can = bool(await self._eligible(approver, self._open(req), req.conversation_id, approver_id))
                except Exception:
                    logger.exception("inbox eligibility check failed", extra={"request_id": req.request_id})
                    can = False
            return InboxItem(req, owner, mine, can) if can or mine else None

        return [i for i in await asyncio.gather(*map(item, reqs)) if i is not None]

    # --- standing grants (approver, from the Approvals tab) ----------------
    @property
    def role_ttl_hours(self) -> int:
        return self._config.role_ttl_hours

    async def get(self, request_id: str) -> PermissionRequest | None:
        return await self._store.get(request_id)

    async def may_manage(self, *, request_id: str, approver: str, approver_id: str | None = None) -> bool:
        """Could `approver` have approved this grant on their own? Fails closed."""
        req = await self._store.get(request_id)
        if req is None:
            return False
        # Auto-approved: the account's approvers, else the owner.
        acct = self._registry.get(req.target_account) or {}
        account = [aws_account_object(req.target_account)] if acct.get("approvers") else []
        obligations = self._obligations(req) or [Obligation(id="0", rules=["account default"], objects=account)]
        try:
            return bool(await self._eligible(approver, obligations, req.conversation_id, approver_id))
        except Exception:
            return False

    async def set_role_expiry(self, *, request_id: str, until: str | None) -> PermissionRequest:
        """Move every live part's end; None keeps it until revoked."""
        req = await self._store.get(request_id)
        if req is None or req.status != RequestStatus.ACTIVE:
            raise RequestError(["The grant is not active; revive it instead"])
        if req.role_expires_at and req.role_expires_at <= _now():
            raise RequestError(["The grant has expired; revive it instead"])
        if req.parts is None:
            await self._store.update(request_id, role_expires_at=until)
            return await self._store.get(request_id)  # type: ignore[return-value]
        now = datetime.now(timezone.utc)
        parts = self._parts(req)
        for p in parts:
            if p.live(now):
                p.expires_at = until
        return await self._apply(req, parts)

    async def revive(self, *, request_id: str, approver: str, minutes: int) -> PermissionRequest:
        """Grant an ended grant's policy again, all of it for `minutes`."""
        old = await self._store.get(request_id)
        if old is None or old.status not in (RequestStatus.EXPIRED, RequestStatus.REVOKED, RequestStatus.SUPERSEDED):
            raise RequestError(["Only an expired or revoked grant can be revived"])
        # Today's bounds and permissions must still allow the policy.
        risk, summary, parts, needed = self._vet(old.target_account, old.policy_document, old.managed_policy_arns)
        now = datetime.now(timezone.utc)
        until = (now + timedelta(minutes=minutes)).isoformat()
        for p in parts:
            p.live_from, p.expires_at = now.isoformat(), until
        new = PermissionRequest(
            request_id=uuid.uuid4().hex[:12], conversation_id=old.conversation_id,
            target_account=old.target_account, justification=old.justification, risk_level=risk,
            policy_document=old.policy_document, managed_policy_arns=old.managed_policy_arns,
            policy_summary=summary, conversation_url=old.conversation_url, parent_request_id=old.request_id,
            requested_at=_now(), summary=old.summary, approval_obligations=[o.to_json() for o in needed] or None,
            parts=[p.to_json() for p in parts],
        )
        await self._store.insert(new)
        return await self._provision(new, parts, approver)

    async def revoke_conversation(self, conversation_id: str) -> int:
        """Tear down every live grant of a deleted conversation; failures stay for the sweeper."""
        n = 0
        for req in await self._store.list_for_conversation(conversation_id):
            if req.status not in (RequestStatus.ACTIVE, RequestStatus.APPROVED):
                continue
            # Give a pinned role a TTL so the sweeper retries.
            if req.role_expires_at is None:
                await self._store.update(req.request_id, role_expires_at=_now())
            try:
                await self.revoke(request_id=req.request_id, conversation_id=conversation_id)
                n += 1
            except RequestError:
                logger.exception("revoking a deleted conversation's grant failed",
                                 extra={"conversation_id": conversation_id, "request_id": req.request_id})
        return n

    # --- retrieve / refresh / revoke (agent) -------------------------------
    async def status(
        self, *, request_id: str, conversation_id: str
    ) -> tuple[PermissionRequest | None, StsCredentials | None]:
        req = await self._store.get_for_conversation(request_id, conversation_id)
        if req is None:
            return None, None
        if req.status != RequestStatus.ACTIVE:
            return req, None
        creds = self._creds.get(request_id)
        # The STS token expires long before the role does and the cache is per pod, so a stale or missing token is re-minted from the DB while the role TTL holds.
        if creds is None or self._creds_stale(creds):
            if req.role_expires_at and req.role_expires_at <= _now():
                return req, None  # the role TTL has passed, so the agent must re-request
            try:
                _, creds = await self.refresh(request_id=request_id, conversation_id=conversation_id)
            except RequestError:
                return req, None
        return req, creds

    def _creds_stale(self, creds: StsCredentials) -> bool:
        """True if the STS token is expired or within the refresh skew window."""
        if not creds.expires_at:
            return False
        try:
            exp = datetime.fromisoformat(creds.expires_at)
        except ValueError:
            return True  # an unparseable expiry counts as stale
        if exp.tzinfo is None:
            exp = exp.replace(tzinfo=timezone.utc)
        return exp <= datetime.now(timezone.utc) + timedelta(seconds=_CREDS_REFRESH_SKEW)

    async def refresh(self, *, request_id: str, conversation_id: str) -> tuple[PermissionRequest, StsCredentials]:
        req = await self._store.get_for_conversation(request_id, conversation_id)
        if req is None:
            raise RequestError([f"Unknown request '{request_id}'"])
        if req.status != RequestStatus.ACTIVE or not req.iam_role_arn:
            raise RequestError(["Request is not active"])
        if req.role_expires_at and req.role_expires_at <= _now():
            raise RequestError(["Role TTL has passed — request again"])
        creds = self._iam.assume_dynamic_role(
            target_account=req.target_account, role_arn=req.iam_role_arn,
            request_id=req.request_id, duration_seconds=self._sts_duration(req.role_expires_at),
        )
        self._creds[request_id] = creds
        await self._store.update(request_id, credentials_issued_at=_now(), expires_at=creds.expires_at)
        return req, creds

    async def revoke(self, *, request_id: str, conversation_id: str) -> PermissionRequest:
        req = await self._store.get_for_conversation(request_id, conversation_id)
        if req is None:
            raise RequestError([f"Unknown request '{request_id}'"])
        # The teardown must succeed before the request goes terminal, because a terminal status is never swept again.
        if req.iam_role_arn:
            torn_down = self._iam.delete_dynamic_role(
                target_account=req.target_account, role_arn=req.iam_role_arn, policy_arn=req.iam_policy_arn,
            )
        elif req.iam_policy_arn:
            torn_down = self._iam.delete_dynamic_policy(
                target_account=req.target_account, policy_arn=req.iam_policy_arn
            )
        else:
            torn_down = True
        if not torn_down:
            raise RequestError(
                [f"Failed to delete IAM resources for '{request_id}'; not marking revoked (will retry)"]
            )
        self._creds.pop(request_id, None)
        await self._store.update(request_id, status=RequestStatus.REVOKED, revoked_at=_now())
        if req.status == RequestStatus.PENDING:
            # Nothing is left to approve, so its card goes too.
            await self._withdraw(req)
        return await self._store.get(request_id)  # type: ignore[return-value]

    # --- lifecycle sweep (background) -------------------------------------
    async def _detach_lapsed(self) -> None:
        """Detach lapsed managed policies; attachments can't carry expiry conditions."""
        now = datetime.now(timezone.utc)
        for req in await self._store.list_active():
            parts = self._parts(req)
            lapsed = [p for p in parts if p.arn and p.live_from and not p.ended and not p.denied and not p.live(now)]
            if not lapsed or not req.iam_role_arn:
                continue
            for p in lapsed:
                try:
                    self._iam.detach_managed_policy(
                        target_account=req.target_account, role_arn=req.iam_role_arn, policy_arn=p.arn)
                    p.ended = True
                except Exception:
                    logger.exception("detaching a lapsed managed policy failed; retrying next sweep",
                                     extra={"request_id": req.request_id, "policy_arn": p.arn})
            await self._store.update(req.request_id, parts=[p.to_json() for p in parts])

    async def sweep_expired(self) -> list[str]:
        await self._detach_lapsed()
        swept: list[str] = []
        for req in await self._store.list_expired_active(_now()):
            # Only a successful teardown marks the request EXPIRED; otherwise it stays non-terminal so the next sweep retries it.
            if req.iam_role_arn and not self._iam.delete_dynamic_role(
                target_account=req.target_account, role_arn=req.iam_role_arn, policy_arn=req.iam_policy_arn,
            ):
                # Past the grace window a permanently failing teardown is forced to EXPIRED so the request stops looking active.
                if self._creds_expired_beyond_grace(req):
                    logger.warning(
                        "force-expiring request; IAM teardown failing but creds lapsed past grace "
                        "(role may be orphaned until teardown permissions are restored)",
                        extra={
                            "conversation_id": req.conversation_id,
                            "request_id": req.request_id,
                            "target_account": req.target_account,
                            "role_arn": req.iam_role_arn,
                            "grace_hours": _FORCE_EXPIRE_GRACE_HOURS,
                        },
                    )
                    self._creds.pop(req.request_id, None)
                    await self._store.update(req.request_id, status=RequestStatus.EXPIRED)
                    swept.append(req.request_id)
                    continue
                logger.error(
                    "IAM teardown failed during sweep; leaving non-terminal for retry",
                    extra={
                        "conversation_id": req.conversation_id,
                        "request_id": req.request_id,
                        "target_account": req.target_account,
                        "role_arn": req.iam_role_arn,
                    },
                )
                continue
            self._creds.pop(req.request_id, None)
            await self._store.update(req.request_id, status=RequestStatus.EXPIRED)
            swept.append(req.request_id)
        return swept

    def _creds_expired_beyond_grace(self, req: PermissionRequest) -> bool:
        """True if this request's STS creds lapsed more than the force-expire grace window ago."""
        if not req.expires_at:
            return False
        try:
            exp = datetime.fromisoformat(req.expires_at)
        except ValueError:
            return False
        if exp.tzinfo is None:
            exp = exp.replace(tzinfo=timezone.utc)
        return exp + timedelta(hours=_FORCE_EXPIRE_GRACE_HOURS) < datetime.now(timezone.utc)

    async def list_for_conversation(self, conversation_id: str) -> list[PermissionRequest]:
        """The caller's own requests."""
        return await self._store.list_for_conversation(conversation_id)

    async def query_audit(self, **filters) -> list[PermissionRequest]:
        return await self._store.query_audit(**filters)
