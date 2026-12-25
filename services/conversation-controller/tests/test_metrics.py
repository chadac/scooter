"""/healthz is the liveness signal: it fails once the conversations rows stay unreadable."""

import threading
import urllib.error
import urllib.request

import pytest

from conversation_controller import metrics


@pytest.fixture
def serve():
    stop = threading.Event()

    def _serve(unreadable_s: float, limit_s: float) -> str:
        httpd = metrics.serve(0, stop, lambda: unreadable_s, limit_s)
        assert httpd is not None
        return f"http://127.0.0.1:{httpd.server_address[1]}"

    yield _serve
    stop.set()


def _status(url: str) -> int:
    try:
        with urllib.request.urlopen(url, timeout=5) as resp:
            return resp.status
    except urllib.error.HTTPError as err:
        return err.code


def test_healthz_is_ok_while_the_database_answers(serve):
    assert _status(serve(0.0, 600.0) + "/healthz") == 200


def test_healthz_is_ok_during_a_short_outage(serve):
    assert _status(serve(599.0, 600.0) + "/healthz") == 200


def test_healthz_fails_once_the_outage_passes_the_limit(serve):
    assert _status(serve(601.0, 600.0) + "/healthz") == 503


def test_a_zero_limit_disables_the_check(serve):
    assert _status(serve(86400.0, 0.0) + "/healthz") == 200


def test_the_outage_is_exported_as_a_gauge(serve):
    with urllib.request.urlopen(serve(42.0, 600.0) + "/metrics", timeout=5) as resp:
        body = resp.read().decode()
    assert "scooter_controller_db_unreadable_seconds 42.0" in body
