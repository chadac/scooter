"""What an exec grant covers: pods by label, one container, one argv shape.

An argv element is literal unless its position is listed in `globs`; then it is an
fnmatch pattern for that one element. So `count(*)` in SQL stays literal.
"""

from __future__ import annotations

import hashlib
import json
import re
from fnmatch import fnmatchcase

# Kubernetes label key (optional DNS prefix) and value syntax.
_KEY = re.compile(r"^([a-z0-9]([-a-z0-9.]*[a-z0-9])?/)?[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?$")
_VALUE = re.compile(r"^[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?$")


class ScopeError(ValueError):
    """The selector, argv or globs can't make a grant; the message says why."""


def parse_selector(selector: str) -> dict[str, str]:
    """`k=v,k=v` equality terms only, at least one."""
    terms: dict[str, str] = {}
    for part in (p.strip() for p in selector.split(",")):
        key, eq, value = part.partition("=")
        key, value = key.strip(), value.strip()
        if not eq or value.startswith("=") or not _KEY.match(key) or not _VALUE.match(value):
            raise ScopeError(f"selector term {part!r} is not key=value; only equality terms are allowed")
        if key in terms:
            raise ScopeError(f"selector names {key} twice")
        terms[key] = value
    if not terms:
        raise ScopeError("a selector needs at least one key=value term")
    return terms


def canonical_selector(selector: str) -> str:
    return ",".join(f"{k}={v}" for k, v in sorted(parse_selector(selector).items()))


def check_argv(argv: list[str], globs: list[int]) -> tuple[int, ...]:
    """Sorted glob positions; the program, argv[0], is always literal."""
    if not argv or not all(isinstance(a, str) for a in argv):
        raise ScopeError("command is a non-empty list of strings, the argv to run")
    if not all(isinstance(i, int) and 1 <= i < len(argv) for i in globs):
        raise ScopeError(f"globs are argv positions from 1 to {len(argv) - 1}; the program is always exact")
    return tuple(sorted(set(globs)))


def labels_match(selector: str, labels: dict[str, str] | None) -> bool:
    have = labels or {}
    return all(have.get(k) == v for k, v in parse_selector(selector).items())


def argv_match(pattern: tuple[str, ...], globs: tuple[int, ...], argv: list[str]) -> bool:
    if len(pattern) != len(argv):
        return False
    return all(fnmatchcase(a, p) if i in globs else a == p for i, (p, a) in enumerate(zip(pattern, argv)))


def digest(argv: list[str] | tuple[str, ...]) -> str:
    """SHA-256 of the argv as JSON, for cards and audit lines."""
    return hashlib.sha256(json.dumps(list(argv)).encode()).hexdigest()
