"""Cards a broker raises or withdraws become queued events for the owning host."""

from __future__ import annotations

import threading

import pytest

from conversation_controller import api
from conversation_controller.approvals import ApiError
from conversation_controller.cards import RAISED_TOPIC, WITHDRAWN_TOPIC, Cards

from .test_approvals import FakeStore, call

CARD = {"request_id": "r1", "message": "Read prod logs?", "options": [{"optionId": "approve", "name": "Approve", "kind": "allow_once"}]}


def test_a_raise_queues_the_card_for_the_conversation():
    store = FakeStore()
    assert Cards(store, lambda: 7).raise_card("c1", "aws", {**CARD, "summary": "Debugging."}) == "c1"
    (ev,) = store.published
    assert ev["topic"] == RAISED_TOPIC and ev["linked"] == ["c1"] and ev["created_at"] == 7
    assert ev["data"] == {**CARD, "summary": "Debugging.", "contrib": "aws"}
    assert ev["dedupe_key"] == f"{RAISED_TOPIC}:aws:r1"


def test_a_withdrawal_queues_its_own_event():
    store = FakeStore()
    Cards(store, lambda: 7).withdraw("c1", "aws", "r1")
    assert [(e["topic"], e["data"]) for e in store.published] == [(WITHDRAWN_TOPIC, {"contrib": "aws", "request_id": "r1"})]


def test_an_unknown_conversation_or_a_card_without_an_id_queues_nothing():
    store = FakeStore()
    cards = Cards(store, lambda: 7)
    with pytest.raises(ApiError) as err:
        cards.raise_card("gone", "aws", CARD)
    assert err.value.status == 404
    with pytest.raises(ApiError) as err:
        cards.raise_card("c1", "aws", {"message": "no id"})
    assert err.value.status == 400
    assert not store.published


@pytest.fixture
def server():
    store = FakeStore()
    router = api.CallerAuth(lambda t: "router" if t == "tok" else "", {"router"})
    services = api.CallerAuth(lambda t: "broker" if t == "svc" else "", {"broker"})
    stop = threading.Event()
    srv = api.serve(0, router, None, stop, Cards(store, lambda: 7), services)
    yield f"http://127.0.0.1:{srv.server_address[1]}", store
    stop.set()


BROKER = {api.CALLER_TOKEN_HEADER: "tok", "Authorization": "Bearer svc"}


def test_http_raises_and_withdraws_for_a_service(server):
    base, store = server
    assert call(base, "POST", "/conversations/c1/approvals/aws", CARD, BROKER) == (202, {"ok": True})
    assert call(base, "DELETE", "/conversations/c1/approvals/aws/r1", None, BROKER) == (202, {"ok": True})
    assert [e["topic"] for e in store.published] == [RAISED_TOPIC, WITHDRAWN_TOPIC]


def test_http_refuses_a_user_or_a_caller_other_than_the_router(server):
    base, store = server
    user = {api.CALLER_TOKEN_HEADER: "tok", api.USER_HEADER: "boss"}
    assert call(base, "POST", "/conversations/c1/approvals/aws", CARD, user)[0] == 403
    assert call(base, "POST", "/conversations/c1/approvals/aws", CARD, {**BROKER, "Authorization": "Bearer user"})[0] == 403
    assert call(base, "DELETE", "/conversations/c1/approvals/aws/r1", None, {**BROKER, api.CALLER_TOKEN_HEADER: "x"})[0] == 401
    assert not store.published


def test_http_404s_an_unknown_conversation(server):
    base, _ = server
    assert call(base, "POST", "/conversations/gone/approvals/aws", CARD, BROKER)[0] == 404
