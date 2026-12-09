"""A signature the broker appends to GitHub comments the agent posts.

The agent often posts as its user (a PAT or user token), so on the forge its comments
look like the user's own. With SCOOTER_COMMENT_SIGNATURE set (e.g. "— ScooterBot"),
the forge proxy and the github_comment tool append it as a last line to each comment,
review and reply body, so readers and pollers can tell the two apart. Unset: nothing
changes.
"""

from __future__ import annotations

import json
import os
import re

from .parse import parse_graphql

# REST endpoints whose JSON `body` becomes a comment (POST creates, PATCH/PUT edit),
# matched on the path after any API prefix such as GHES's /api/v3.
_REST = re.compile(
    r"/repos/[^/]+/[^/]+/(?:"
    r"issues/\d+/comments|issues/comments/\d+"
    r"|pulls/\d+/comments(?:/\d+/replies)?|pulls/comments/\d+"
    r"|pulls/\d+/reviews(?:/\d+(?:/events)?)?"
    r"|commits/[0-9a-f]+/comments|comments/\d+"
    r")$"
)
# GraphQL mutations whose `input.body` becomes a comment.
_MUTATIONS = frozenset({
    "addComment", "updateIssueComment",
    "addPullRequestReview", "submitPullRequestReview", "updatePullRequestReview",
    "addPullRequestReviewComment", "updatePullRequestReviewComment",
    "addPullRequestReviewThread", "addPullRequestReviewThreadReply",
})


def signature() -> str:
    return os.environ.get("SCOOTER_COMMENT_SIGNATURE", "").strip()


def sign(body: str, sig: str | None = None) -> str:
    """The body with the signature as its last line, added once; an empty body stays empty."""
    sig = signature() if sig is None else sig
    if not sig or not body or is_signed(body, sig):
        return body
    return f"{body.rstrip()}\n\n{sig}"


def is_signed(body: str, sig: str | None = None) -> bool:
    """Whether the body already ends with the signature."""
    sig = signature() if sig is None else sig
    return bool(sig) and body.rstrip().endswith(sig)


def wants_rest(method: str, path: str) -> bool:
    return bool(signature()) and method in ("POST", "PATCH", "PUT") and _REST.search(path) is not None


def _posts_comment(ops) -> bool:
    return any(op.type == "mutation" and _MUTATIONS.intersection(op.fields) for op in ops or ())


def wants_graphql(ops) -> bool:
    """Whether a parsed GraphQL request has a mutation that posts a comment."""
    return bool(signature()) and _posts_comment(ops)


def sign_rest_body(raw: bytes) -> bytes | None:
    """The JSON body with `body` signed, or None to forward the original."""
    try:
        payload = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(payload, dict) or not isinstance(payload.get("body"), str):
        return None
    signed = sign(payload["body"])
    if signed == payload["body"]:
        return None
    payload["body"] = signed
    return json.dumps(payload).encode()


def sign_graphql_body(raw: bytes) -> bytes | None:
    """The GraphQL request with `variables.input.body` signed on each comment mutation, or None to forward the original.

    gh and most clients pass the body as a variable; a body inlined in the query text is
    left alone rather than rewriting GraphQL source. In a batch, only the items that are
    themselves comment mutations are signed.
    """
    try:
        payload = json.loads(raw)
    except ValueError:
        return None
    changed = False
    for item in payload if isinstance(payload, list) else [payload]:
        if not isinstance(item, dict) or not isinstance(item.get("query"), str):
            continue
        inp = (item.get("variables") or {}).get("input")
        if not isinstance(inp, dict) or not isinstance(inp.get("body"), str):
            continue
        try:
            ops = parse_graphql(item["query"])
        except ValueError:
            continue
        if _posts_comment(ops):
            signed = sign(inp["body"])
            if signed != inp["body"]:
                inp["body"], changed = signed, True
    return json.dumps(payload).encode() if changed else None
