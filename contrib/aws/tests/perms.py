"""Shipped permission profiles as Nix renders them, and edits."""

from __future__ import annotations

import copy
import json
import os
from functools import cache


@cache
def _stacks() -> dict:
    # contrib/build.nix renders each shipped profile, alone and in pairs.
    with open(os.environ["SCOOTER_PERMISSION_PROFILES"]) as f:
        return json.load(f)


def shipped(stack: str = "guarded") -> dict:
    """A shipped profile stack, e.g. "standard" or "standard+read-only"."""
    return copy.deepcopy(_stacks()[stack])


def edit(doc: dict, rules: dict | None = None, capabilities: dict | None = None, unclassified=None) -> dict:
    """`doc` with rules set or replaced, capabilities added and `unclassified` changed."""
    doc = copy.deepcopy(doc)
    doc["capabilities"].update(capabilities or {})
    doc["rules"].update(rules or {})
    if unclassified is not None:
        doc["unclassified"] = unclassified
    return doc


def capability(actions=(), resources=None, arns=(), description="") -> dict:
    iam: dict = {"managedPolicyArns": list(arns)} if arns else {"actions": list(actions)}
    if resources is not None:
        iam["resources"] = list(resources)
    return {"description": description, "match": [{"iam": iam}]}


def ask(ttl: int = 3600, approvers=None, self_approve: bool = True) -> dict:
    out: dict = {"effect": "ask", "ttl": ttl}
    if approvers:
        out["approvers"] = list(approvers)
    if not self_approve:
        out["selfApprove"] = False
    return out


def approved_by(doc: dict, approvers: list[str]) -> dict:
    """`doc` with `approvers` on every ask naming none, as Nix does."""
    doc = copy.deepcopy(doc)
    for key, rule in [*doc["rules"].items(), ("unclassified", doc["unclassified"])]:
        if isinstance(rule, dict) and rule["effect"] == "ask" and not rule.get("approvers"):
            rule["approvers"] = list(approvers)
    return doc
