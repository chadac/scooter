"""Provider permissions: a catalog of capabilities, an allow/ask/deny rule per capability, and the check every request gets.

Nix folds `contribs.<name>.permissions` into one JSON document per contrib
(`Permissions.from_json`). A request is classified into every capability it
matches; one a `match` entry matched drops those of lower `priority`, and the
strictest effect among the rest wins.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import time
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from functools import lru_cache
from pathlib import Path
from typing import Literal, Protocol
from urllib.parse import parse_qs

from .forge.methods import decoded_path
from .forge.policy import AllOf, Decision, ForgeRequest, Via
from .owner import ConversationAccess, OwnerResolver
from .types import Identity, Provider

logger = logging.getLogger(__name__)

Effect = Literal["allow", "ask", "deny"]
EFFECTS: tuple[Effect, ...] = ("allow", "ask", "deny")
_RANK = {"allow": 0, "ask": 1, "deny": 2}
# How long an approved `ask` lasts unless its rule says otherwise.
DEFAULT_TTL = 3600
VIAS: tuple[Via, ...] = ("forge-proxy", "http-proxy", "mcp")


@dataclass(frozen=True)
class Condition:
    """Something the asking conversation must be before a rule takes effect."""

    # Weaker conditions this one includes.
    implies: tuple[str, ...]
    holds: "Callable[[ConversationAccess], bool]"
    # What the deny reason tells the agent to do.
    need: str
    remedy: str
    # Conditions the remedy also brings about, so their own remedies go unsaid.
    covers: tuple[str, ...] = ()


CONDITIONS: Mapping[str, Condition] = {
    "private": Condition((), lambda a: a.visibility == "private" and bool(a.owner),
                         "a private conversation", "call make_conversation_private"),
    "untainted": Condition(("private",), lambda a: not a.tainted,
                           "a conversation only its owner wrote in", "call request_untaint"),
    "sealed": Condition(("untainted",), lambda a: a.sealed is True,
                        "a sealed conversation", "call seal_conversation", covers=("private",)),
}


def _closure(names: Iterable[str]) -> frozenset[str]:
    """`names` with every condition they imply."""
    out: set[str] = set()
    todo = list(names)
    while todo:
        n = todo.pop()
        if n not in out:
            out.add(n)
            todo.extend(CONDITIONS[n].implies)
    return frozenset(out)


def closure(names: Iterable[str]) -> frozenset[str]:
    """`names` with every condition they imply; ValueError on an unknown one."""
    if unknown := set(names) - set(CONDITIONS):
        raise ValueError(f"unknown conditions {sorted(unknown)}; known are {sorted(CONDITIONS)}")
    return _closure(names)


def unmet_conditions(needed: frozenset[str], access: ConversationAccess | None) -> str | None:
    """What the conversation lacks of `needed` and how to get it, None when it lacks nothing."""
    # An unknown or unreadable conversation meets no condition.
    failing = [n for n in sorted(needed) if access is None or not CONDITIONS[n].holds(access)]
    if not failing:
        return None
    covered = {c for n in failing for c in CONDITIONS[n].covers}
    failing = [n for n in failing if n not in covered]
    return " and ".join(f"{CONDITIONS[n].need} ({CONDITIONS[n].remedy})" for n in failing)


# Scope keys and values; hooks may add lists.
Scope = Mapping[str, "str | list[str]"]


@dataclass(frozen=True)
class Outcome:
    """What the rules say about one request or tool, before anything acts on it."""

    effect: Effect
    # The capabilities that decided it: those denied, those needing approval, or all matched.
    capabilities: tuple[str, ...]
    reason: str
    # The values each matched capability captured from the request.
    scopes: Mapping[str, Scope] = field(default_factory=dict)
    # Matched, but below a covering capability's priority.
    outranked: tuple[str, ...] = ()
    # What the asking conversation must be, implied conditions included.
    requires: frozenset[str] = frozenset()


@dataclass(frozen=True)
class Need:
    """One capability an `ask` needs approved, at the request's scope."""

    capability: str
    scope: Scope = field(default_factory=dict)


@dataclass(frozen=True)
class Asked:
    """The request an `ask` is about, as its card and an allow-once approval see it."""

    what: str
    # Names this exact request; None when its body was unread.
    once: str | None = None
    request: ForgeRequest | None = None


class Asker(Protocol):
    """Raises or finds the approval an `ask` needs (permission_asks.PermissionAsks)."""

    async def ask(self, perms: "Permissions", needs: tuple[Need, ...], identity: Identity, asked: Asked) -> Decision: ...


class AskHooks:
    """A provider's additions to `ask` for what its request URLs don't say; each default adds nothing."""

    async def scope(self, req: ForgeRequest, capability: str, scope: Scope) -> Scope:
        """The request's full scope for `capability`; raising denies the request."""
        return scope

    def covers(self, capability: str, key: str, approved: object, actual: object) -> bool | None:
        """Whether an approved value covers a request's; None for glob matching."""
        return None

    async def detail(self, req: ForgeRequest, needs: tuple[Need, ...]) -> str:
        """More for the approval card, such as a diff; "" for none."""
        return ""


@dataclass(frozen=True)
class Permissions:
    """A ForgePolicy: a contrib's capabilities, their rules, and the effect for requests matching none."""

    provider: str
    capabilities: tuple[Capability, ...]
    rules: Mapping[str, Rule]
    unclassified: Literal["allow", "deny"] = "allow"
    name: str = "permissions"
    # What a rule leaving `requires` unset requires.
    default_requires: frozenset[str] = frozenset()
    # Where `ask` goes; without one, `ask` is denied.
    asker: Asker | None = field(default=None, compare=False)
    # The provider's own additions to `ask`.
    hooks: AskHooks | None = field(default=None, compare=False)
    # Reads the asking conversation; without it no requirement holds.
    owners: OwnerResolver | None = field(default=None, compare=False)

    @classmethod
    def from_json(cls, provider: str, doc: str | bytes | Mapping[str, object]) -> "Permissions":
        raw = json.loads(doc) if isinstance(doc, (str, bytes)) else doc
        try:
            caps = tuple(_capability(cid, c) for cid, c in (raw.get("capabilities") or {}).items())
            unknown = set(raw.get("rules") or {}) - {c.id for c in caps}
            if unknown:
                raise ValueError(f"rules for unknown capabilities {sorted(unknown)}")
            unclassified = raw.get("unclassified", "allow")
            if unclassified not in ("allow", "deny"):
                raise ValueError(f"unclassified must be allow or deny, not {unclassified!r}")
            rules = {cid: Rule.from_json(r) for cid, r in (raw.get("rules") or {}).items()}
            default_requires = _conditions(raw.get("defaultRequires") or [], "defaultRequires")
        except ValueError as e:
            raise ValueError(f"contribs.{provider}.permissions: {e}") from None
        return cls(provider=provider, capabilities=caps, rules=rules, unclassified=unclassified,
                   default_requires=default_requires)

    def classify(self, req: ForgeRequest) -> list[str] | None:
        """The ids of every capability the request matches; None when it is ambiguous."""
        scopes = self.scopes(req)
        return None if scopes is None else list(scopes)

    def scopes(self, req: ForgeRequest) -> dict[str, Scope] | None:
        """Each matched capability's captured scope, in catalog order; None when ambiguous."""
        found = self._match(req)
        return None if found is None else found[0]

    def _match(self, req: ForgeRequest) -> tuple[dict[str, Scope], list[str]] | None:
        """scopes(), plus the ids a `match` entry matched rather than only a tool binding."""
        below = None if req.repo_path is None else decoded_path(req.repo_path)
        if below is None and req.repo_path is not None:
            return None
        path = decoded_path(req.path)
        if path is None:
            if below is None:
                return None
            path = _with_encoded_repo(req.path, req.repo_path or "", below)
        # Routers disagree on `//`, so an empty segment is ambiguous.
        if any(p is not None and "//" in p for p in (path, below)):
            return None
        path, below = path if path == "/" else _untrailed(path), _untrailed(below)
        params = _params(req)
        out: dict[str, Scope] = {}
        covering: list[str] = []
        for c in self.capabilities:
            try:
                got = next((g for m in c.match if (g := m.capture(req, path, below, params)) is not None), None)
            except _Ambiguous:
                # A tool binding classifies it whatever its matchers say.
                if req.tool not in c.tools:
                    return None
                got = None
            if got is not None:
                covering.append(c.id)
            elif req.tool in c.tools:
                got = {}
            if got is not None:
                out[c.id] = got
        return out, covering

    def effect(self, req: ForgeRequest) -> Outcome:
        found = self._match(req)
        if found is None:
            return Outcome("deny", (), (
                f"{self.provider}: {req.method} {req.path} is ambiguous: an encoded path, a GraphQL body "
                f"it can't read, or parameters repeated or in a body that is not form or JSON ({self._where})"
            ))
        scopes, covering = found
        if not scopes:
            if self.unclassified == "allow":
                return Outcome("allow", (), "")
            return Outcome("deny", (), (
                f"{self.provider}: {req.method} {req.path} matches no capability, "
                f"and unclassified requests are denied ({self._where})"
            ))
        # Below the top covering priority drops out.
        top = max((self.rule(c).priority for c in covering), default=None)
        outranked = tuple(c for c in scopes if top is not None and self.rule(c).priority < top)
        caps = [c for c in scopes if c not in outranked]
        return replace(self._decide(caps, req.via), scopes=scopes, outranked=outranked)

    def tool_effect(self, tool: str) -> Outcome:
        """A tool bound to no capability runs, and its requests are checked as it makes them."""
        caps = [c.id for c in self.capabilities if tool in c.tools]
        return self._decide(caps, "mcp") if caps else Outcome("allow", (), "")

    async def check(self, req: ForgeRequest) -> Decision:
        return await self.check_all((req,), f"{req.method} {req.path}")

    async def check_all(self, reqs: Sequence[ForgeRequest], what: str) -> Decision:
        """The requests one tool call makes, as one: any denial wins, and one card asks for them all."""
        outcomes = [self.effect(r) for r in reqs]
        if denied := next((o for o in outcomes if o.effect == "deny"), None):
            return Decision.deny(denied.reason)
        unmet = await self.unmet(frozenset().union(*(o.requires for o in outcomes)), reqs[0].identity)
        if unmet:
            return Decision.deny(unmet)
        asking = [(r, o) for r, o in zip(reqs, outcomes) if o.effect == "ask"]
        if not asking:
            return Decision.allow("; ".join(o.reason for o in outcomes if o.reason))
        needs: dict[str, Need] = {}
        try:
            for r, o in asking:
                for c in o.capabilities:
                    scope = o.scopes.get(c, {})
                    n = Need(c, await self.hooks.scope(r, c, scope) if self.hooks else scope)
                    needs.setdefault(json.dumps([c, n.scope], sort_keys=True), n)
        except Exception as e:
            logger.exception("permission scope hook failed; denying", extra={"provider": self.provider})
            return Decision.deny(f"{self.provider}: could not tell what {what} touches: {str(e) or type(e).__name__}")
        caps = tuple(dict.fromkeys(n.capability for n in needs.values()))
        outcome = Outcome("ask", caps, f"{self.provider}:{','.join(caps)} needs approval ({self._where})")
        return await self._ask(outcome, tuple(needs.values()), reqs[0].identity, Asked(what, _once(reqs), asking[0][0]))

    async def check_tool(self, tool: str, identity: Identity) -> Decision:
        what = f"the {tool} tool"
        return await self._act(self.tool_effect(tool), identity, Asked(what, f"tool:{tool}"))

    async def check_capability(self, cid: str, identity: Identity, what: str) -> Decision:
        """For a capability a contrib's own code exercises, such as reading private data."""
        if self.capability(cid) is None:
            return Decision.deny(f"{self.provider}: no capability {cid} ({self._where})")
        return await self._act(self._decide([cid], "mcp"), identity, Asked(what, f"capability:{cid}"))

    def capability(self, cid: str) -> Capability | None:
        return next((c for c in self.capabilities if c.id == cid), None)

    def rule(self, cid: str) -> Rule:
        # A capability with no rule of its own counts as unclassified.
        return self.rules.get(cid, Rule(self.unclassified))

    def requires(self, cid: str) -> frozenset[str]:
        """What `cid`'s rule requires of the asking conversation, implied conditions included."""
        own = self.rule(cid).requires
        return _closure(self.default_requires if own is None else own)

    async def unmet(self, needed: frozenset[str], identity: Identity) -> str | None:
        """Why the asking conversation falls short of `needed`, None when it doesn't."""
        if not needed:
            return None
        access = await self.owners.access(identity.conversation_id) if self.owners else None
        parts = unmet_conditions(needed, access)
        return None if parts is None else f"{self.provider}: allowed only from {parts} ({self._where})"

    @property
    def _where(self) -> str:
        return f"contribs.{self.provider}.permissions"

    def _decide(self, caps: list[str], via: Via) -> Outcome:
        return replace(self._effect_of(caps, via), requires=frozenset().union(*(self.requires(c) for c in caps)))

    def _effect_of(self, caps: list[str], via: Via) -> Outcome:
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

    async def _act(self, outcome: Outcome, identity: Identity, asked: Asked) -> Decision:
        if outcome.effect != "deny" and (unmet := await self.unmet(outcome.requires, identity)):
            return Decision.deny(unmet)
        if outcome.effect == "allow":
            return Decision.allow(outcome.reason)
        if outcome.effect == "deny":
            return Decision.deny(outcome.reason)
        return await self._ask(outcome, tuple(Need(c) for c in outcome.capabilities), identity, asked)

    async def _ask(self, outcome: Outcome, needs: tuple[Need, ...], identity: Identity, asked: Asked) -> Decision:
        if self.asker is None:
            return Decision.deny(f"{outcome.reason}, but approvals are not configured")
        return await self.asker.ask(self, needs, identity, asked)

@dataclass(frozen=True)
class Rule:
    effect: Effect
    # The channels the effect holds on; on any other the capability is denied.
    via: frozenset[str] | None = None
    # For `ask`: how long an approval lasts, who may give it, and whether the owner may.
    ttl: int = DEFAULT_TTL
    approvers: tuple[str, ...] = ()
    self_approve: bool = True
    # A matching capability drops lower ones the request matched.
    priority: int = 0
    # None takes the contrib's defaultRequires.
    requires: frozenset[str] | None = None

    @classmethod
    def from_json(cls, raw: object) -> "Rule":
        if isinstance(raw, str):
            raw = {"effect": raw}
        if not isinstance(raw, dict):
            raise ValueError(f"a rule must be an effect or {{effect, via, ...}}, not {raw!r}")
        priority = raw.get("priority", 0)
        if not isinstance(priority, int) or isinstance(priority, bool):
            raise ValueError(f"priority must be an integer, not {priority!r}")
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
        requires = raw.get("requires")
        return cls(effect=effect, via=via, ttl=ttl, approvers=approvers,
                   self_approve=bool(raw.get("selfApprove", True)), priority=priority,
                   requires=None if requires is None else _conditions(requires, "requires"))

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
    # Keys an approval may narrow: captures, then hook keys.
    scope: tuple[str, ...] = ()


def _capability(cid: str, raw: Mapping[str, object]) -> Capability:
    match = tuple(Match.from_json(m) for m in raw.get("match") or ())
    captured = {m.keys for m in match}
    if len(captured) > 1:
        raise ValueError(f"{cid}: every matcher must capture the same scope keys, not {sorted(sorted(k) for k in captured)}")
    extra = _strings(raw.get("scope") or [], f"{cid}.scope")
    keys = (*sorted(next(iter(captured), frozenset())), *(k for k in extra if all(k not in m.keys for m in match)))
    return Capability(
        id=cid, match=match,
        tools=frozenset(_strings(raw.get("tools") or [], f"{cid}.tools")),
        description=str(raw.get("description") or ""),
        scope=keys,
    )


_MATCH_FIELDS = frozenset({"method", "host", "path", "exceptPath", "repoPath", "params", "exceptParams", "kind", "repo", "git", "graphql"})


@dataclass(frozen=True)
class Match:
    """One request shape; a field left as None matches anything."""

    methods: frozenset[str] | None = None
    host: str | None = None
    path: str | None = None
    # Path globs that rule this shape out.
    except_path: tuple[str, ...] = ()
    repo_path: str | None = None
    params: tuple[tuple[str, tuple[str, ...]], ...] = ()
    # Params whose known matching value rules this shape out.
    except_params: tuple[tuple[str, tuple[str, ...]], ...] = ()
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
        excepts = raw.get("exceptParams") or {}
        if not all(isinstance(o, dict) for o in (git, graphql, params, excepts)):
            raise ValueError("git, graphql, params and exceptParams must be objects")
        service = _opt_str(git, "service")
        if service not in (None, "upload-pack", "receive-pack"):
            raise ValueError(f"git.service must be upload-pack or receive-pack, not {service!r}")
        gtype = _opt_str(graphql, "type")
        except_path = _strings(raw["exceptPath"], "exceptPath") if raw.get("exceptPath") is not None else ()
        for pattern in (_opt_str(raw, "path"), _opt_str(raw, "repoPath"), _opt_str(raw, "repo"), _opt_str(git, "ref"), *except_path):
            if pattern is not None:
                _glob(pattern, "/")
        match = cls(
            methods=None if method in (None, "*") else frozenset(m.strip().upper() for m in method.split("|")),
            host=_opt_str(raw, "host"),
            path=_opt_str(raw, "path"),
            except_path=except_path,
            repo_path=_opt_str(raw, "repoPath"),
            params=tuple(sorted((k.lower(), _strings(v, f"params.{k}")) for k, v in params.items())),
            except_params=tuple(sorted((k.lower(), _strings(v, f"exceptParams.{k}")) for k, v in excepts.items())),
            kind=_opt_str(raw, "kind"),
            repo=_opt_str(raw, "repo"),
            git_service=service,
            git_ref=_opt_str(git, "ref"),
            graphql_types=None if gtype is None else frozenset(gtype.split("|")),
            graphql_field=_opt_str(graphql, "field"),
        )
        if _captures(_opt_str(git, "ref") or "") or _captures(_opt_str(graphql, "field") or "") \
                or any(_captures(g) for _, globs in match.except_params for g in globs) \
                or any(_captures(g) for g in except_path):
            raise ValueError("only path, repoPath, repo and params may capture a {key}")
        for name, globs in match.params:
            if len(globs) > 1 and any(_captures(g) for g in globs):
                raise ValueError(f"params.{name}: a {{key}} capture needs a single glob")
        names = [k for p in match._capturing() for k in _captures(p)]
        if len(names) != len(set(names)):
            raise ValueError(f"a matcher captures a key twice: {names}")
        return match

    def _capturing(self) -> tuple[str, ...]:
        return (*(p for p in (self.path, self.repo_path, self.repo) if p), *(g[0] for _, g in self.params))

    @property
    def keys(self) -> frozenset[str]:
        """The scope keys this matcher captures."""
        return frozenset(k for p in self._capturing() for k in _captures(p))

    def capture(
        self, req: ForgeRequest, path: str | None, below: str | None, params: Mapping[str, set[str]] | None,
    ) -> dict[str, str] | None:
        """The captured scope when the request matches, else None."""
        if self.methods is not None and req.method.upper() not in self.methods:
            return None
        if self.host is not None and not glob_match(self.host.lower(), req.host.lower(), sep="."):
            return None
        got: dict[str, str] = {}
        if self.repo_path is not None and (below is None or not _capture(self.repo_path, below, got)):
            return None
        if self.kind is not None and req.kind != self.kind:
            return None
        if self.repo is not None and (req.repo is None or not _capture(self.repo, req.repo, got)):
            return None
        if self.git_service is not None and req.git_service != f"git-{self.git_service}":
            return None
        if self.git_ref is not None and not any(glob_match(self.git_ref, u.ref) for u in req.ref_updates or ()):
            return None
        on_graphql = self.graphql_types is not None or self.graphql_field is not None
        # An unread GraphQL body may hold any operation.
        unread_graphql = on_graphql and req.graphql is None and req.graphql_body is not None
        if on_graphql and not unread_graphql:
            if not any(self._op_matches(op.type, op.fields) for op in req.graphql or ()):
                return None
        # Last, so only a request that otherwise matches can be ambiguous.
        if self.path is not None:
            if path is None:
                raise _Ambiguous
            if not _capture(self.path, path, got):
                return None
        if self.except_path and path is not None and any(glob_match(g, path) for g in self.except_path):
            return None
        for name, globs in self.params:
            values = params.get(name, set()) if params is not None else None
            if values is None or len(values) > 1:
                raise _Ambiguous
            if not any(_capture(g, v, got, sep=None) for v in values for g in globs):
                return None
        for name, globs in self.except_params:
            # Unknown or repeated values keep the stricter match.
            values = params.get(name, set()) if params is not None else None
            if values is not None and len(values) == 1 and any(glob_match(g, v, sep=None) for v in values for g in globs):
                return None
        if unread_graphql:
            raise _Ambiguous
        return got

    def _op_matches(self, op_type: str, fields: tuple[str, ...]) -> bool:
        if self.graphql_types is not None and op_type not in self.graphql_types:
            return False
        return self.graphql_field is None or any(glob_match(self.graphql_field, f, sep=None) for f in fields)


def glob_match(pattern: str, value: str, *, sep: str | None = "/") -> bool:
    return _glob(pattern, sep).fullmatch(value) is not None


def _capture(pattern: str, value: str, into: dict[str, str], *, sep: str | None = "/") -> bool:
    """Match like glob_match, adding the pattern's `{key}` captures to `into`."""
    m = _glob(pattern, sep).fullmatch(value)
    if m is None:
        return False
    into.update(m.groupdict())
    return True


_KEY = re.compile(r"\{([A-Za-z_][A-Za-z0-9_]*)\}")


def _captures(pattern: str) -> list[str]:
    return _KEY.findall(pattern)


@lru_cache(maxsize=1024)
def _glob(pattern: str, sep: str | None) -> re.Pattern[str]:
    """`*` stays within a `sep` segment, `**` crosses them, `?` is one character, `{a,b}` alternates, `{key}` captures a segment."""
    one = "." if sep is None else f"[^{re.escape(sep)}]"
    out, i, depth, seen = [], 0, 0, set()
    while i < len(pattern):
        c = pattern[i]
        if pattern.startswith("**", i):
            out.append(".*")
            i += 2
            continue
        key = _KEY.match(pattern, i) if c == "{" else None
        if key:
            if depth:
                raise ValueError(f"a {{key}} capture can't be inside {{a,b}} in glob {pattern!r}")
            if key[1] in seen:
                raise ValueError(f"glob {pattern!r} captures a key twice")
            seen.add(key[1])
            out.append(f"(?P<{key[1]}>{one}+)")
            i = key.end()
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
    try:
        return re.compile("".join(out), re.DOTALL | re.IGNORECASE)
    except re.error as e:
        raise ValueError(f"glob {pattern!r}: {e}") from None


def _once(reqs: Sequence[ForgeRequest]) -> str | None:
    keys = [once_key(r) for r in reqs]
    if None in keys:
        return None
    return keys[0] if len(keys) == 1 else hashlib.sha256(json.dumps(keys).encode()).hexdigest()


def once_key(req: ForgeRequest) -> str | None:
    """A digest naming this exact request; None when its body was not read."""
    if req.body_sha256 is None:
        return None
    parts = (req.method.upper(), req.host.lower(), req.path, req.query, req.body_sha256, req.tool or "")
    return hashlib.sha256(json.dumps(parts).encode()).hexdigest()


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


def _conditions(raw: object, key: str) -> frozenset[str]:
    names = frozenset(_strings(raw, key))
    # An unknown name fails closed rather than being ignored.
    if unknown := names - set(CONDITIONS):
        raise ValueError(f"{key}: unknown conditions {sorted(unknown)}; known are {sorted(CONDITIONS)}")
    return names


def await_permission_files(directory: str, digests: Mapping[str, str], timeout: float = 20.0) -> None:
    """Wait until each <directory>/<name>.json has its rendered sha256; raise naming those that never do.

    A pod can start before the kubelet syncs its mounted ConfigMap, and the files
    are read once, so a stale one would be enforced for the pod's whole life.
    """
    deadline = time.monotonic() + timeout
    while True:
        stale = sorted(name for name, digest in digests.items() if _sha256(Path(directory) / f"{name}.json") != digest)
        if not stale:
            return
        if time.monotonic() >= deadline:
            raise RuntimeError(f"permissions files {stale} in {directory} are not the ones this pod was rendered with")
        time.sleep(0.5)


def _sha256(path: Path) -> str | None:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return None


def attach_permissions(
    providers: Iterable[Provider], directory: str, names: Iterable[str], asker: Asker | None = None,
    owners: OwnerResolver | None = None,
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
            perms = replace(Permissions.from_json(p.name, (Path(directory) / f"{p.name}.json").read_text()),
                            asker=asker, hooks=p.ask_hooks, owners=owners)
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
    """Query and body parameters together, names case-folded; None when either is unknown."""
    # Some upstreams split queries on `;` as well as `&`.
    if req.body_params is None or ";" in req.query:
        return None
    params: dict[str, set[str]] = {}
    for name, values in (*parse_qs(req.query, keep_blank_values=True).items(), *req.body_params.items()):
        params.setdefault(name.lower(), set()).update(values)
    return params


def _untrailed(path: str | None) -> str | None:
    """`path` without a trailing `/`, which most upstreams ignore."""
    return path[:-1] if path and path.endswith("/") else path


def _with_encoded_repo(path: str, repo_path: str, below: str) -> str | None:
    """`path` decoded but for its last segment above `repo_path`, an id the dialect read as one segment (GitLab's `g%2Fp`)."""
    head = path[: len(path) - len(repo_path)] if repo_path else path
    parent, _, segment = head.rpartition("/")
    decoded = decoded_path(parent or "/")
    if decoded is None:
        return None
    return f"{decoded.rstrip('/')}/{segment}{below}"
