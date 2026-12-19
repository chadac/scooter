"""Webhook endpoint routing and handler behavior through FastAPI's TestClient, with external calls mocked."""

from unittest.mock import AsyncMock, patch, MagicMock

import pytest
from fastapi.testclient import TestClient

from webhooks.app import app


@pytest.fixture
def client():
    """A test client with a mocked DB."""
    with patch("webhooks.app.db") as mock_db:
        mock_db.init_db = AsyncMock()
        mock_db.close_db = AsyncMock()
        with TestClient(app) as c:
            yield c


# ---------------------------------------------------------------------------
# Health check
# ---------------------------------------------------------------------------


def test_health_endpoint(client):
    """Health check returns ok."""
    resp = client.get("/health")
    assert resp.status_code == 200
    assert resp.json() == {"status": "ok"}


