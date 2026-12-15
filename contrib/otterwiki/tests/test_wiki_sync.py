"""wiki-sync: what it publishes where, what comes back, and when it asks the agent."""

from __future__ import annotations

import itertools
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "sync"))

import wiki_sync as ws  # noqa: E402

CID = "0123abcd-conv"


class FakeWiki:
    """The plugin's page API, in memory, with its base_revision rule."""

    def __init__(self) -> None:
        self.pages: dict[str, dict] = {}
        self.attachments: dict[tuple[str, str], bytes] = {}
        self.refuse: int | None = None
        self.perms = ["READ", "UPLOAD", "WRITE"]
        self.puts = 0
        self._rev = itertools.count(1)

    def edit(self, page: str, content: str, message: str = "by hand") -> str:
        rev = f"{next(self._rev):040x}"
        hist = self.pages.get(page, {}).get("history", [])
        self.pages[page] = {"content": ws.normalize(content), "revision": rev, "history": [{"message": message}, *hist]}
        return rev

    def page(self, page: str) -> dict | None:
        p = self.pages.get(page)
        return p and {"page": page, "content": p["content"], "revision": p["revision"]}

    def permissions(self) -> list[str]:
        return self.perms

    def history(self, page: str) -> list[dict]:
        return self.pages[page]["history"]

    def put(self, page: str, content: str, base: str | None, message: str) -> dict:
        if self.refuse:
            raise ws.WikiError(self.refuse, "refused")
        self.puts += 1
        current = self.pages.get(page, {}).get("revision")
        if base != current:
            raise ws.WikiError(409, f"{page} changed")
        return {"page": page, "revision": self.edit(page, content, message)}

    def attach(self, page: str, name: str, data: bytes, message: str) -> None:
        assert "\n" not in message
        self.attachments[(page, name)] = data


@pytest.fixture
def env(tmp_path: Path):
    (tmp_path / "designs").mkdir()
    (tmp_path / "research" / "t").mkdir(parents=True)
    cfg = ws.Config(
        root=tmp_path, folders={"designs": "Designs", "research": "Research"}, broker_url="http://b",
        token_path="", conversation_id=CID, conversation_url=f"https://s/c/{CID}",
        self_url="", self_token_path="", quiet=30, pull_every=0,
    )
    wiki, notes, now = FakeWiki(), [], [1_000_000.0]
    sync = ws.Sync(cfg, wiki, notes.append, clock=lambda: now[0])
    return sync, wiki, notes, now, tmp_path


def write(root: Path, rel: str, text: str, mtime: float = 0) -> None:
    (root / rel).write_text(text)
    os.utime(root / rel, (mtime, mtime))


@pytest.mark.parametrize(("rel", "page"), [
    ("designs/x.md", "Designs/x"),
    ("designs/sub/y.md", "Designs/sub/y"),
    ("research/t/report.md", "Research/t"),
    ("research/t/notes.md", "Research/t/notes"),
    ("designs/x.txt", None),
    ("designs/.hidden.md", None),
    ("other/x.md", None),
])
def test_page_for(env, rel, page):
    sync = env[0]
    assert sync.page_for(rel) == page


def test_publishes_once_quiet_with_a_conversation_trailer(env):
    sync, wiki, _, now, root = env
    write(root, "designs/x.md", "# X\n", mtime=now[0] - 5)
    sync.tick()
    assert wiki.pages == {}
    now[0] += 30
    sync.tick()
    assert wiki.pages["Designs/x"]["content"] == "# X\n"
    assert f"Scooter-Conversation: https://s/c/{CID}" in wiki.history("Designs/x")[0]["message"]
    sync.tick()
    assert wiki.puts == 1


def test_flush_publishes_without_waiting(env):
    sync, wiki, _, now, root = env
    write(root, "designs/x.md", "# X\n", mtime=now[0])
    sync.tick(flush=True)
    assert "Designs/x" in wiki.pages


def test_links_and_images_work_in_the_wiki_and_come_back(env):
    sync, wiki, _, _, root = env
    (root / "designs" / "d.png").write_bytes(b"png")
    text = "![d](d.png) [b](b.md) [r](../research/t/report.md#s) [e](https://x.y/a.md) [n](missing.png)\n"
    write(root, "designs/x.md", text)
    write(root, "designs/b.md", "# B\n")
    sync.tick()
    assert wiki.pages["Designs/x"]["content"] == (
        "![d](/Designs/x/a/d.png) [b](/Designs/b) [r](/Research/t#s) [e](https://x.y/a.md) [n](missing.png)\n"
    )
    assert wiki.attachments[("Designs/x", "d.png")] == b"png"
    wiki.edit("Designs/x", wiki.pages["Designs/x"]["content"] + "more\n")
    sync.tick()
    assert (root / "designs" / "x.md").read_text() == text + "more\n"


def test_unchanged_attachment_is_not_reuploaded(env):
    sync, wiki, _, now, root = env
    (root / "designs" / "d.png").write_bytes(b"png")
    write(root, "designs/x.md", "![d](d.png)\n")
    sync.tick()
    wiki.attachments.clear()
    write(root, "designs/x.md", "![d](d.png)\nmore\n")
    sync.tick()
    assert wiki.attachments == {}


def test_wiki_edit_comes_back_when_the_file_is_unchanged(env):
    sync, wiki, notes, _, root = env
    write(root, "designs/x.md", "# X\n")
    sync.tick()
    wiki.edit("Designs/x", "# X\n\nfrom the wiki\n")
    sync.tick()
    assert (root / "designs" / "x.md").read_text() == "# X\n\nfrom the wiki\n"
    sync.tick()
    assert wiki.puts == 1 and notes == []


def test_both_changed_tells_the_agent_once_then_publishes_its_merge(env):
    sync, wiki, notes, now, root = env
    write(root, "designs/x.md", "# X\n")
    sync.tick()
    wiki.edit("Designs/x", "# X\n\nwiki\n")
    write(root, "designs/x.md", "# X\n\nlocal\n")
    sync.tick()
    sync.tick()
    assert len(notes) == 1 and "-wiki\n+local" in notes[0]
    assert wiki.pages["Designs/x"]["content"] == "# X\n\nwiki\n"
    assert (root / "designs" / "x.md").read_text() == "# X\n\nlocal\n"
    write(root, "designs/x.md", "# X\n\nwiki\nlocal\n")
    sync.tick()
    assert wiki.pages["Designs/x"]["content"] == "# X\n\nwiki\nlocal\n"
    assert "conflict" not in sync.state["files"]["designs/x.md"]


def test_reverting_a_conflict_takes_the_wiki_version(env):
    sync, wiki, notes, _, root = env
    write(root, "designs/x.md", "# X\n")
    sync.tick()
    wiki.edit("Designs/x", "# X\n\nwiki\n")
    write(root, "designs/x.md", "# X\n\nlocal\n")
    sync.tick()
    write(root, "designs/x.md", "# X\n")
    sync.tick()
    assert (root / "designs" / "x.md").read_text() == "# X\n\nwiki\n"


def test_someone_elses_page_gets_a_suffixed_name(env):
    sync, wiki, notes, _, root = env
    wiki.edit("Designs/x", "theirs\n")
    write(root, "designs/x.md", "mine\n")
    sync.tick()
    assert wiki.pages["Designs/x"]["content"] == "theirs\n"
    assert wiki.pages["Designs/x-0123abcd"]["content"] == "mine\n"
    assert len(notes) == 1 and "Designs/x-0123abcd" in notes[0]


def test_own_page_is_reclaimed_after_lost_state(env):
    sync, wiki, notes, _, root = env
    wiki.edit("Designs/x", "old\n", message=f"Created\n\nScooter-Conversation: https://s/c/{CID}")
    write(root, "designs/x.md", "new\n")
    sync.tick()
    assert wiki.pages["Designs/x"]["content"] == "new\n" and notes == []


def test_refused_writes_pause_sync_quietly(env):
    sync, wiki, notes, now, root = env
    wiki.refuse = 403
    write(root, "designs/x.md", "# X\n")
    sync.tick()
    wiki.refuse = None
    now[0] += 60
    sync.tick()
    assert wiki.pages == {} and notes == []
    now[0] += 300
    sync.tick()
    assert "Designs/x" in wiki.pages


def test_stays_off_for_an_owner_who_cannot_edit(env):
    sync, wiki, notes, now, root = env
    wiki.perms = ["READ"]
    write(root, "designs/x.md", "# X\n")
    sync.tick()
    now[0] += 60
    sync.tick()
    assert wiki.pages == {} and notes == []


def test_state_survives_a_restart(env):
    sync, wiki, notes, now, root = env
    write(root, "designs/x.md", "# X\n")
    sync.tick()
    again = ws.Sync(sync.cfg, wiki, notes.append, clock=lambda: now[0])
    again.tick()
    assert wiki.puts == 1


def test_deleting_the_file_leaves_the_page(env):
    sync, wiki, _, _, root = env
    write(root, "designs/x.md", "# X\n")
    sync.tick()
    (root / "designs" / "x.md").unlink()
    sync.tick()
    assert "Designs/x" in wiki.pages
