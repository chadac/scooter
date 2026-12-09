"""A method allow-list policy, and the decoded request path it and other contrib policies match on."""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass, field
from urllib.parse import unquote

from .policy import Decision, ForgeRequest

# Methods that do not change state, as ForgeRequest.is_mutation counts them.
READ_ONLY_METHODS: frozenset[str] = frozenset({"GET", "HEAD", "OPTIONS"})

_ENCODED_SEPARATOR = re.compile(r"%(2f|5c)", re.IGNORECASE)
_DECODE_ROUNDS = 5


def decoded_path(path: str) -> str | None:
    """The path percent-decoded until it stops changing, or None when the upstream could read it differently.

    None means: an encoded `/` or `\\` at any round, still changing after a few rounds,
    bytes that are not UTF-8, a `;` (matrix parameters some servers drop), a `\\`, or a
    `.` or `..` segment. A policy matching paths should treat None as no match.
    """
    for _ in range(_DECODE_ROUNDS):
        if _ENCODED_SEPARATOR.search(path):
            return None
        try:
            decoded = unquote(path, errors="strict")
        except UnicodeDecodeError:
            return None
        if decoded == path:
            break
        path = decoded
    else:
        return None
    if ";" in path or "\\" in path or any(seg in (".", "..") for seg in path.split("/")):
        return None
    return path


@dataclass(frozen=True)
class MethodAllowList:
    """Allow `methods` on any path, plus each (method, path prefix) in `allow`; deny the rest.

    `allow` prefixes match the decoded path (`decoded_path`), so an encoded or dot-segment
    path never matches one. `label` names the service in the denial reason.
    """

    methods: frozenset[str]
    allow: tuple[tuple[str, str], ...] = ()
    label: str = ""
    name: str = field(default="method-allow-list")

    def __post_init__(self) -> None:
        object.__setattr__(self, "methods", frozenset(m.upper() for m in self.methods))
        object.__setattr__(self, "allow", tuple((m.upper(), p) for m, p in self.allow))

    @classmethod
    def read_only(cls, *, allow: Iterable[tuple[str, str]] = (), label: str = "") -> "MethodAllowList":
        return cls(READ_ONLY_METHODS, tuple(allow), label)

    async def check(self, request: ForgeRequest) -> Decision:
        method = request.method.upper()
        if method in self.methods:
            return Decision.allow()
        path = decoded_path(request.path) if self.allow else None
        if path is not None and any(m == method and path.startswith(p) for m, p in self.allow):
            return Decision.allow(f"{method} {path} is allow-listed")
        who = self.label or request.provider
        return Decision.deny(f"{method} not allowed: {who} is limited to {', '.join(sorted(self.methods))}")
