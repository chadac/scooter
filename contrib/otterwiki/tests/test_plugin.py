"""The scooter-api plugin against a real Otter Wiki app."""

from __future__ import annotations

import importlib
import os
import subprocess
import sys
from pathlib import Path

import pytest

PLUGIN_DIR = Path(__file__).resolve().parents[1] / "otterwiki_plugin"
EDITOR = {"x-forwarded-user": "chad", "x-forwarded-email": "chad@example.com"}
READER = {"x-forwarded-user": "dana", "x-forwarded-email": "dana@example.com"}
API = {"X-Scooter-Api": "1"}


@pytest.fixture(scope="module")
def client(tmp_path_factory):
    pytest.importorskip("otterwiki")
    repo = tmp_path_factory.mktemp("repo")
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    os.environ.update(
        REPOSITORY=str(repo),
        SQLALCHEMY_DATABASE_URI="sqlite:///:memory:",
        SECRET_KEY="test-secret-key-0123456789",
        AUTH_METHOD="PROXY_HEADER",
        AUTH_HEADERS_USERNAME="x-forwarded-user",
        AUTH_HEADERS_EMAIL="x-forwarded-email",
        AUTH_HEADERS_PERMISSIONS="x-forwarded-email",
        AUTH_ROLES_READ="chad@example.com dana@example.com",
        AUTH_ROLES_WRITE="chad@example.com",
        AUTH_ROLES_UPLOAD="chad@example.com",
        AUTH_ROLES_ADMIN="chad@example.com",
        RETAIN_PAGE_NAME_CASE="True",
    )
    # Mirrors the deployment: plugin and dist-info on sys.path.
    sys.path.insert(0, str(PLUGIN_DIR))
    importlib.invalidate_caches()
    from otterwiki.server import app

    app.config["TESTING"] = True
    return app.test_client()


def write(client, page, content, base=None, headers=EDITOR):
    payload = {"content": content, "message": f"write {page}"}
    if base is not None:
        payload["base_revision"] = base
    return client.put(f"/-/api/v1/pages/{page}", json=payload, headers={**headers, **API})


def test_plugin_loaded(client):
    r = client.get("/-/api/v1/whoami", headers=EDITOR)
    assert r.status_code == 200, r.data
    assert r.json["permissions"] == ["ADMIN", "READ", "UPLOAD", "WRITE"]


def test_anonymous_refused(client):
    assert client.get("/-/api/v1/pages").status_code == 401


def test_create_read_and_author(client):
    r = write(client, "Designs/Wiki", "# Wiki\n\nhello otter world\n")
    assert r.status_code == 200, r.data
    got = client.get("/-/api/v1/pages/Designs/Wiki", headers=READER).json
    assert got["content"] == "# Wiki\n\nhello otter world\n"
    assert got["revision"] == r.json["revision"]
    hist = client.get("/-/api/v1/pages/Designs/Wiki/history", headers=READER).json["history"]
    assert hist[0]["author"] == "chad" and hist[0]["email"] == "chad@example.com"


def test_stale_base_conflicts(client):
    first = write(client, "Notes", "one\n").json["revision"]
    second = write(client, "Notes", "two\n", base=first)
    assert second.status_code == 200
    stale = write(client, "Notes", "three\n", base=first)
    assert stale.status_code == 409
    assert write(client, "Notes", "again\n").status_code == 409  # exists, no base


def test_reader_cannot_write(client):
    assert write(client, "Nope", "x\n", headers=READER).status_code == 403


def test_write_needs_api_header(client):
    r = client.put("/-/api/v1/pages/Csrf", json={"content": "x"}, headers=EDITOR)
    assert r.status_code == 400


def test_search_all_words(client):
    write(client, "Other", "otter only\n")
    results = client.get("/-/api/v1/search?q=otter+world", headers=READER).json["results"]
    assert [r["page"] for r in results] == ["Designs/Wiki"]


def test_list_rename_delete_changes(client):
    write(client, "Tmp/Page", "tmp\n")
    pages = {p["page"] for p in client.get("/-/api/v1/pages?prefix=Tmp", headers=READER).json["pages"]}
    assert pages == {"Tmp/Page"}
    r = client.post("/-/api/v1/pages/Tmp/Page/rename", json={"new_page": "Tmp/Moved"}, headers={**EDITOR, **API})
    assert r.status_code == 200, r.data
    assert client.get("/-/api/v1/pages/Tmp/Page", headers=READER).status_code == 404
    r = client.delete("/-/api/v1/pages/Tmp/Moved", json={}, headers={**EDITOR, **API})
    assert r.status_code == 200
    assert client.get("/-/api/v1/pages/Tmp/Moved", headers=READER).status_code == 404
    changes = client.get("/-/api/v1/changes?limit=2", headers=READER).json["changes"]
    assert len(changes) == 2


def test_attachment(client):
    r = client.put(
        "/-/api/v1/pages/Designs/Wiki/attachments/a.png",
        data=b"\x89PNG", headers={**EDITOR, **API},
    )
    assert r.status_code == 200, r.data
    assert r.json["attachment"] == "Designs/Wiki/a.png"
