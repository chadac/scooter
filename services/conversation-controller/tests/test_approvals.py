"""The Needs attention API: list, decide, and tell the conversation."""

from __future__ import annotations

import json
import threading
import urllib.request
from urllib.error import HTTPError

import pytest

from conversation_controller import api
from conversation_controller.approvals import ANSWERED_TOPIC, ApiError, Approvals, Approver, Contrib, parse_contribs

BOSS = Approver(id="boss", email="boss@example.com", assertion="signed")


def row(**over):
    return {
        "request_id": "r1", "message": "Read prod logs?", "kind": "permissions.ask", "data": {}, "conversation_id": "c1",
        "owner": "priya", "created_at": 2000, "expires_at": None, "summary": "Debugging checkout 502s.", "mine": False,
        "can_decide": True, **over,
    }


class FakeBroker:
    def __init__(self, rows, answer=(200, json.dumps({"agent_message": "Approved.\nYou may read prod logs."}))):
        self.rows, self.answer, self.calls = rows, answer, []

    def post(self, path, approver, result=None):
        self.calls.append((path, approver.id, result))
        if path.endswith("/inbox"):
            if isinstance(self.rows, Exception):
                raise self.rows
            return 200, json.dumps({"requests": self.rows})
        return self.answer


class FakeStore:
    def __init__(self):
        self.published = []

    def conversation(self, key):
        return {"id": "c1", "title": "Checkout 502s", "visibility": "private"} if key == "c1" else None

    def person(self, user_id):
        return {"name": "Priya Patel"} if user_id == "priya" else None

    def publish(self, event):
        self.published.append(event)


def make(rows, **broker_kw):
    broker, store = FakeBroker(rows, **broker_kw), FakeStore()
    contribs = {"permissions": Contrib("/permissions/approvals", "/permissions/approvals/inbox"), "aws": Contrib("/aws")}
    return Approvals(contribs, broker, store, lambda: 5000), broker, store


def test_lists_each_contribs_requests_with_their_conversation():
    approvals, broker, _ = make([row()])
    assert approvals.inbox(BOSS) == {
        "unavailable": [],
        "requests": [{
            "contrib": "permissions", "requestId": "r1", "message": "Read prod logs?", "kind": "permissions.ask", "data": {},
            "owner": "priya", "ownerName": "Priya Patel", "createdAt": 2000, "expiresAt": None,
            "summary": "Debugging checkout 502s.", "mine": False, "canDecide": True,
            "conversation": {"id": "c1", "title": "Checkout 502s", "visibility": "private"},
        }],
    }
    assert broker.calls == [("/permissions/approvals/inbox", "boss", None)]


def test_says_which_contribs_it_could_not_read():
    approvals, _, _ = make(RuntimeError("down"))
    assert approvals.inbox(BOSS) == {"requests": [], "unavailable": ["permissions"]}


def test_an_answer_goes_to_the_broker_then_the_event_queue():
    approvals, broker, store = make([row()])
    approvals.answer(BOSS, "permissions", "r1", "deny", None)
    assert broker.calls[-1] == ("/permissions/approvals/r1/deny", "boss", None)
    assert store.published == [{
        "topic": ANSWERED_TOPIC, "source": "broker", "resource": "broker:c1", "conversation_id": "c1", "linked": ["c1"],
        "title": "Approved.", "body": "You may read prod logs.",
        "data": {"contrib": "permissions", "requestId": "r1", "optionId": "deny"},
        "dedupe_key": "approval-answered:permissions:r1", "created_at": 5000,
    }]


def test_refuses_even_a_deny_from_someone_who_may_not_decide_it():
    approvals, broker, store = make([row(mine=True, can_decide=False)])
    with pytest.raises(ApiError) as err:
        approvals.answer(BOSS, "permissions", "r1", "deny", None)
    assert err.value.status == 403
    assert len(broker.calls) == 1 and not store.published


def test_404s_a_request_no_longer_in_the_inbox():
    approvals, _, store = make([])
    with pytest.raises(ApiError) as err:
        approvals.answer(BOSS, "permissions", "r1", "approve", None)
    assert err.value.status == 404 and not store.published


def test_a_broker_refusal_publishes_nothing():
    approvals, _, store = make([row()], answer=(500, json.dumps({"detail": {"errors": ["no role"]}})))
    with pytest.raises(ApiError) as err:
        approvals.answer(BOSS, "permissions", "r1", "approve", None)
    assert err.value.status == 502 and "no role" in str(err.value)
    assert not store.published


def test_parse_contribs_reads_the_agent_hosts_json():
    raw = json.dumps({"k8s": {"brokerPrefix": "/k8s/approvals", "inboxPath": "/k8s/approvals/inbox"}, "aws": {"brokerPrefix": "/aws"}})
    assert parse_contribs(raw) == {"k8s": Contrib("/k8s/approvals", "/k8s/approvals/inbox"), "aws": Contrib("/aws", None)}
    assert parse_contribs("not json") == {}


def test_caller_auth_admits_only_allowlisted_accounts_and_caches():
    reviews = []

    def review(token):
        reviews.append(token)
        return {"good": "system:serviceaccount:ns:conversation-router", "other": "system:serviceaccount:ns:x"}.get(token, "")

    auth = api.CallerAuth(review, {"system:serviceaccount:ns:conversation-router"})
    assert auth.caller("good") == "system:serviceaccount:ns:conversation-router"
    assert auth.caller("good") == "system:serviceaccount:ns:conversation-router"
    assert auth.caller("other") is None
    assert auth.caller("bad") is None
    assert auth.caller(None) is None
    assert reviews == ["good", "other", "bad"]


@pytest.fixture
def server():
    approvals, broker, store = make([row()])
    auth = api.CallerAuth(lambda t: "router" if t == "tok" else "", {"router"})
    stop = threading.Event()
    srv = api.serve(0, auth, approvals, stop)
    yield f"http://127.0.0.1:{srv.server_address[1]}", broker, store
    stop.set()


def call(base, method, path, body=None, headers=None):
    req = urllib.request.Request(base + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json", **(headers or {})})
    try:
        with urllib.request.urlopen(req) as res:
            return res.status, json.loads(res.read())
    except HTTPError as err:
        return err.code, json.loads(err.read())


ROUTER = {api.CALLER_TOKEN_HEADER: "tok", api.USER_HEADER: "boss", api.ASSERTION_HEADER: "signed"}


def test_http_lists_and_answers(server):
    base, broker, store = server
    status, body = call(base, "GET", "/approval-inbox", headers=ROUTER)
    assert status == 200 and [r["requestId"] for r in body["requests"]] == ["r1"]
    status, body = call(base, "POST", "/approval-inbox/permissions/r1", {"optionId": "approve"}, ROUTER)
    assert (status, body) == (200, {"answered": True})
    assert broker.calls[-1] == ("/permissions/approvals/r1/approve", "boss", None)
    assert len(store.published) == 1


def test_http_refuses_callers_other_than_the_router(server):
    base, _, _ = server
    status, _ = call(base, "GET", "/approval-inbox", headers={**ROUTER, api.CALLER_TOKEN_HEADER: "nope"})
    assert status == 401


def test_http_is_closed_to_anonymous_users(server):
    base, _, store = server
    anon = {api.CALLER_TOKEN_HEADER: "tok"}
    assert call(base, "GET", "/approval-inbox", headers=anon)[0] == 403
    assert call(base, "POST", "/approval-inbox/permissions/r1", {"optionId": "approve"}, anon)[0] == 403
    assert not store.published


def test_http_needs_an_option(server):
    base, _, _ = server
    assert call(base, "POST", "/approval-inbox/permissions/r1", {}, ROUTER)[0] == 400


def test_dev_mode_admits_a_tokenless_router_and_lists_nothing_without_a_broker():
    stop = threading.Event()
    srv = api.serve(0, api.AdmitAll(), None, stop)
    try:
        base = f"http://127.0.0.1:{srv.server_address[1]}"
        assert call(base, "GET", "/approval-inbox", headers={api.USER_HEADER: "boss"}) == (200, {"requests": [], "unavailable": []})
    finally:
        stop.set()
