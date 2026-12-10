"""Request tables for a contrib's shipped permission profiles, checked in its own tests.

The contrib build renders each profile alone and stacked in pairs (`a+b`) to the
JSON file named by SCOOTER_PERMISSION_PROFILES. A test lists sample requests with
the effect each stack should have on them, and `params` turns them into one pytest
case per (request, stack):

    TABLE = [
        Case("check runs", request("GET", "https://api.github.com/repos/o/r/check-runs", dialect=GitHubDialect()),
             {"standard": "allow", "standard+read-only": "allow"}),
    ]

    @pytest.mark.parametrize(("case", "stack"), params(TABLE))
    async def test_profiles(case, stack):
        assert await decide(stack, case.request) == case.expect[stack]
"""

from __future__ import annotations

import json
import os
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from functools import cache
from typing import Literal

import httpx

from .forge.parse import ForgeDialect, GenericDialect, classify
from .forge.policy import ForgeRequest, GraphQLOperation, RefUpdate, Via, body_params
from .permissions import Permissions
from .types import Identity

Expected = Literal["allow", "ask", "deny"]
ENV = "SCOOTER_PERMISSION_PROFILES"
_IDENTITY = Identity(conversation_id="c", namespace="ns", service_account="system:serviceaccount:ns:sandbox-c")


@dataclass(frozen=True)
class Case:
    name: str
    request: ForgeRequest
    # The outcome per profile stack (`standard`, `standard+read-only`); unlisted stacks are not checked.
    expect: Mapping[str, Expected] = field(default_factory=dict)


@cache
def stacks() -> dict[str, Permissions]:
    """The rendered stacks by name; empty outside the contrib build."""
    path = os.environ.get(ENV)
    if not path:
        return {}
    docs = json.loads(open(path).read())
    return {name: Permissions.from_json(name, doc) for name, doc in docs.items() if doc is not None}


def params(table: Iterable[Case]) -> list:
    """One pytest param per (case, stack) the case expects, skipped outside the contrib build."""
    import pytest

    have = stacks()
    out = []
    for case in table:
        for stack in case.expect:
            marks = () if stack in have else (pytest.mark.skip(reason=f"no rendered stack {stack!r} ({ENV})"),)
            out.append(pytest.param(case, stack, id=f"{case.name}[{stack}]", marks=marks))
    return out


async def decide(stack: str, req: ForgeRequest) -> Expected:
    """The stack's verdict, before any approval is raised or found."""
    return stacks()[stack].effect(req).effect


def unmatched(table: Iterable[Case]) -> dict[str, set[str]]:
    """Per stack, the capabilities no case classifies into, so a glob that matches nothing real shows up."""
    cases = list(table)
    out: dict[str, set[str]] = {}
    for name, perms in stacks().items():
        hit = {c for case in cases for c in perms.classify(case.request) or ()}
        if missing := {c.id for c in perms.capabilities} - hit:
            out[name] = missing
    return out


def request(
    method: str,
    url: str,
    *,
    dialect: ForgeDialect = GenericDialect(),
    git: bool = False,
    api_prefixes: tuple[str, ...] = ("/",),
    via: Via = "http-proxy",
    tool: str | None = None,
    json_body: object | None = None,
    form: Mapping[str, str] | None = None,
    pushes: Iterable[str] = (),
    graphql: tuple[str, str] | None = None,
) -> ForgeRequest:
    """A request as the broker classifies it. `pushes` are refs a push updates; `graphql` is (type, field)."""
    u = httpx.URL(url)
    path = u.raw_path.decode().split("?", 1)[0] or "/"
    query = u.query.decode()
    c = classify(dialect=dialect, git=git, api_prefixes=api_prefixes, path=path, query=query)
    if json_body is not None:
        body, ctype = json.dumps(json_body).encode(), "application/json"
    elif form is not None:
        body, ctype = httpx.QueryParams(form).__str__().encode(), "application/x-www-form-urlencoded"
    else:
        body, ctype = b"", ""
    return ForgeRequest(
        identity=_IDENTITY, provider="table", via=via, method=method.upper(), host=u.host,
        path=path, query=query, kind=c.kind, repo=c.repo, repo_path=c.repo_path, git_service=c.git_service,
        ref_updates=tuple(RefUpdate("0" * 40, "1" * 40, ref) for ref in pushes) or None,
        graphql=(GraphQLOperation(graphql[0], None, (graphql[1],)),) if graphql else None,  # type: ignore[arg-type]
        tool=tool, body_params=body_params(ctype, body),
    )
