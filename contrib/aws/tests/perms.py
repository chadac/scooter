"""Shipped permission profiles as Nix renders them, and edits."""

from __future__ import annotations

import copy
import json
from functools import cache
from pathlib import Path


@cache
def _stacks() -> dict:
    # profiles.nix renders each shipped stack for account `dev`.
    return json.loads((Path(__file__).parent / "profiles.json").read_text())


def shipped(stack: str = "guarded", account: str = "dev") -> dict:
    """A shipped profile stack, e.g. "standard" or "standard+read-only", for `account`."""
    doc = copy.deepcopy(_stacks()[stack])
    if account == "dev":
        return doc
    caps = {f"{account}.{cid.removeprefix('dev.')}": c for cid, c in doc["capabilities"].items()}
    for c in caps.values():
        c["description"] = c["description"].replace(" in dev.", f" in {account}.")
        for m in c["match"]:
            m["iam"]["account"] = account
    doc["capabilities"] = caps
    doc["rules"] = {f"{account}.{cid.removeprefix('dev.')}": r for cid, r in doc["rules"].items()}
    return doc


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
