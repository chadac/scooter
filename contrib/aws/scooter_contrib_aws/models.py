"""AWS permissions broker: data model and lifecycle states (see docs/AWS_PERMISSIONS_BROKER.md)."""

from __future__ import annotations

import enum
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any


class RequestStatus(str, enum.Enum):
    """Permission-request lifecycle: pending, approved, active, expired, with branches to denied, revoked, superseded and error."""

    PENDING = "pending"
    APPROVED = "approved"   # dynamic IAM role being created
    ACTIVE = "active"       # role ready, STS credentials available
    EXPIRED = "expired"     # role TTL elapsed, role deleted
    DENIED = "denied"
    REVOKED = "revoked"
    SUPERSEDED = "superseded"  # replaced by a newer request for the same (conversation, account)
    ERROR = "error"         # IAM provisioning failed


class RiskLevel(str, enum.Enum):
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"


@dataclass
class PermissionRequest:
    """One agent permission request, the durable record; `conversation_id` is the validated caller identity, not a body field."""

    request_id: str                       # 12-char id
    conversation_id: str
    target_account: str                   # account alias (registry key)
    justification: str
    status: RequestStatus = RequestStatus.PENDING
    risk_level: RiskLevel = RiskLevel.LOW

    policy_document: dict[str, Any] | None = None
    managed_policy_arns: list[str] = field(default_factory=list)
    policy_summary: str = ""

    conversation_url: str | None = None
    parent_request_id: str | None = None  # set for escalations

    requested_at: str = ""
    approved_at: str | None = None
    approved_by: str | None = None        # approver identity
    denied_at: str | None = None
    denied_by: str | None = None
    deny_reason: str | None = None
    revoked_at: str | None = None

    iam_role_arn: str | None = None
    iam_policy_arn: str | None = None
    role_expires_at: str | None = None    # role TTL, the refresh window

    # The STS credential itself is never persisted.
    credentials_issued_at: str | None = None
    expires_at: str | None = None

    # permissions.Obligation JSON, fixed at request time; None on older requests.
    approval_obligations: list[dict[str, Any]] | None = None
    # permissions.GrantPart JSON; None on older requests.
    parts: list[dict[str, Any]] | None = None
    # {approver, approved_at, obligations} rows from aws_request_approvals.
    approvals: list[dict[str, Any]] = field(default_factory=list)
    # The agent's task description, for approvers outside the conversation.
    summary: str | None = None


def obligation_status(req: PermissionRequest) -> list[dict[str, Any]]:
    """Each obligation with its approver, and whether denied or waiting."""
    approvals = getattr(req, "approvals", None) or []
    parts = getattr(req, "parts", None)
    out = []
    for o in getattr(req, "approval_obligations", None) or []:
        by = next((a["approver"] for a in approvals if o["id"] in a.get("obligations", [])), None)
        needing = [p for p in parts or [] if o["id"] in p.get("obligations", [])]
        denied = by is None and bool(needing) and all(p.get("denied") for p in needing)
        # Older requests have no parts.
        open_ = by is None and (parts is None or any(p.get("live_from") is None and not p.get("denied") for p in needing))
        out.append({
            "id": o["id"], "rules": o["rules"], "parts": o.get("parts", []), "approved_by": by,
            "description": o.get("description", ""), "ttl": o.get("ttl"), "denied": denied, "waiting": open_,
        })
    return out


def waiting(req: PermissionRequest) -> list[dict[str, Any]]:
    """The obligations nobody has approved or denied yet."""
    return [o for o in obligation_status(req) if o["waiting"]]


def live_parts(req: PermissionRequest) -> list[dict[str, Any]]:
    """The live parts, each with when it ends."""
    from .permissions import GrantPart

    now = datetime.now(timezone.utc)
    parts = [GrantPart.from_json(p) for p in getattr(req, "parts", None) or []]
    return [{"part": p.label(), "capabilities": p.capabilities, "expires_at": p.expires_at} for p in parts if p.live(now)]


def duration(seconds: int | None) -> str:
    if not seconds:
        return ""
    for unit, size in (("d", 86400), ("h", 3600), ("m", 60)):
        if seconds >= size and seconds % size == 0:
            return f"{seconds // size}{unit}"
    return f"{seconds}s"


@dataclass
class StsCredentials:
    """Ephemeral STS credentials vended to the agent, held in memory only."""

    access_key_id: str
    secret_access_key: str
    session_token: str
    region: str
    expires_at: str


def approval_message(req: PermissionRequest) -> str:
    """The prose a human reads when asked to approve this request, shared by the notify and the pending-list view so a rebuilt window is worded the same."""
    lines = [
        f"Scooter is requesting AWS access to {req.target_account} "
        f"(risk: {req.risk_level.value}).",
    ]
    if req.policy_summary:
        lines.append(req.policy_summary)
    lines.append(f"Reason: {req.justification or '(none)'}")
    asks = [f"{', '.join(o['rules'])} for {duration(o['ttl'])}" for o in waiting(req)]
    if asks:
        lines.append(f"Needs approval for: {'; '.join(asks)}")
    if live_parts(req):
        lines.append("Already granted: " + "; ".join(p["part"] for p in live_parts(req)))
    return "\n".join(lines)


def decision_message(req: PermissionRequest) -> str | None:
    """What the agent is told once a human decides, or None while still pending."""
    if req.status == RequestStatus.ACTIVE:
        live = "; ".join(f"{p['part']} until {p['expires_at'] or 'revoked'}" for p in live_parts(req))
        out = (
            f"Your AWS request {req.request_id} for {req.target_account} is live, approved by "
            f"{req.approved_by or 'a human'}: {live or 'nothing yet'}. Run `aws --profile {req.target_account} ...`."
        )
        if req.denied_by:
            reason = f" ({req.deny_reason})" if req.deny_reason else ""
            out += f" {req.denied_by} denied the rest{reason}; don't re-request it without asking the user."
        if rest := waiting(req):
            out += f" Still waiting for approval of {', '.join(o['id'] for o in rest)}."
        return out
    if req.status == RequestStatus.DENIED:
        reason = f" Reason: {req.deny_reason}" if req.deny_reason else ""
        return (
            f"Your AWS request {req.request_id} for {req.target_account} was denied by "
            f"{req.denied_by or 'a human'}.{reason} Don't re-request the same scope; "
            "ask the user how to proceed."
        )
    return None


APPROVAL_KIND = "aws.permissions"


def approval_data(req: PermissionRequest) -> dict[str, Any]:
    """The full request for the approval UI's `aws.permissions` card, beside the prose."""
    # Deferred: policy imports this module for RiskLevel.
    from .policy import write_actions

    policy = getattr(req, "policy_document", None)
    return {
        "account": req.target_account,
        "risk": req.risk_level.value,
        "justification": req.justification,
        "summary": req.policy_summary,
        "policy_document": policy,
        "managed_policy_arns": list(getattr(req, "managed_policy_arns", None) or []),
        # The broker's own read/write rule, so the UI never re-derives it.
        "write_actions": write_actions(policy) if policy else [],
        "requested_at": getattr(req, "requested_at", "") or None,
        "parent_request_id": getattr(req, "parent_request_id", None),
        "obligations": obligation_status(req),
        "granted": live_parts(req),
    }
