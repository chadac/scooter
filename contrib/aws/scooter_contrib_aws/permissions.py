"""Each grant part's capabilities, strictest effect and lifetime."""

from __future__ import annotations

import copy
import fnmatch
from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from typing import Any, Iterable, Literal

from .objects import aws_account_object

Effect = Literal["allow", "ask", "deny"]
EFFECTS: tuple[Effect, ...] = ("allow", "ask", "deny")
_RANK = {"allow": 0, "ask": 1, "deny": 2}
# Seconds access or an approval lasts by default.
DEFAULT_TTL = 3600
UNCLASSIFIED = "unclassified"
# The condition key a part's expiry is written on.
EXPIRY_KEY = "aws:CurrentTime"


# --- glob algebra ----------------------------------------------------------

def _opaque(p: str) -> bool:
    return "[" in p or "]" in p


def _star_tails(s: str) -> list[bool]:
    """tails[k] says whether s[k:] is all `*`."""
    tails = [True] * (len(s) + 1)
    for k in range(len(s) - 1, -1, -1):
        tails[k] = s[k] == "*" and tails[k + 1]
    return tails


@lru_cache(maxsize=4096)
def glob_overlaps(p: str, q: str) -> bool:
    """Could some string match both globs? Brackets fail closed."""
    if _opaque(p) or _opaque(q):
        return True
    p_tail, q_tail = _star_tails(p), _star_tails(q)
    # Positions in q reachable together with position i in p.
    row = {0}
    for i, a in enumerate(p):
        reach: set[int] = set()
        for j in sorted(row):
            # A `*` on either side lets q advance while p stays.
            while j not in reach:
                reach.add(j)
                if j == len(q) or not (a == "*" or q[j] == "*"):
                    break
                j += 1
        row = set()
        for j in reach:
            if j == len(q):
                if p_tail[i]:
                    return True
            elif a == "*" or q[j] == "*":
                row.add(j)
            elif a == q[j] or "?" in (a, q[j]):
                row.add(j + 1)
        if not row:
            return False
    return any(q_tail[j] for j in row)


@lru_cache(maxsize=4096)
def glob_covers(rule: str, req: str) -> bool:
    """Does `rule` match everything `req` does? Brackets fail closed."""
    if _opaque(rule) or _opaque(req):
        return False

    def close(states: set[int]) -> set[int]:
        # A rule `*` can match nothing, so the position after it is live too.
        out: set[int] = set()
        for i in states:
            while i not in out:
                out.add(i)
                if i == len(rule) or rule[i] != "*":
                    break
                i += 1
        return out

    live = close({0})
    for c in req:
        step: set[int] = set()
        for i in live:
            if i == len(rule):
                continue
            r = rule[i]
            if r == "*":
                step.add(i)
            elif r == c or (r == "?" and c != "*"):
                step.add(i + 1)
        live = close(step)
        if not live:
            return False
    return len(rule) in live


def _split_action(a: str) -> tuple[str, str]:
    a = a.lower()
    if ":" in a:
        svc, verb = a.split(":", 1)
        return svc, verb
    return (a, "*") if set(a) <= {"*"} else (a, "")


def action_overlaps(rule: str, req: str) -> bool:
    (rs, rv), (qs, qv) = _split_action(rule), _split_action(req)
    return glob_overlaps(rs, qs) and glob_overlaps(rv, qv)


def action_covers(rule: str, req: str) -> bool:
    (rs, rv), (qs, qv) = _split_action(rule), _split_action(req)
    return glob_covers(rs, qs) and glob_covers(rv, qv)


# --- parts of a request ----------------------------------------------------

@dataclass(frozen=True)
class Part:
    """One (action, resource) pair of a statement, or one managed-policy ARN."""

    action: str = ""
    resource: str = ""
    arn: str = ""
    statement: int = 0
    # The statement's aws:ResourceTag conditions: (lowercased key, allowed values).
    tags: tuple[tuple[str, tuple[str, ...]], ...] = ()

    def label(self) -> str:
        return self.arn or f"{self.action} on {self.resource}"

    def key(self) -> tuple[str, str, str]:
        return (self.action, self.resource, self.arn)


_TAG = "aws:resourcetag/"


def _required_tags(stmt: dict) -> tuple[tuple[str, tuple[str, ...]], ...]:
    """Tags every resource the statement reaches must carry; other operators constrain nothing here."""
    out = []
    for op in ("StringEquals", "StringLike"):
        for k, v in ((stmt.get("Condition") or {}).get(op) or {}).items():
            if k.lower().startswith(_TAG):
                out.append((k[len(_TAG):].lower(), tuple(_listed(v))))
    return tuple(out)


def _listed(v: Any) -> list:
    return [v] if isinstance(v, str) else list(v or [])


def statements(policy_document: dict | None) -> list[dict]:
    raw = (policy_document or {}).get("Statement", [])
    return [raw] if isinstance(raw, dict) else list(raw)


def request_parts(policy_document: dict | None, managed_policy_arns: Iterable[str]) -> list[Part]:
    parts: list[Part] = []
    for i, stmt in enumerate(statements(policy_document)):
        if stmt.get("Effect", "Allow") != "Allow":
            continue
        tags = _required_tags(stmt)
        for a in _listed(stmt.get("Action")):
            for r in _listed(stmt.get("Resource", ["*"])):
                parts.append(Part(action=a, resource=r, statement=i, tags=tags))
    parts += [Part(arn=a) for a in managed_policy_arns]
    return parts


# --- the account's rules ---------------------------------------------------

@dataclass(frozen=True)
class Rule:
    effect: Effect
    ttl: int = DEFAULT_TTL
    # Any one may approve an ask; none means the owner.
    approvers: tuple[str, ...] = ()
    self_approve: bool = True
    # A covering capability drops the lower ones a part touches.
    priority: int = 0

    @classmethod
    def from_json(cls, raw: object) -> "Rule":
        if isinstance(raw, str):
            raw = {"effect": raw}
        if not isinstance(raw, dict) or raw.get("effect") not in EFFECTS:
            raise ValueError(f"a rule must be allow, ask or deny, not {raw!r}")
        priority = raw.get("priority", 0)
        if not isinstance(priority, int) or isinstance(priority, bool):
            raise ValueError(f"priority must be an integer, not {priority!r}")
        ttl = raw.get("ttl", DEFAULT_TTL)
        if not isinstance(ttl, int) or ttl <= 0:
            raise ValueError(f"ttl must be a positive number of seconds, not {ttl!r}")
        return cls(effect=raw["effect"], ttl=ttl, approvers=tuple(raw.get("approvers") or ()),
                   self_approve=bool(raw.get("selfApprove", True)), priority=priority)


@dataclass(frozen=True)
class Matcher:
    actions: tuple[str, ...] = ()
    resources: tuple[str, ...] = ("*",)
    arns: tuple[str, ...] = ()
    # (lowercased key, value globs) a resource must carry to match.
    tags: tuple[tuple[str, tuple[str, ...]], ...] = ()
    # The account alias glob it is for; None is any.
    account: str | None = None

    @classmethod
    def from_json(cls, raw: dict) -> "Matcher":
        iam = raw.get("iam") if set(raw) == {"iam"} else None
        if not isinstance(iam, dict) or bool(iam.get("actions")) == bool(iam.get("managedPolicyArns")):
            raise ValueError(f"a matcher sets iam.actions or iam.managedPolicyArns, not {raw!r}")
        tags = iam.get("resourceTags") or {}
        if tags and not iam.get("actions"):
            raise ValueError(f"iam.resourceTags needs iam.actions, not {raw!r}")
        return cls(actions=tuple(iam.get("actions") or ()), resources=tuple(iam.get("resources") or ("*",)),
                   arns=tuple(iam.get("managedPolicyArns") or ()),
                   tags=tuple(sorted((k.lower(), tuple(_listed(v))) for k, v in tags.items())),
                   account=iam.get("account"))

    def targets(self, account: str) -> bool:
        # Aliases are case-sensitive, like the profile names they become.
        return self.account is None or fnmatch.fnmatchcase(account, self.account)

    def overlaps(self, part: Part) -> bool:
        if part.arn:
            # ARNs are case-sensitive, unlike actions and resources.
            return any(fnmatch.fnmatchcase(part.arn, p) for p in self.arns)
        return any(action_overlaps(a, part.action) for a in self.actions) and any(
            glob_overlaps(r.lower(), part.resource.lower()) for r in self.resources) and self._tags_overlap(part)

    def covers(self, part: Part) -> bool:
        if part.arn:
            return self.overlaps(part)
        return any(action_covers(a, part.action) for a in self.actions) and any(
            glob_covers(r.lower(), part.resource.lower()) for r in self.resources) and self._tags_cover(part)

    def _tags_overlap(self, part: Part) -> bool:
        # A tag the part leaves open could hold anything.
        return all(any(glob_overlaps(g, v) for g in globs for v in values)
                   for key, globs in self.tags for k, values in part.tags if k == key)

    def _tags_cover(self, part: Part) -> bool:
        # Each tag must be required by some condition whose every value matches.
        return all(any(k == key and all(any(glob_covers(g, v) for g in globs) for v in values)
                       for k, values in part.tags)
                   for key, globs in self.tags)


@dataclass(frozen=True)
class Capability:
    id: str
    description: str = ""
    match: tuple[Matcher, ...] = ()


@dataclass(frozen=True)
class Verdict:
    effect: Effect
    # All for allow; else the asking or denying ones.
    capabilities: tuple[str, ...]
    ttl: int
    # Touched, but below a covering capability's priority.
    outranked: tuple[str, ...] = ()


@dataclass(frozen=True)
class AccountPermissions:
    account: str
    capabilities: tuple[Capability, ...]
    rules: dict[str, Rule]
    unclassified: Rule

    @classmethod
    def from_json(cls, account: str, raw: dict) -> "AccountPermissions":
        try:
            raw_caps = raw.get("capabilities") or {}
            rules = {cid: Rule.from_json(r) for cid, r in (raw.get("rules") or {}).items()}
            unknown = set(rules) - set(raw_caps)
            if unknown:
                raise ValueError(f"rules for unknown capabilities {sorted(unknown)}")
            # Another account's capabilities never decide this one's parts.
            caps = tuple(
                Capability(id=cid, description=str(c.get("description") or ""), match=match)
                for cid, c in raw_caps.items()
                if (match := tuple(m for m in map(Matcher.from_json, c.get("match") or ()) if m.targets(account)))
            )
            ids = {c.id for c in caps}
            return cls(account, caps, {cid: r for cid, r in rules.items() if cid in ids},
                       Rule.from_json(raw.get("unclassified", "ask")))
        except ValueError as e:
            raise ValueError(f"account '{account}' permissions: {e}") from None

    def rule(self, cid: str) -> Rule:
        # A capability without a rule counts as unclassified.
        return self.unclassified if cid == UNCLASSIFIED else self.rules.get(cid, self.unclassified)

    def description(self, cid: str) -> str:
        if cid == UNCLASSIFIED:
            return "Actions no capability names."
        return next((c.description for c in self.capabilities if c.id == cid), "")

    def decide(self, part: Part) -> Verdict:
        touched = [c for c in self.capabilities if any(m.overlaps(part) for m in c.match)]
        covering = [c.id for c in touched if any(m.covers(part) for m in c.match)]
        ids = [c.id for c in touched] + ([] if covering else [UNCLASSIFIED])
        rules = {i: self.rule(i) for i in ids}
        top = max((rules[i].priority for i in covering), default=None)
        outranked = tuple(i for i in ids if top is not None and rules[i].priority < top)
        ids = [i for i in ids if i not in outranked]
        worst = max((rules[i].effect for i in ids), key=_RANK.__getitem__)
        deciding = ids if worst == "allow" else [i for i in ids if rules[i].effect == worst]
        return Verdict(worst, tuple(deciding), min(rules[i].ttl for i in ids), outranked)

    def summary(self) -> dict[str, dict]:
        """Each capability's effect and ttl, and priority when set, shown to the agent."""
        out = {c.id: {"description": c.description, "effect": self.rule(c.id).effect, "ttl": self.rule(c.id).ttl,
                      **({"priority": p} if (p := self.rule(c.id).priority) else {})}
               for c in self.capabilities}
        out[UNCLASSIFIED] = {"description": self.description(UNCLASSIFIED), "effect": self.unclassified.effect,
                             "ttl": self.unclassified.ttl}
        return out


def capability_object(account: str, cid: str) -> str:
    """The FGA object whose `approver`s may approve `cid` on `account`."""
    return aws_account_object(f"{account}/{cid}")


def approver_tuples(perms: AccountPermissions) -> list[tuple[str, str]]:
    """(approver, FGA object) for each ask naming approvers."""
    rules = {**perms.rules, UNCLASSIFIED: perms.unclassified}
    return [(a, capability_object(perms.account, cid)) for cid, r in rules.items() if r.effect == "ask" for a in r.approvers]


# --- what a grant needs ----------------------------------------------------

@dataclass
class Obligation:
    """One approval: any approver of `objects`, else the owner."""

    id: str
    rules: list[str]
    objects: list[str]
    parts: list[str] = field(default_factory=list)
    description: str = ""
    ttl: int = DEFAULT_TTL
    self_approve: bool = True

    def to_json(self) -> dict:
        return asdict(self)

    @classmethod
    def from_json(cls, d: dict) -> "Obligation":
        return cls(id=d["id"], rules=list(d["rules"]), objects=list(d["objects"]), parts=list(d.get("parts", [])),
                   description=d.get("description", ""), ttl=int(d.get("ttl", DEFAULT_TTL)),
                   self_approve=bool(d.get("self_approve", True)))


@dataclass
class GrantPart:
    """A part, live for its ttl from its approval."""

    action: str = ""
    resource: str = ""
    arn: str = ""
    statement: int = 0
    capabilities: list[str] = field(default_factory=list)
    ttl: int = DEFAULT_TTL
    # All must be approved before it goes live.
    obligations: list[str] = field(default_factory=list)
    live_from: str | None = None
    # None while live means until revoked.
    expires_at: str | None = None
    denied: bool = False
    # A managed policy detached when its time ran out.
    ended: bool = False
    # Part.tags, so an approval carries only to the same tag scope.
    tags: list = field(default_factory=list)
    # Dropped below a covering capability's priority, for auditing.
    outranked: list[str] = field(default_factory=list)

    def label(self) -> str:
        return Part(self.action, self.resource, self.arn).label()

    def key(self) -> tuple:
        return (self.action, self.resource, self.arn, tuple((k, tuple(v)) for k, v in self.tags))

    def live(self, now: datetime) -> bool:
        return (self.live_from is not None and not self.denied and not self.ended
                and (self.expires_at is None or _parse(self.expires_at) > now))

    def start(self, now: datetime) -> None:
        self.live_from = now.isoformat()
        self.expires_at = (now + timedelta(seconds=self.ttl)).isoformat()

    def to_json(self) -> dict:
        return asdict(self)

    @classmethod
    def from_json(cls, d: dict) -> "GrantPart":
        return cls(**{k: v for k, v in d.items() if k in cls.__dataclass_fields__})


def plan(perms: AccountPermissions, parts: list[Part]) -> tuple[list[GrantPart], list[Obligation], list[str]]:
    """The grant's parts, its obligations, and an error per denied part."""
    grant: list[GrantPart] = []
    found: dict[str, Obligation] = {}
    errors: list[str] = []
    for p in parts:
        v = perms.decide(p)
        if v.effect == "deny":
            errors.append(f"'{p.label()}' is denied by {', '.join(v.capabilities)} "
                          f"(contribs.aws.permissions on {perms.account})")
            continue
        asks = list(v.capabilities) if v.effect == "ask" else []
        for cid in asks:
            rule = perms.rule(cid)
            o = found.setdefault(cid, Obligation(
                id=cid, rules=[cid], objects=[capability_object(perms.account, cid)] if rule.approvers else [],
                description=perms.description(cid), ttl=rule.ttl, self_approve=rule.self_approve))
            o.parts.append(p.label())
        grant.append(GrantPart(action=p.action, resource=p.resource, arn=p.arn, statement=p.statement,
                               capabilities=list(v.capabilities), ttl=v.ttl, obligations=asks,
                               tags=[[k, list(vs)] for k, vs in p.tags], outranked=list(v.outranked)))
    return grant, list(found.values()), errors


# --- the policy IAM enforces -----------------------------------------------

def _parse(iso: str) -> datetime:
    t = datetime.fromisoformat(iso)
    return t if t.tzinfo else t.replace(tzinfo=timezone.utc)


def _iam_time(iso: str) -> str:
    return _parse(iso).astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def live_policy(policy_document: dict | None, parts: list[GrantPart], now: datetime) -> dict | None:
    """The statements cut to live parts, each with its expiry."""
    stmts = statements(policy_document)
    # (statement, action) -> expiry -> resources, in request order.
    by_action: dict[tuple[int, str], dict[str | None, list[str]]] = {}
    for p in parts:
        if p.action and p.live(now):
            by_action.setdefault((p.statement, p.action), {}).setdefault(p.expires_at, []).append(p.resource)
    groups: dict[tuple[int, str | None, tuple[str, ...]], list[str]] = {}
    for (i, action), expiries in by_action.items():
        for expiry, resources in expiries.items():
            groups.setdefault((i, expiry, tuple(resources)), []).append(action)
    out = []
    for (i, expiry, resources), actions in groups.items():
        stmt = {k: copy.deepcopy(v) for k, v in stmts[i].items() if k not in ("Sid", "Action", "Resource")}
        stmt["Action"] = actions
        stmt["Resource"] = list(resources)
        if expiry is not None:
            stmt.setdefault("Condition", {}).setdefault("DateLessThan", {})[EXPIRY_KEY] = _iam_time(expiry)
        out.append(stmt)
    return {"Version": "2012-10-17", "Statement": out} if out else None


def grant_expiry(parts: list[GrantPart], now: datetime) -> tuple[bool, str | None]:
    """Whether any part is live, and when the last ends."""
    live = [p for p in parts if p.live(now)]
    if not live:
        return False, None
    if any(p.expires_at is None for p in live):
        return True, None
    return True, max(live, key=lambda p: _parse(p.expires_at)).expires_at  # type: ignore[arg-type]
