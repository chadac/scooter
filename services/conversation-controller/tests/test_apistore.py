"""The API's queries, on a real Postgres with the real migrations."""

from conversation_controller.apistore import ApiStore, Connection

from .test_loop_rows import _sql, pg  # noqa: F401  (fixture)


def _conv(dsn, conv_id, title="t", parent=None, visibility="shared", sandbox_ref=None, origin=None):
    _sql(dsn, "INSERT INTO conversations (id, thread_id, title, created_at, last_activity_at, parent_id, visibility,"
              " sandbox_ref, origin, owner) VALUES (%s, %s, %s, 0, 0, %s, %s, %s, %s, %s)",
         conv_id, conv_id, title, parent, visibility, sandbox_ref, origin, "priya")


def test_a_conversation_by_id_carries_its_roots_visibility(pg):
    _conv(pg, "root", visibility="private")
    _conv(pg, "sub", title="Subagent", parent="root", visibility="shared")
    store = ApiStore(Connection(pg))
    assert store.conversation("sub") == {"id": "sub", "title": "Subagent", "visibility": "private"}


def test_a_conversation_by_workspace_key(pg):
    _conv(pg, "c1", title="Checkout", sandbox_ref="conv-abc", origin="slack")
    _conv(pg, "c1-sub", parent="c1", sandbox_ref="conv-abc")
    store = ApiStore(Connection(pg))
    assert store.conversation("abc") == {"id": "c1", "title": "Checkout", "visibility": "shared", "origin": "slack"}


def test_an_ambiguous_or_unknown_key_names_no_conversation(pg):
    _conv(pg, "c1", sandbox_ref="conv-abc")
    _conv(pg, "c2", sandbox_ref="conv-abc")
    store = ApiStore(Connection(pg))
    assert store.conversation("abc") is None
    assert store.conversation("nope") is None


def test_publish_appends_once_per_dedupe_key(pg):
    store = ApiStore(Connection(pg))
    event = {
        "topic": "broker.approval.answered", "source": "broker", "resource": "broker:c1", "conversation_id": "c1",
        "linked": ["c1"], "title": "Approved.", "body": "", "data": {"requestId": "r1"},
        "dedupe_key": "approval-answered:k8s:r1", "created_at": 5,
    }
    store.publish(event)
    store.publish(event)
    assert _sql(pg, "SELECT topic, conversation_id, linked, data FROM event_queue") == [
        ("broker.approval.answered", "c1", ["c1"], {"requestId": "r1"}),
    ]
