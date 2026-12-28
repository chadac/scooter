"""The API's database access, apart from the reconcile loop's connection."""

from __future__ import annotations

import json
import logging
import os
import threading

from .rows import CONNECT_OPTIONS

logger = logging.getLogger(__name__)
_C = {"component": "apistore"}

# Matches the agent-host's workspace names (conv-<key>).
_WORKSPACE_PREFIX = "conv-"


def _connect(dsn: str):
    import psycopg

    return psycopg.connect(dsn, autocommit=True, connect_timeout=5, options=CONNECT_OPTIONS)


class Connection:
    """One lazily-opened connection, reopened after a failure."""

    def __init__(self, dsn: str, connect=_connect) -> None:
        self._dsn, self._connect, self._conn = dsn, connect, None
        self._lock = threading.Lock()

    def query(self, sql: str, params: tuple) -> list[tuple]:
        with self._lock:
            try:
                if self._conn is None:
                    self._conn = self._connect(self._dsn)
                with self._conn.cursor() as cur:
                    cur.execute(sql, params)
                    return cur.fetchall() if cur.description else []
            except Exception:
                conn, self._conn = self._conn, None
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:  # noqa: BLE001
                        pass
                raise


_CONVERSATION_SQL = (
    "SELECT id, title, origin FROM conversations "
    "WHERE id = %s OR (sandbox_ref = %s AND parent_id IS NULL) "
    "ORDER BY (id = %s) DESC LIMIT 2"
)

# A subagent is as private as its root.
_ROOT_VISIBILITY_SQL = (
    "WITH RECURSIVE chain AS ("
    " SELECT id, parent_id, visibility, 0 AS depth FROM conversations WHERE id = %s"
    " UNION ALL SELECT c.id, c.parent_id, c.visibility, chain.depth + 1"
    " FROM conversations c JOIN chain ON c.id = chain.parent_id WHERE chain.depth < 32"
    ") SELECT visibility FROM chain WHERE parent_id IS NULL LIMIT 1"
)

_PUBLISH_SQL = (
    "INSERT INTO event_queue (topic, source, resource, scopes, conversation_id, linked, title, body, data, dedupe_key, created_at) "
    "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s, %s) ON CONFLICT DO NOTHING"
)


class ApiStore:
    def __init__(self, agent_host: Connection, identities: Connection | None = None) -> None:
        self._db = agent_host
        self._identities = identities

    def conversation(self, key: str) -> dict | None:
        """Conversation by id or workspace key; None if unknown or ambiguous."""
        try:
            rows = self._db.query(_CONVERSATION_SQL, (key, _WORKSPACE_PREFIX + key, key))
            if not rows or (len(rows) > 1 and rows[0][0] != key):
                return None
            conv_id, title, origin = rows[0]
            root = self._db.query(_ROOT_VISIBILITY_SQL, (conv_id,))
        except Exception as err:  # noqa: BLE001
            logger.warning("conversation lookup failed", extra={**_C, "key": key, "error": str(err)})
            return None
        out = {"id": conv_id, "title": title, "visibility": root[0][0] if root else "private"}
        return out | ({"origin": origin} if origin else {})

    def person(self, user_id: str) -> dict | None:
        """A user's learned name and email, or None."""
        if self._identities is None:
            return None
        try:
            rows = self._identities.query("SELECT email, name FROM user_identity WHERE id = %s", (user_id,))
        except Exception as err:  # noqa: BLE001
            logger.warning("user identity lookup failed", extra={**_C, "error": str(err)})
            return None
        if not rows:
            return None
        email, name = rows[0]
        return {k: v for k, v in (("email", email), ("name", name)) if v}

    def publish(self, event: dict) -> None:
        """Append to the event queue; raises, never drops."""
        self._db.query(
            _PUBLISH_SQL,
            (
                event["topic"], event["source"], event["resource"], event.get("scopes", []),
                event.get("conversation_id"), event.get("linked", []), event["title"], event["body"],
                json.dumps(event.get("data", {})), event.get("dedupe_key"), event["created_at"],
            ),
        )


def identities_dsn_from_env() -> str | None:
    """The webhooks DB, home of user_identity; None omits owner names."""
    host = os.environ.get("WEBHOOKS_DB_HOST")
    if not host:
        return None
    parts = [
        f"host={host}",
        f"port={os.environ.get('WEBHOOKS_DB_PORT', '5432')}",
        f"dbname={os.environ.get('WEBHOOKS_DB_NAME', 'webhooks')}",
        f"user={os.environ.get('WEBHOOKS_DB_USER', 'conversation_controller')}",
    ]
    if password := os.environ.get("WEBHOOKS_DB_PASSWORD"):
        parts.append(f"password={password}")
    if sslmode := os.environ.get("WEBHOOKS_DB_SSLMODE"):
        parts.append(f"sslmode={sslmode}")
    return " ".join(parts)
