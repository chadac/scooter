"""Provider permissions: a catalog of capabilities, an allow/ask/deny rule per capability, and the check every request gets.

Nix folds `contribs.<name>.permissions` into one JSON document per contrib
(`Permissions.from_json`). A request is classified into every capability it
matches, and the strictest effect among them wins.
"""

from __future__ import annotations

import json
import logging
import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field, replace
from functools import lru_cache
from pathlib import Path
from typing import Literal, Protocol
from urllib.parse import parse_qs

from .forge.methods import decoded_path
from .forge.policy import AllOf, Decision, ForgeRequest, Via
from .types import Identity, Provider

logger = logging.getLogger(__name__)

Effect = Literal["allow", "ask", "deny"]
EFFECTS: tuple[Effect, ...] = ("allow", "ask", "deny")
_RANK = {"allow": 0, "ask": 1, "deny": 2}
# How long an approved `ask` lasts unless its rule says otherwise.
DEFAULT_TTL = 3600
VIAS: tuple[Via, ...] = ("forge-proxy", "http-proxy", "mcp")


@dataclass(frozen=True)
class Outcome:
    """What the rules say about one request or tool, before anything acts on it."""

    effect: Effect
    # The capabilities that decided it: those denied, those needing approval, or all matched.
    capabilities: tuple[str, ...]
    reason: str


class Asker(Protocol):
    """Raises or finds the approval an `ask` needs (permission_asks.PermissionAsks)."""

    async def ask(self, perms: "Permissions", capabilities: tuple[str, ...], identity: Identity, what: str) -> Decision: ...


@dataclass(frozen=True)
class Permissions:
    """A ForgePolicy: a contrib's capabilities, their rules, and the effect for requests matching none."""

    provider: str
    capabilities: tuple[Capability, ...]
    rules: Mapping[str, Rule]
    unclassified: Literal["allow", "deny"] = "allow"
    name: str = "permissions"
    # Where `ask` goes; without one, `ask` is denied.
    asker: Asker | None = field(default=None, compare=False)

    @classmethod
    def from_json(cls, provider: str, doc: str | bytes | Mapping[str, object]) -> "Permissions":
        raw = json.loads(doc) if isinstance(doc, (str, bytes)) else doc
        try:
            caps = tuple(
                Capability(
                    id=cid,
                    match=tuple(Match.from_json(m) for m in c.get("match") or ()),
                    tools=frozenset(_strings(c.get("tools") or [], f"{cid}.tools")),
                    description=str(c.get("description") or ""),
                )
                for cid, c in (raw.get("capabilities") or {}).items()
            )
            unknown = set(raw.get("rules") or {}) - {c.id for c in caps}
            if unknown:
                raise ValueError(f"rules for unknown capabilities {sorted(unknown)}")
            unclassified = raw.get("unclassified", "allow")
            if unclassified not in ("allow", "deny"):
                raise ValueError(f"unclassified must be allow or deny, not {unclassified!r}")
            rules = {cid: Rule.from_json(r) for cid, r in (raw.get("rules") or {}).items()}
        except ValueError as e:
            raise ValueError(f"contribs.{provider}.permissions: {e}") from None
        return cls(provider=provider, capabilities=caps, rules=rules, unclassified=unclassified)

    def classify(self, req: ForgeRequest) -> list[str] | None:
        """The ids of every capability the request matches; None when it is ambiguous."""
        below = None if req.repo_path is None else decoded_path(req.repo_path)
        if below is None and req.repo_path is not None:
            return None
        path = decoded_path(req.path)
        if path is None:
            if below is None:
                return None
            path = _with_encoded_repo(req.path, req.repo_path or "", below)
        params = _params(req)
        try:
            return [
                c.id for c in self.capabilities
                if req.tool in c.tools or any(m.matches(req, path, below, params) for m in c.match)
            ]
        except _Ambiguous:
            return None

    def effect(self, req: ForgeRequest) -> Outcome:
        caps = self.classify(req)
        if caps is None:
            return Outcome("deny", (), (
                f"{self.provider}: {req.method} {req.path} is ambiguous: an encoded path, "
                f"or parameters repeated or in a body that is not form or JSON ({self._where})"
            ))
        if not caps:
            if self.unclassified == "allow":
                return Outcome("allow", (), "")
            return Outcome("deny", (), (
                f"{self.provider}: {req.method} {req.path} matches no capability, "
                f"and unclassified requests are denied ({self._where})"
            ))
        return self._decide(caps, req.via)

    def tool_effect(self, tool: str) -> Outcome:
        """A tool bound to no capability runs, and its requests are checked as it makes them."""
        caps = [c.id for c in self.capabilities if tool in c.tools]
        return self._decide(caps, "mcp") if caps else Outcome("allow", (), "")

    async def check(self, req: ForgeRequest) -> Decision:
        return await self._act(self.effect(req), req.identity, f"{req.method} {req.path}")

    async def check_tool(self, tool: str, identity: Identity) -> Decision:
        return await self._act(self.tool_effect(tool), identity, f"the {tool} tool")

    def capability(self, cid: str) -> Capability | None:
        return next((c for c in self.capabilities if c.id == cid), None)

    def rule(self, cid: str) -> Rule:
        # A capability with no rule of its own counts as unclassified.
        return self.rules.get(cid, Rule(self.unclassified))

    @property
    def _where(self) -> str:
        return f"contribs.{self.provider}.permissions"

    def _decide(self, caps: list[str], via: Via) -> Outcome:
        effects = {c: self.rule(c).on(via) for c in caps}
        worst = max(effects.values(), key=_RANK.__getitem__)
        if worst == "allow":
            return Outcome("allow", tuple(caps), f"{self.provider}:{','.join(caps)}")
        if worst == "ask":
            asked = tuple(c for c in caps if effects[c] == "ask")
            return Outcome("ask", asked, f"{self.provider}:{','.join(asked)} needs approval ({self._where})")
        denied = next(c for c in caps if effects[c] == "deny")
        rule = self.rule(denied)
        if rule.effect != "deny":
            only = ", ".join(sorted(rule.via or ()))
            return Outcome("deny", (denied,), f"{self.provider}:{denied} is allowed only via {only}, not {via} ({self._where})")
        return Outcome("deny", (denied,), f"{self.provider}:{denied} is denied ({self._where})")

    async def _act(self, outcome: Outcome, identity: Identity, what: str) -> Decision:
        if outcome.effect == "allow":
            return Decision.allow(outcome.reason)
        if outcome.effect == "deny":
            return Decision.deny(outcome.reason)
        if self.asker is None:
            return Decision.deny(f"{outcome.reason}, but approvals are not configured")
        return await self.asker.ask(self, outcome.capabilities, identity, what)


@dataclass(frozen=True)
class Rule:
    effect: Effect
    # The channels the effect holds on; on any other the capability is denied.
    via: frozenset[str] | None = None
    # For `ask`: how long an approval lasts, who may give it, and whether the owner may.
    ttl: int = DEFAULT_TTL
    approvers: tuple[str, ...] = ()
    self_approve: bool = True

    @classmethod
    def from_json(cls, raw: object) -> "Rule":
        if isinstance(raw, str):
            raw = {"effect": raw}
        if not isinstance(raw, dict):
            raise ValueError(f"a rule must be an effect or {{effect, via, ...}}, not {raw!r}")
        effect = raw.get("effect")
        if effect not in EFFECTS:
            raise ValueError(f"effect must be one of {EFFECTS}, not {effect!r}")
        via = raw.get("via")
        if via is not None:
            via = frozenset(_strings(via, "via"))
            if not via <= set(VIAS):
                raise ValueError(f"via must be among {VIAS}, not {sorted(via)}")
        approvers = _strings(raw.get("approvers") or [], "approvers")
        ttl = raw.get("ttl", DEFAULT_TTL)
        if effect != "ask" and (approvers or "ttl" in raw or "selfApprove" in raw):
            raise ValueError(f"ttl, approvers and selfApprove are for ask, not {effect}")
        if not isinstance(ttl, int) or ttl <= 0:
            raise ValueError(f"ttl must be a positive number of seconds, not {ttl!r}")
        return cls(effect=effect, via=via, ttl=ttl, approvers=approvers,
                   self_approve=bool(raw.get("selfApprove", True)))

    def on(self, via: str) -> Effect:
        return self.effect if self.via is None or via in self.via else "deny"


@dataclass(frozen=True)
class Capability:
    id: str
    match: tuple[Match, ...] = ()
    # MCP tools whose calls and requests exercise it.
    tools: frozenset[str] = frozenset()
    # Shown on the approval card when it needs one.
    description: str = ""


_MATCH_FIELDS = frozenset({"method", "host", "path", "repoPath", "params", "kind", "repo", "git", "graphql"})


@dataclass(frozen=True)
class Match:
    """One request shape; a field left as None matches anything."""

    methods: frozenset[str] | None = None
    host: str | None = None
    path: str | None = None
    repo_path: str | None = None
    params: tuple[tuple[str, tuple[str, ...]], ...] = ()
    kind: str | None = None
    repo: str | None = None
    git_service: str | None = None
    git_ref: str | None = None
    graphql_types: frozenset[str] | None = None
    graphql_field: str | None = None

    @classmethod
    def from_json(cls, raw: Mapping[str, object]) -> "Match":
        unknown = set(raw) - _MATCH_FIELDS
        if unknown:
            raise ValueError(f"unknown match field(s) {sorted(unknown)}")
        method = _opt_str(raw, "method")
        git = raw.get("git") or {}
        graphql = raw.get("graphql") or {}
        params = raw.get("params") or {}
        if not isinstance(git, dict) or not isinstance(graphql, dict) or not isinstance(params, dict):
            raise ValueError("git, graphql and params must be objects")
        service = _opt_str(git, "service")
        if service not in (None, "upload-pack", "receive-pack"):
            raise ValueError(f"git.service must be upload-pack or receive-pack, not {service!r}")
        gtype = _opt_str(graphql, "type")
        for pattern in (_opt_str(raw, "path"), _opt_str(raw, "repoPath"), _opt_str(raw, "repo"), _opt_str(git, "ref")):
            if pattern is not None:
                _glob(pattern, "/")
        return cls(
            methods=None if method in (None, "*") else frozenset(m.strip().upper() for m in method.split("|")),
            host=_opt_str(raw, "host"),
            path=_opt_str(raw, "path"),
            repo_path=_opt_str(raw, "repoPath"),
            params=tuple(sorted((k, _strings(v, f"params.{k}")) for k, v in params.items())),
            kind=_opt_str(raw, "kind"),
            repo=_opt_str(raw, "repo"),
            git_service=service,
            git_ref=_opt_str(git, "ref"),
            graphql_types=None if gtype is None else frozenset(gtype.split("|")),
            graphql_field=_opt_str(graphql, "field"),
        )

    def matches(
        self, req: ForgeRequest, path: str | None, below: str | None, params: Mapping[str, set[str]] | None,
    ) -> bool:
        if self.methods is not None and req.method.upper() not in self.methods:
            return False
        if self.host is not None and not glob_match(self.host.lower(), req.host.lower(), sep="."):
            return False
        if self.repo_path is not None and (below is None or not glob_match(self.repo_path, below)):
            return False
        if self.kind is not None and req.kind != self.kind:
            return False
        if self.repo is not None and (req.repo is None or not glob_match(self.repo, req.repo)):
            return False
        if self.git_service is not None and req.git_service != f"git-{self.git_service}":
            return False
        if self.git_ref is not None and not any(glob_match(self.git_ref, u.ref) for u in req.ref_updates or ()):
            return False
        if self.graphql_types is not None or self.graphql_field is not None:
            if not any(self._op_matches(op.type, op.fields) for op in req.graphql or ()):
                return False
        # Last, so only a request that otherwise matches can be ambiguous.
        if self.path is not None:
            if path is None:
                raise _Ambiguous
            if not glob_match(self.path, path):
                return False
        for name, globs in self.params:
            values = params.get(name, set()) if params is not None else None
            if values is None or len(values) > 1:
                raise _Ambiguous
            if not any(glob_match(g, v, sep=None) for v in values for g in globs):
                return False
        return True

    def _op_matches(self, op_type: str, fields: tuple[str, ...]) -> bool:
        if self.graphql_types is not None and op_type not in self.graphql_types:
            return False
        return self.graphql_field is None or any(glob_match(self.graphql_field, f, sep=None) for f in fields)


def glob_match(pattern: str, value: str, *, sep: str | None = "/") -> bool:
    return _glob(pattern, sep).fullmatch(value) is not None


@lru_cache(maxsize=1024)
def _glob(pattern: str, sep: str | None) -> re.Pattern[str]:
    """`*` stays within a `sep` segment, `**` crosses them, `?` is one character, `{a,b}` alternates."""
    one = "." if sep is None else f"[^{re.escape(sep)}]"
    out, i, depth = [], 0, 0
    while i < len(pattern):
        c = pattern[i]
        if pattern.startswith("**", i):
            out.append(".*")
            i += 2
            continue
        if c == "*":
            out.append(f"{one}*")
        elif c == "?":
            out.append(one)
        elif c == "{":
            out.append("(?:")
            depth += 1
        elif c == "}" and depth:
            out.append(")")
            depth -= 1
        elif c == "," and depth:
            out.append("|")
        else:
            out.append(re.escape(c))
        i += 1
    if depth:
        raise ValueError(f"unbalanced '{{' in glob {pattern!r}")
    return re.compile("".join(out), re.DOTALL)


def _strings(raw: object, what: str) -> tuple[str, ...]:
    items = raw if isinstance(raw, list) else [raw]
    if not all(isinstance(s, str) for s in items):
        raise ValueError(f"{what} must be a string or a list of strings")
    return tuple(items)


def _opt_str(raw: Mapping[str, object], key: str) -> str | None:
    v = raw.get(key)
    if v is not None and not isinstance(v, str):
        raise ValueError(f"{key} must be a string")
    return v


def attach_permissions(
    providers: Iterable[Provider], directory: str, names: Iterable[str], asker: Asker | None = None,
) -> list[Provider]:
    """Each provider named in `names` with <directory>/<name>.json checked alongside its own policy, `ask` going to `asker`.

    One whose file fails to load is dropped, so it is absent rather than unrestricted.
    """
    names = set(names)
    out: list[Provider] = []
    for p in providers:
        if p.name not in names:
            out.append(p)
            continue
        try:
            perms = replace(Permissions.from_json(p.name, (Path(directory) / f"{p.name}.json").read_text()), asker=asker)
        except Exception:
            logger.exception("provider permissions FAILED to load; the provider is now ABSENT", extra={"provider": p.name})
            continue
        policy = perms if p.forge_policy is None else AllOf((p.forge_policy, perms))
        out.append(replace(p, permissions=perms, forge_policy=policy))
    if missing := names - {p.name for p in out}:
        logger.warning("permissions for providers that are not running", extra={"providers": sorted(missing)})
    return out


class _Ambiguous(Exception):
    """A params matcher cannot tell which value the upstream will read."""


def _params(req: ForgeRequest) -> dict[str, set[str]] | None:
    """Query and body parameters together; None when the body's are unknown."""
    if req.body_params is None:
        return None
    params: dict[str, set[str]] = {}
    for name, values in (*parse_qs(req.query, keep_blank_values=True).items(), *req.body_params.items()):
        params.setdefault(name, set()).update(values)
    return params


def _with_encoded_repo(path: str, repo_path: str, below: str) -> str | None:
    """`path` decoded but for its last segment above `repo_path`, an id the dialect read as one segment (GitLab's `g%2Fp`)."""
    head = path[: len(path) - len(repo_path)] if repo_path else path
    parent, _, segment = head.rpartition("/")
    decoded = decoded_path(parent or "/")
    if decoded is None:
        return None
    return f"{decoded.rstrip('/')}/{segment}{below}"
