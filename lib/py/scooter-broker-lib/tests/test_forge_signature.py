import json

import pytest
from scooter_broker_lib.forge import signature
from scooter_broker_lib.forge.parse import parse_graphql_body

SIG = "— ExampleBot"
_ADD_REVIEW = "mutation($input: AddPullRequestReviewInput!) { addPullRequestReview(input: $input) { pullRequestReview { id } } }"
_CREATE_PR = "mutation($input: CreatePullRequestInput!) { createPullRequest(input: $input) { pullRequest { url } } }"


@pytest.fixture(autouse=True)
def _sig(monkeypatch):
    monkeypatch.setenv("SCOOTER_COMMENT_SIGNATURE", SIG)


def test_sign_appends_once_and_leaves_empty_bodies():
    assert signature.sign("hi") == f"hi\n\n{SIG}"
    assert signature.sign(f"hi\n\n{SIG}\n") == f"hi\n\n{SIG}\n"
    assert signature.sign("") == ""


def test_resigning_a_signed_body_does_not_stack():
    once = signature.sign("edited text")
    assert signature.sign(once) == once
    assert json.loads(signature.sign_rest_body(json.dumps({"body": "x"}).encode()))["body"].count(SIG) == 1
    assert signature.sign_rest_body(json.dumps({"body": once}).encode()) is None


def test_a_mention_of_the_name_mid_comment_still_gets_signed():
    assert signature.sign(f"{SIG} please fix").endswith(f"\n\n{SIG}")


def test_unset_disables_everything(monkeypatch):
    monkeypatch.delenv("SCOOTER_COMMENT_SIGNATURE")
    assert signature.sign("hi") == "hi"
    assert not signature.wants_rest("POST", "/repos/o/r/issues/1/comments")
    q = json.dumps({"query": _ADD_REVIEW, "variables": {"input": {"body": "x"}}}).encode()
    assert not signature.wants_graphql(parse_graphql_body(q))
    assert signature.sign_graphql_body(q) is None


@pytest.mark.parametrize("method,path,want", [
    ("POST", "/api/v3/repos/o/r/issues/1/comments", True),
    ("PATCH", "/repos/o/r/issues/comments/9", True),
    ("POST", "/repos/o/r/pulls/1/comments", True),
    ("POST", "/repos/o/r/pulls/1/comments/5/replies", True),
    ("PATCH", "/repos/o/r/pulls/comments/5", True),
    ("POST", "/repos/o/r/pulls/1/reviews", True),
    ("PUT", "/repos/o/r/pulls/1/reviews/3", True),
    ("POST", "/repos/o/r/pulls/1/reviews/3/events", True),
    ("POST", "/repos/o/r/commits/abc123/comments", True),
    ("PATCH", "/repos/o/r/comments/4", True),
    ("GET", "/repos/o/r/issues/1/comments", False),
    ("DELETE", "/repos/o/r/issues/comments/9", False),
    ("POST", "/repos/o/r/pulls", False),
    ("POST", "/repos/o/r/issues", False),
    ("PATCH", "/repos/o/r/pulls/1", False),
])
def test_rest_paths(method, path, want):
    assert signature.wants_rest(method, path) is want


def test_rest_body_keeps_other_fields_and_skips_non_json():
    out = json.loads(signature.sign_rest_body(b'{"body": "x", "event": "COMMENT"}'))
    assert out == {"body": f"x\n\n{SIG}", "event": "COMMENT"}
    assert signature.sign_rest_body(b"not json") is None
    assert signature.sign_rest_body(b'{"event": "APPROVE"}') is None
    assert signature.sign_rest_body(b'{"body": "", "event": "APPROVE"}') is None


def test_graphql_review_and_comment_mutations_are_signed_but_not_creates():
    raw = json.dumps({"query": _ADD_REVIEW, "variables": {"input": {"body": "lgtm", "event": "APPROVE"}}}).encode()
    assert signature.wants_graphql(parse_graphql_body(raw))
    assert json.loads(signature.sign_graphql_body(raw))["variables"]["input"]["body"] == f"lgtm\n\n{SIG}"
    create = json.dumps({"query": _CREATE_PR, "variables": {"input": {"body": "pr text"}}}).encode()
    assert not signature.wants_graphql(parse_graphql_body(create))
    assert signature.sign_graphql_body(create) is None


def test_a_batch_signs_only_its_comment_mutations():
    raw = json.dumps([
        {"query": _CREATE_PR, "variables": {"input": {"body": "pr text"}}},
        {"query": _ADD_REVIEW, "variables": {"input": {"body": "lgtm"}}},
    ]).encode()
    assert signature.wants_graphql(parse_graphql_body(raw))
    create, review = json.loads(signature.sign_graphql_body(raw))
    assert create["variables"]["input"]["body"] == "pr text"
    assert review["variables"]["input"]["body"] == f"lgtm\n\n{SIG}"
