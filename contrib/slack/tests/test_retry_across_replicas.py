"""A Slack retry that lands on another replica must not prompt the agent again.

Each replica is a separate process sharing nothing but the database, as the
webhooks Deployment's replicas do, so only a durable dedupe can catch the retry.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from sqlalchemy import create_engine
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.compiler import compiles

from scooter_schema.webhooks import Base, ConversationMap, PendingMessages, ProcessedEvents, ResourceLinks

REPLICA = Path(__file__).with_name("replica.py")


# user_identity's expression index has no SQLite form.
TABLES = [t.__table__ for t in (ProcessedEvents, ConversationMap, PendingMessages, ResourceLinks)]


@compiles(JSONB, "sqlite")
def _jsonb_as_json_on_sqlite(type_, compiler, **kw):  # pragma: no cover - DDL shim
    return "JSON"


@pytest.fixture
def db_path(tmp_path: Path) -> str:
    path = tmp_path / "webhooks.db"
    engine = create_engine(f"sqlite:///{path}")
    Base.metadata.create_all(engine, tables=TABLES)
    engine.dispose()
    return str(path)


def _envelope(event_id: str, ts: str = "1720368000.100200") -> dict:
    return {
        "type": "event_callback",
        "event_id": event_id,
        "event": {
            "type": "app_mention", "user": "U1", "channel": "C1",
            "text": "<@UBOT> please review the PR", "ts": ts, "thread_ts": ts,
        },
    }


def _replica(db_path: str, envelope: dict) -> subprocess.Popen:
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(sys.path)}
    return subprocess.Popen(
        [sys.executable, str(REPLICA), db_path, json.dumps(envelope)],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env,
    )


def _prompts(proc: subprocess.Popen) -> list[str]:
    out, err = proc.communicate(timeout=60)
    assert proc.returncode == 0, err
    return json.loads(out.strip().splitlines()[-1])


def test_retry_on_the_other_replica_prompts_once(db_path):
    first = _prompts(_replica(db_path, _envelope("Ev1")))
    retry = _prompts(_replica(db_path, _envelope("Ev1")))
    assert (len(first), len(retry)) == (1, 0)


def test_simultaneous_deliveries_on_two_replicas_prompt_once(db_path):
    procs = [_replica(db_path, _envelope("Ev1")) for _ in range(2)]
    assert sum(len(_prompts(p)) for p in procs) == 1


def test_distinct_events_on_two_replicas_each_prompt(db_path):
    a = _prompts(_replica(db_path, _envelope("Ev1", ts="1.1")))
    b = _prompts(_replica(db_path, _envelope("Ev2", ts="2.2")))
    assert (len(a), len(b)) == (1, 1)
