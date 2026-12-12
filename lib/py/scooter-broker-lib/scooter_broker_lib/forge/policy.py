"""The forge policy hook: one check every path to a forge goes through before the broker injects a credential.

The paths are the git/`gh`/`glab` egress proxy, the `/{provider}/*` http-proxy and
the MCP tools' `ctx.upstream`. The default allows everything the credential allows;
a deployment narrows that by supplying its own `ForgePolicy` (`load_policy`).
"""

from __future__ import annotations

import importlib
import json
import logging
import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Literal, Protocol, runtime_checkable
from urllib.parse import parse_qs, parse_qsl

from ..types import Identity

logger = logging.getLogger(__name__)

# The channel a request arrived on.
Via = Literal["forge-proxy", "http-proxy", "mcp"]
# git smart-HTTP (and LFS), the forge API, or anything else on a forge host (sent without a credential).
Kind = Literal["git", "api", "web"]


@dataclass(frozen=True)
class RefUpdate:
    """One `old new ref` line of a git-receive-pack request."""

    old: str
    new: str
    ref: str

    @property
    def is_create(self) -> bool:
        return set(self.old) == {"0"}

    @property
    def is_delete(self) -> bool:
        return set(self.new) == {"0"}


@dataclass(frozen=True)
class GraphQLOperation:
    """One operation in a GraphQL document: its type, optional name and top-level field names."""

    type: Literal["query", "mutation", "subscription"]
    name: str | None
    fields: tuple[str, ...]


@dataclass(frozen=True)
class ForgeRequest:
    """What a policy sees about one request to a forge."""

    identity: Identity
    provider: str                 # "github" | "gitlab" | ...
    via: Via
    method: str
    host: str                     # the upstream host, e.g. "api.github.com"
    path: str                     # the URL path with a leading "/", query excluded, still percent-encoded
    kind: Kind
    # "owner/repo" (GitHub) or the full project path or numeric id (GitLab), when the path names one.
    repo: str | None = None
    # The API path below `repo`, still percent-encoded; "" at the repo itself.
    repo_path: str | None = None
    # "git-upload-pack" (fetch) or "git-receive-pack" (push) for kind == "git".
    git_service: str | None = None
    # A push's ref updates; None when not a push, or when the request could not be parsed.
    ref_updates: tuple[RefUpdate, ...] | None = None
    # The operations of a GraphQL request body; None when not GraphQL or unparseable.
    graphql: tuple[GraphQLOperation, ...] | None = None
    query: str = ""
    # The raw GraphQL body, for the provider to read; None when not GraphQL.
    graphql_body: bytes | None = None
    # The MCP tool making the request, when via == "mcp".
    tool: str | None = None
    # Form or JSON body fields; None when the body is unread or neither.
    body_params: Mapping[str, tuple[str, ...]] | None = field(default_factory=dict)
    # SHA-256 of the whole body; None when not read whole.
    body_sha256: str | None = None

    @property
    def is_push(self) -> bool:
        return self.git_service == "git-receive-pack"

    @property
    def is_mutation(self) -> bool:
        """A request that may change state: a non-GET/HEAD REST call, a push or a GraphQL mutation."""
        if self.graphql is not None:
            return any(op.type == "mutation" for op in self.graphql)
        if self.kind == "git":
            # info/refs?service=git-receive-pack is the push's read-only discovery step.
            return self.is_push and self.method.upper() == "POST"
        return self.method.upper() not in {"GET", "HEAD", "OPTIONS"}


@dataclass(frozen=True)
class Decision:
    allowed: bool
    reason: str = ""

    @classmethod
    def allow(cls, reason: str = "") -> "Decision":
        return cls(True, reason)

    @classmethod
    def deny(cls, reason: str) -> "Decision":
        return cls(False, reason)


@runtime_checkable
class ForgePolicy(Protocol):
    """Decide whether one forge request may go out with the provider's credential."""

    async def check(self, request: ForgeRequest) -> Decision:
        ...


@dataclass
class AllowAll:
    """The default: everything the credential allows."""

    name: str = field(default="allow-all")

    async def check(self, request: ForgeRequest) -> Decision:
        return Decision.allow()


ALLOW_ALL = AllowAll()


@dataclass(frozen=True)
class AllOf:
    """Every policy must allow; the first denial wins."""

    policies: tuple[ForgePolicy, ...]
    name: str = "all-of"

    async def check(self, request: ForgeRequest) -> Decision:
        reasons = []
        for policy in self.policies:
            decision = await policy.check(request)
            if not decision.allowed:
                return decision
            if decision.reason:
                reasons.append(decision.reason)
        return Decision.allow("; ".join(reasons))


def load_policy(spec: str) -> ForgePolicy:
    """Load a policy from a `module:attr` spec, calling `attr` when it is a factory; empty gives AllowAll."""
    spec = (spec or "").strip()
    if not spec:
        return ALLOW_ALL
    module_name, sep, attr = spec.partition(":")
    if not sep or not module_name or not attr:
        raise ValueError(f"forge policy {spec!r} must be 'module:attr'")
    obj = getattr(importlib.import_module(module_name), attr)
    # A class has a `check` attribute too, so the Protocol isinstance alone would accept an uninstantiated one.
    if isinstance(obj, type) or (callable(obj) and not hasattr(obj, "check")):
        obj = obj()
    if isinstance(obj, type) or not isinstance(obj, ForgePolicy):
        raise TypeError(f"forge policy {spec!r} has no async check(request)")
    logger.info("loaded forge policy", extra={"policy": spec})
    return obj


async def enforce(policy: ForgePolicy | None, request: ForgeRequest) -> Decision:
    """Run the policy, failing closed if it raises, and write the audit line every forge request gets."""
    policy = policy or ALLOW_ALL
    try:
        decision = await policy.check(request)
    except Exception as e:  # a buggy policy must not turn into an allow
        logger.exception("forge policy raised; denying", extra={"provider": request.provider})
        decision = Decision.deny(f"policy error: {type(e).__name__}")
    audit(request, decision)
    return decision


def audit(request: ForgeRequest, decision: Decision) -> None:
    extra: dict[str, object] = {
        "conversation_id": request.identity.conversation_id,
        "provider": request.provider,
        "via": request.via,
        "http_method": request.method,
        "host": request.host,
        "path": request.path,
        "kind": request.kind,
        "repo": request.repo,
        "allowed": decision.allowed,
        "reason": decision.reason,
    }
    if request.git_service:
        extra["git_service"] = request.git_service
    if request.ref_updates is not None:
        extra["ref_updates"] = [f"{u.old[:12]}..{u.new[:12]} {u.ref}" for u in request.ref_updates]
    if request.graphql is not None:
        extra["graphql"] = [f"{op.type} {op.name or ''} {','.join(op.fields)}".strip() for op in request.graphql]
    logger.info("forge request", extra=extra)


# The response header a denial carries, so an agent can tell policy from an auth failure.
DENY_HEADER = "X-Scooter-Policy"


def denial_message(decision: Decision) -> str:
    return f"denied by the Scooter forge policy: {decision.reason or 'not allowed'}"


def body_params(content_type: str, body: bytes | None) -> dict[str, tuple[str, ...]] | None:
    """A form or JSON-object body's fields as strings; None for any other or ambiguous body."""
    if not body:
        return {}
    ctype = content_type.split(";", 1)[0].strip().lower()
    try:
        if ctype == "application/x-www-form-urlencoded":
            text = body.decode()
            # Some upstreams split forms on `;` as well as `&`.
            if ";" in text:
                return None
            form = parse_qs(text, keep_blank_values=True, strict_parsing=True)
            return {k: tuple(v) for k, v in form.items()}
        if ctype == "application/json":
            doc = json.loads(body, object_pairs_hook=_unique_keys)
            if isinstance(doc, dict):
                return {k: _strings(v) for k, v in doc.items()}
    except ValueError:  # bad UTF-8, form or JSON
        pass
    return None


def _unique_keys(pairs: list[tuple[str, object]]) -> dict[str, object]:
    # Upstreams disagree on which duplicate wins.
    if len({k for k, _ in pairs}) != len(pairs):
        raise ValueError("duplicate JSON key")
    return dict(pairs)


def _strings(value: object) -> tuple[str, ...]:
    values = value if isinstance(value, list) else [value]
    return tuple(v if isinstance(v, str) else json.dumps(v) for v in values)


# Headers making upstreams run a method other than the checked one.
METHOD_OVERRIDE_HEADERS = frozenset({"x-http-method-override", "x-http-method", "x-method-override"})
# Some upstreams route on these instead of the path.
REWRITE_HEADERS = frozenset({
    "x-original-url", "x-rewrite-url", "x-forwarded-prefix", "x-forwarded-path", "x-forwarded-uri",
    "x-forwarded-host",
})
FORM_TYPES = frozenset({"application/x-www-form-urlencoded", "multipart/form-data"})
_OVERRIDE_PARAM = "_method"
# A part header naming `_method`, plainly or percent-encoded.
_MULTIPART_OVERRIDE = re.compile(
    rb"content-disposition\s*:[^\r\n]*;\s*name\*?\s*=\s*[\"']?(?:utf-8'[^']*')?(?:_|%5f)method\b", re.IGNORECASE,
)


def header_key(name: str) -> str:
    """A header name as upstreams read it: case-folded, `_` read as `-`."""
    return name.lower().replace("_", "-")


def content_kind(content_type: str) -> str:
    """The media type alone, lower-cased."""
    return content_type.split(";", 1)[0].strip().lower()


class OverrideScanner:
    """Finds a `_method` part in a multipart body fed in chunks."""

    _TAIL = 4096

    def __init__(self) -> None:
        self._tail = b""
        self.found = False

    def feed(self, chunk: bytes) -> bool:
        window = self._tail + chunk
        self.found = self.found or _MULTIPART_OVERRIDE.search(window) is not None
        self._tail = window[-self._TAIL:]
        return self.found


def method_override(headers: Iterable[str], query: str, content_type: str, body: bytes | None) -> Decision | None:
    """A denial when the request asks the upstream to run another method; body None skips it."""
    decision = _override(headers, query, content_type, body)
    if decision is not None:
        logger.warning("method override refused", extra={"reason": decision.reason})
    return decision


def _override(headers: Iterable[str], query: str, content_type: str, body: bytes | None) -> Decision | None:
    named = sorted({header_key(h) for h in headers} & METHOD_OVERRIDE_HEADERS)
    if named:
        return Decision.deny(f"method override header {named[0]} is not allowed; send the real method")
    if _override_param(query):
        return Decision.deny(f"a {_OVERRIDE_PARAM} query parameter is not allowed; send the real method")
    kind = content_kind(content_type)
    if body is None or kind not in FORM_TYPES:
        return None
    found = OverrideScanner().feed(body) if kind == "multipart/form-data" else _override_param(body.decode("latin-1"))
    if found:
        return Decision.deny(f"a {_OVERRIDE_PARAM} form field is not allowed; send the real method")
    return None


def _override_param(query: str) -> bool:
    # `;` splits too: some upstreams read it as `&`.
    pairs = parse_qsl(query.replace(";", "&"), keep_blank_values=True)
    return any(k.strip().lower() == _OVERRIDE_PARAM for k, _ in pairs)
