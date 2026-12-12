"""What k8s adds to `ask`: an exec's pod labels, container and argv, a Secret read's keys,
how approvals match them, and the card's diff.

An exec's argv is in its scope with `*`, `?` and `[` escaped, so approving the request's
own scope approves that argv exactly. An argv asked for ahead is a glob per element.
A Secret read's `keys` are the ones k8s_secret_reveal names, `*` for every key.
"""

from __future__ import annotations

import hashlib
import json
import re
from fnmatch import fnmatchcase
from urllib.parse import parse_qs, quote

from scooter_broker_lib.forge import ForgeRequest
from scooter_broker_lib.permissions import AskHooks, Need, Scope

from .forge import cluster_of, parse
from .kube import KubeGateway, card_detail, card_scope

ALL_KEYS = "*"
_GLOB = re.compile(r"([*?\[])")
_ESCAPED = re.compile(r"\[([*?\[])\]")


def escape(arg: str) -> str:
    return _GLOB.sub(r"[\1]", arg)


def unescape(arg: str) -> str:
    return _ESCAPED.sub(r"\1", arg)


def digest(argv: list[str]) -> str:
    """SHA-256 of the argv as JSON, for cards and audit lines."""
    return hashlib.sha256(json.dumps(list(argv)).encode()).hexdigest()


def _strings(v: object) -> list[str] | None:
    if isinstance(v, str):
        return [v]
    return v if isinstance(v, list) and all(isinstance(s, str) for s in v) else None


def labels_cover(approved: object, actual: object) -> bool:
    """Every approved `k=v` term (a glob; a string may join them with commas) is among the pod's labels."""
    terms = _strings(approved)
    have = _strings(actual)
    if terms is None or have is None:
        return False
    if isinstance(approved, str):
        terms = [t.strip() for t in approved.split(",") if t.strip()]
    return bool(terms) and all(any(fnmatchcase(h, t) for h in have) for t in terms)


def keys_cover(approved: object, actual: object) -> bool:
    """Every key read matches an approved glob; reading every key (`*`) needs `*` approved."""
    want, got = _strings(approved), _strings(actual)
    if not want or not got:
        return False
    if got == [ALL_KEYS]:
        return ALL_KEYS in want
    return all(any(fnmatchcase(g, w) for w in want) for g in got)


def argv_covers(approved: object, actual: object) -> bool:
    """Element by element, each approved element a glob over the (escaped) actual one."""
    want, got = _strings(approved), _strings(actual)
    if want is None or got is None or len(want) != len(got):
        return False
    return all(fnmatchcase(unescape(g), w) for w, g in zip(want, got))


class KubeHooks(AskHooks):
    def __init__(self, gateway: KubeGateway) -> None:
        self._gw = gateway

    async def scope(self, req: ForgeRequest, capability: str, scope: Scope) -> Scope:
        if capability.endswith(".secrets.read"):
            # A read through the proxy returns every key.
            return {**scope, "keys": card_scope().get("keys", ALL_KEYS)}
        if not capability.endswith(".exec"):
            return scope
        r = parse(req.method, req.path, req.query)
        q = parse_qs(req.query, keep_blank_values=True)
        containers = q.get("container") or []
        if len(containers) > 1:
            raise ValueError("container is given more than once")
        pod = await self._gw.lookup(
            cluster_of(req.host), f"/api/v1/namespaces/{quote(r.namespace, safe='')}/pods/{quote(r.name, safe='')}")
        meta, spec = pod.get("metadata") or {}, pod.get("spec") or {}
        container = containers[0] if containers else ""
        if not container and len(spec.get("containers") or []) == 1:
            # The API server's own default, so an approval names what actually runs.
            container = spec["containers"][0].get("name") or ""
        return {
            **scope,
            "labels": sorted(f"{k}={v}" for k, v in (meta.get("labels") or {}).items()),
            "container": container,
            "argv": [escape(a) for a in q.get("command") or []],
        }

    def covers(self, capability: str, key: str, approved: object, actual: object) -> bool | None:
        if capability.endswith(".secrets.read") and key == "keys":
            return keys_cover(approved, actual)
        if not capability.endswith(".exec"):
            return None
        if key == "labels":
            return labels_cover(approved, actual)
        if key == "argv":
            return argv_covers(approved, actual)
        return None

    async def detail(self, req: ForgeRequest, needs: tuple[Need, ...]) -> str:
        return card_detail()
