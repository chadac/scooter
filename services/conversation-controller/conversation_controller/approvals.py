"""Needs attention: list approvals and answer one, from any replica."""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from typing import Any, Callable, Protocol
from urllib.parse import quote

logger = logging.getLogger(__name__)
_C = {"component": "approvals"}

# The topic the agent-host's settleAnsweredCards reads.
ANSWERED_TOPIC = "broker.approval.answered"


@dataclass(frozen=True)
class Approver:
    """The signed-in user; `assertion` is the router's proof of them."""

    id: str
    email: str | None = None
    assertion: str | None = None

    def body(self) -> dict[str, Any]:
        return {"id": self.id, **({"email": self.email} if self.email else {})}


@dataclass(frozen=True)
class Contrib:
    """One approval contrib's broker routes (APPROVAL_CONTRIBS_JSON)."""

    broker_prefix: str
    inbox_path: str | None = None


class Broker(Protocol):
    def post(self, path: str, approver: Approver, result: dict | None = None) -> tuple[int, str]: ...


class Store(Protocol):
    def conversation(self, key: str) -> dict | None: ...

    def person(self, user_id: str) -> dict | None: ...

    def publish(self, event: dict) -> None: ...


class ApiError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


def parse_contribs(raw: str | None) -> dict[str, Contrib]:
    """APPROVAL_CONTRIBS_JSON as {name: Contrib}; unparseable or empty is none."""
    try:
        data = json.loads(raw or "{}") or {}
    except json.JSONDecodeError:
        logger.error("APPROVAL_CONTRIBS_JSON is not JSON; no approvals inbox", extra=_C)
        return {}
    return {
        name: Contrib(broker_prefix=str(c.get("brokerPrefix") or ""), inbox_path=c.get("inboxPath") or None)
        for name, c in data.items()
        if isinstance(c, dict)
    }


@dataclass
class Approvals:
    contribs: dict[str, Contrib]
    broker: Broker
    store: Store
    now_ms: Callable[[], int]

    def inbox(self, approver: Approver, only: str | None = None) -> dict:
        """Every contrib's requests, oldest first; failed contribs go in `unavailable`."""
        unavailable: list[str] = []
        rows: list[tuple[str, dict]] = []
        for name, c in self.contribs.items():
            if not c.inbox_path or (only is not None and name != only):
                continue
            try:
                status, body = self.broker.post(c.inbox_path, approver)
                if status >= 300:
                    raise RuntimeError(f"HTTP {status}")
                listed = json.loads(body or "{}").get("requests")
                rows += [(name, r) for r in listed if isinstance(r, dict)] if isinstance(listed, list) else []
            except Exception as err:  # noqa: BLE001
                logger.warning("approval inbox fetch failed", extra={**_C, "contrib": name, "error": str(err)})
                unavailable.append(name)
        convs = {k: self.store.conversation(k) for k in {r.get("conversation_id") for _, r in rows} if k}
        people = {o: self.store.person(o) for o in {r.get("owner") for _, r in rows} if o}
        requests = [_entry(name, r, convs.get(r.get("conversation_id")), people.get(r.get("owner"))) for name, r in rows]
        requests.sort(key=lambda e: e["createdAt"])
        return {"requests": requests, "unavailable": unavailable}

    def decidable(self, approver: Approver, contrib: str, request_id: str) -> dict:
        """The request `approver` may decide, looked up afresh."""
        if not (c := self.contribs.get(contrib)) or not c.inbox_path:
            raise ApiError(404, f"no approvals inbox for '{contrib}'")
        listed = self.inbox(approver, only=contrib)
        if listed["unavailable"]:
            raise ApiError(404, f"the {contrib} broker could not be reached; try again")
        entry = next((r for r in listed["requests"] if r["requestId"] == request_id), None)
        if entry is None:
            raise ApiError(404, "this request is no longer pending")
        # Deny is gated too, or anyone could deny anything.
        if not entry["canDecide"]:
            raise ApiError(403, "you may not decide this request")
        if not entry.get("conversation"):
            raise ApiError(404, "the request's conversation no longer exists")
        return entry

    def answer(self, approver: Approver, contrib: str, request_id: str, option_id: str, result: dict | None) -> None:
        """Relay the verb to the broker, then publish it."""
        entry = self.decidable(approver, contrib, request_id)
        options = [o.get("optionId") for o in entry.get("options") or []] or ["approve", "deny"]
        if option_id not in options:
            raise ApiError(400, f"'{option_id}' is not an option of this request")
        prefix = self.contribs[contrib].broker_prefix.rstrip("/")
        status, body = self.broker.post(f"{prefix}/{_seg(request_id)}/{_seg(option_id)}", approver, result)
        # 409: already decided or replaced.
        if status == 409:
            logger.info("approval answered for a request no longer awaiting one", extra={**_C, "contrib": contrib, "request_id": request_id})
            raise ApiError(409, "this request is no longer pending")
        if status >= 300:
            logger.warning(
                "broker refused an approval answer",
                extra={**_C, "contrib": contrib, "request_id": request_id, "status": status, "body": body[:500]},
            )
            raise ApiError(502, f"the {contrib} broker did not record it ({_broker_error(body)}); please try again")
        conversation_id = entry["conversation"]["id"]
        message = _agent_message(body) or f'Your {contrib} request was answered "{option_id}".'
        title, _, rest = message.strip().partition("\n")
        self.store.publish({
            "topic": ANSWERED_TOPIC,
            "source": "broker",
            "resource": f"broker:{conversation_id}",
            "conversation_id": conversation_id,
            "linked": [conversation_id],
            "title": title,
            "body": rest.strip(),
            "data": {"contrib": contrib, "requestId": request_id, "optionId": option_id},
            "dedupe_key": f"approval-answered:{contrib}:{request_id}",
            "created_at": self.now_ms(),
        })


def _entry(contrib: str, r: dict, conv: dict | None, who: dict | None) -> dict:
    out: dict[str, Any] = {"contrib": contrib, "requestId": r.get("request_id"), "message": r.get("message", "")}
    if r.get("kind"):
        out |= {"kind": r["kind"], "data": r.get("data") or {}}
    if r.get("options"):
        out["options"] = r["options"]
    out["owner"] = r.get("owner")
    if who and who.get("name"):
        out["ownerName"] = who["name"]
    if who and who.get("email"):
        out["ownerEmail"] = who["email"]
    out |= {
        "createdAt": r.get("created_at") or 0,
        "expiresAt": r.get("expires_at"),
        "summary": r.get("summary"),
        "mine": r.get("mine") is True,
        "canDecide": r.get("can_decide") is True,
    }
    if conv:
        out["conversation"] = conv
    return out


def _seg(s: str) -> str:
    return quote(s, safe="")


def _agent_message(body: str) -> str | None:
    """The contrib-rendered `agent_message` in a verb's answer."""
    try:
        msg = (json.loads(body) or {}).get("agent_message")
    except (json.JSONDecodeError, AttributeError):
        return None
    return msg if isinstance(msg, str) and msg.strip() else None


def _broker_error(body: str) -> str:
    """`errors` under `detail` is how scooter_broker_lib raises RequestError."""
    try:
        j = json.loads(body)
        errs = (j.get("detail") or {}).get("errors") if isinstance(j.get("detail"), dict) else j.get("errors")
        if isinstance(errs, list) and errs:
            return "; ".join(map(str, errs))
    except (json.JSONDecodeError, AttributeError):
        pass
    return body[:300] or "no detail"
