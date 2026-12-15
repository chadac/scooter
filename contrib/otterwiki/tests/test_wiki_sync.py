"""wiki-sync: what it publishes where, what it won't overwrite, and when it tells the agent."""

from __future__ import annotations

import itertools
import os
import shutil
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
    (tmp_path / "wiki" / "Designs").mkdir(parents=True)
    cfg = ws.Config(
        root=tmp_path, folder="wiki", broker_url="http://b", token_path="", conversation_id=CID,
        conversation_url=f"https://s/c/{CID}", self_url="", self_token_path="", quiet=30,
    )
    wiki, notes, now = FakeWiki(), [], [1_000_000.0]
    sync = ws.Sync(cfg, wiki, notes.append, clock=lambda: now[0])
    return sync, wiki, notes, now, tmp_path


def write(root: Path, rel: str, text: str, mtime: float = 0) -> None:
    (root / rel).parent.mkdir(parents=True, exist_ok=True)
    (root / rel).write_text(text)
    os.utime(root / rel, (mtime, mtime))


@pytest.mark.parametrize(("rel", "page"), [
    ("wiki/Home.md", "Home"),
    ("wiki/Designs/2026-12/Wiki sync.md", "Designs/2026-12/Wiki sync"),
    ("wiki/Designs/x.txt", None),
    ("wiki/Designs/.hidden.md", None),
    ("designs/x.md", None),
])
def test_page_for(env, rel, page):
    assert env[0].page_for(rel) == page


def test_publishes_once_quiet_with_a_conversation_trailer(env):
    sync, wiki, _, now, root = env
    write(root, "wiki/Designs/x.md", "# X\n", mtime=now[0] - 5)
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
    write(root, "wiki/Designs/x.md", "# X\n", mtime=now[0])
    sync.tick(flush=True)
    assert "Designs/x" in wiki.pages


def test_links_and_images_work_in_the_wiki(env):
    sync, wiki, _, _, root = env
    (root / "wiki" / "Designs" / "d.png").write_bytes(b"png")
    write(root, "wiki/Designs/b.md", "# B\n")
    write(root, "wiki/Research/t.md", "# T\n")
    write(root, "wiki/Designs/x.md", "![d](d.png) [b](b.md) [r](../Research/t.md#s) [e](https://x.y/a.md) [n](missing.png)\n")
    sync.tick()
    assert wiki.pages["Designs/x"]["content"] == (
        "![d](/Designs/x/a/d.png) [b](/Designs/b) [r](/Research/t#s) [e](https://x.y/a.md) [n](missing.png)\n"
    )
    assert wiki.attachments[("Designs/x", "d.png")] == b"png"


def test_unchanged_attachment_is_not_reuploaded(env):
    sync, wiki, _, _, root = env
    (root / "wiki" / "Designs" / "d.png").write_bytes(b"png")
    write(root, "wiki/Designs/x.md", "![d](d.png)\n")
    sync.tick()
    wiki.attachments.clear()
    write(root, "wiki/Designs/x.md", "![d](d.png)\nmore\n")
    sync.tick()
    assert wiki.attachments == {}


def test_own_edits_overwrite_and_wiki_edits_never_come_back(env):
    sync, wiki, notes, _, root = env
    write(root, "wiki/Designs/x.md", "# X\n")
    sync.tick()
    write(root, "wiki/Designs/x.md", "# X\nv2\n")
    sync.tick()
    assert wiki.pages["Designs/x"]["content"] == "# X\nv2\n"
    wiki.edit("Designs/x", "# X\nfrom the wiki\n")
    sync.tick()
    assert (root / "wiki/Designs/x.md").read_text() == "# X\nv2\n" and notes == []


def test_someone_elses_edit_is_not_overwritten_until_the_next_save(env):
    sync, wiki, notes, _, root = env
    write(root, "wiki/Designs/x.md", "# X\n")
    sync.tick()
    wiki.edit("Designs/x", "# X\n\nwiki\n")
    write(root, "wiki/Designs/x.md", "# X\n\nlocal\n")
    sync.tick()
    sync.tick()
    assert len(notes) == 1 and "-wiki\n+local" in notes[0]
    assert wiki.pages["Designs/x"]["content"] == "# X\n\nwiki\n"
    write(root, "wiki/Designs/x.md", "# X\n\nwiki\nlocal\n")
    sync.tick()
    assert wiki.pages["Designs/x"]["content"] == "# X\n\nwiki\nlocal\n"
    assert "conflict" not in sync.state["files"]["wiki/Designs/x.md"]


def test_existing_page_by_someone_else_is_not_overwritten(env):
    sync, wiki, notes, _, root = env
    wiki.edit("Designs/x", "theirs\n")
    write(root, "wiki/Designs/x.md", "mine\n")
    sync.tick()
    assert wiki.pages["Designs/x"]["content"] == "theirs\n"
    assert len(notes) == 1 and "Designs/x" in notes[0]


def test_existing_identical_page_is_adopted_quietly(env):
    sync, wiki, notes, _, root = env
    wiki.edit("Designs/x", "same\n")
    write(root, "wiki/Designs/x.md", "same\n")
    sync.tick()
    assert len(wiki.history("Designs/x")) == 1 and notes == []
    write(root, "wiki/Designs/x.md", "same\nmore\n")
    sync.tick()
    assert wiki.pages["Designs/x"]["content"] == "same\nmore\n"


def test_own_page_is_reclaimed_after_lost_state(env):
    sync, wiki, notes, _, root = env
    wiki.edit("Designs/x", "old\n", message=f"Created\n\nScooter-Conversation: https://s/c/{CID}")
    write(root, "wiki/Designs/x.md", "new\n")
    sync.tick()
    assert wiki.pages["Designs/x"]["content"] == "new\n" and notes == []


def test_page_deleted_in_the_wiki_is_created_again(env):
    sync, wiki, _, _, root = env
    write(root, "wiki/Designs/x.md", "# X\n")
    sync.tick()
    del wiki.pages["Designs/x"]
    write(root, "wiki/Designs/x.md", "# X\nv2\n")
    sync.tick()
    sync.tick()
    assert wiki.pages["Designs/x"]["content"] == "# X\nv2\n"


def test_refused_writes_pause_sync_quietly(env):
    sync, wiki, notes, now, root = env
    wiki.refuse = 403
    write(root, "wiki/Designs/x.md", "# X\n")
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
    write(root, "wiki/Designs/x.md", "# X\n")
    sync.tick()
    now[0] += 60
    sync.tick()
    assert wiki.pages == {} and notes == []


def test_state_survives_a_restart(env):
    sync, wiki, notes, now, root = env
    write(root, "wiki/Designs/x.md", "# X\n")
    sync.tick()
    again = ws.Sync(sync.cfg, wiki, notes.append, clock=lambda: now[0])
    again.tick()
    assert wiki.puts == 1


def test_deleting_the_file_leaves_the_page(env):
    sync, wiki, _, _, root = env
    write(root, "wiki/Designs/x.md", "# X\n")
    sync.tick()
    (root / "wiki/Designs/x.md").unlink()
    sync.tick()
    assert "Designs/x" in wiki.pages


def test_saving_the_last_published_text_after_a_conflict_goes_over_the_wiki(env):
    sync, wiki, notes, _, root = env
    write(root, "wiki/Designs/x.md", "# X\n")
    sync.tick()
    wiki.edit("Designs/x", "# X\n\nwiki\n")
    write(root, "wiki/Designs/x.md", "# X\n\nlocal\n")
    sync.tick()
    write(root, "wiki/Designs/x.md", "# X\n")
    sync.tick()
    assert wiki.pages["Designs/x"]["content"] == "# X\n" and len(notes) == 1


class FakeMirror:
    """The wiki's git repository: path -> (content, revision)."""

    def __init__(self, files: dict[str, tuple[bytes, str]]) -> None:
        self.files = files
        self.fetches = 0

    def fetch(self) -> None:
        self.fetches += 1

    def tree(self) -> dict[str, str]:
        return {path: path for path in self.files}

    def revision(self, path: str) -> str:
        return self.files[path][1]

    def blob(self, blob_id: str) -> bytes:
        return self.files[blob_id][0]


def test_pull_adds_pages_and_attachments(env):
    sync, _, _, _, root = env
    mirror = FakeMirror({"Home.md": (b"# Home\n", "r1"), "Home/a.png": (b"png", "r1")})
    report = sync.pull(mirror)
    assert report == ["added wiki/Home.md", "added wiki/Home/a.png"]
    assert (root / "wiki/Home.md").read_bytes() == b"# Home\n"
    assert (root / "wiki/Home/a.png").read_bytes() == b"png"
    assert sync.pull(mirror) == []


def test_pull_updates_unchanged_files_and_the_next_save_builds_on_it(env):
    sync, wiki, notes, _, root = env
    write(root, "wiki/Designs/x.md", "# X\n")
    sync.tick()
    rev = wiki.edit("Designs/x", "# X\n\nwiki\n")
    report = sync.pull(FakeMirror({"Designs/x.md": (b"# X\n\nwiki\n", rev)}))
    assert report == ["updated wiki/Designs/x.md"]
    assert (root / "wiki/Designs/x.md").read_text() == "# X\n\nwiki\n"
    sync.tick()
    assert wiki.puts == 1
    write(root, "wiki/Designs/x.md", "# X\n\nwiki\nlocal\n")
    sync.tick()
    assert wiki.pages["Designs/x"]["content"] == "# X\n\nwiki\nlocal\n" and notes == []


def test_pull_leaves_pages_the_wiki_has_not_changed_since_publishing(env):
    sync, wiki, _, _, root = env
    write(root, "wiki/Designs/b.md", "# B\n")
    write(root, "wiki/Designs/x.md", "[b](b.md)\n")
    sync.tick()
    page = wiki.pages["Designs/x"]
    assert sync.pull(FakeMirror({"Designs/x.md": (page["content"].encode(), page["revision"])})) == []
    assert (root / "wiki/Designs/x.md").read_text() == "[b](b.md)\n"


def test_pull_keeps_local_edits_and_shows_the_diff(env):
    sync, wiki, notes, _, root = env
    write(root, "wiki/Designs/x.md", "# X\n")
    sync.tick()
    rev = wiki.edit("Designs/x", "# X\n\nwiki\n")
    write(root, "wiki/Designs/x.md", "# X\n\nlocal\n")
    [line] = sync.pull(FakeMirror({"Designs/x.md": (b"# X\n\nwiki\n", rev)}))
    assert line.startswith("kept wiki/Designs/x.md") and "-wiki\n+local" in line
    assert (root / "wiki/Designs/x.md").read_text() == "# X\n\nlocal\n"
    sync.tick()
    assert wiki.pages["Designs/x"]["content"] == "# X\n\nwiki\n" and notes == []
    write(root, "wiki/Designs/x.md", "# X\n\nwiki\nlocal\n")
    sync.tick()
    assert wiki.pages["Designs/x"]["content"] == "# X\n\nwiki\nlocal\n"


def test_diff_writes_nothing_and_shows_updates(env):
    sync, wiki, _, _, root = env
    write(root, "wiki/Designs/x.md", "# X\n")
    sync.tick()
    rev = wiki.edit("Designs/x", "# X\n\nwiki\n")
    mirror = FakeMirror({"Designs/x.md": (b"# X\n\nwiki\n", rev), "Home.md": (b"home\n", "r1")})
    report = sync.pull(mirror, write=False)
    assert report[0].startswith("updated wiki/Designs/x.md") and "+wiki" in report[0]
    assert report[1] == "added wiki/Home.md"
    assert (root / "wiki/Designs/x.md").read_text() == "# X\n" and not (root / "wiki/Home.md").exists()
    assert len(sync.pull(mirror, write=False)) == 2


def test_pull_takes_only_the_folder_asked_for(env):
    sync, _, _, _, root = env
    mirror = FakeMirror({"Designs/x.md": (b"x\n", "r1"), "Designs.md": (b"d\n", "r1"), "Home.md": (b"h\n", "r1")})
    assert sync.pull(mirror, ["Designs/"]) == ["added wiki/Designs.md", "added wiki/Designs/x.md"]
    assert sync.pull(mirror, ["Home"]) == ["added wiki/Home.md"]


@pytest.mark.skipif(shutil.which("git") is None, reason="needs git")
def test_mirror_reads_a_real_git_repository(env, tmp_path):
    import subprocess
    sync, _, _, _, root = env
    remote = tmp_path / "remote" / "otterwiki"
    (remote / "Designs").mkdir(parents=True)
    (remote / "Designs" / "x.md").write_text("# X\n")
    git = ["git", "-C", str(remote), "-c", "user.name=t", "-c", "user.email=t@t"]
    subprocess.run(["git", "init", "-q", str(remote)], check=True)
    subprocess.run([*git, "add", "."], check=True)
    subprocess.run([*git, "commit", "-qm", "x"], check=True)
    token = tmp_path / "token"
    token.write_text("t")
    cfg = ws.Config(**{**sync.cfg.__dict__, "broker_url": f"file://{tmp_path}/remote", "token_path": str(token)})
    mirror = ws.Mirror(cfg)
    assert sync.pull(mirror) == ["added wiki/Designs/x.md"]
    head = subprocess.run([*git, "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
    assert sync.state["files"]["wiki/Designs/x.md"]["revision"] == head


@pytest.mark.parametrize("given", [
    "Designs/2026-12/x", "/Designs/2026-12/x/", "wiki/Designs/2026-12/x.md", "{root}/wiki/Designs/2026-12/x.md",
])
def test_pull_takes_one_page_by_any_path(env, given):
    sync, _, _, _, root = env
    mirror = FakeMirror({
        "Designs/2026-12/x.md": (b"x\n", "r1"), "Designs/2026-12/x/a.png": (b"png", "r1"),
        "Designs/2026-12/xy.md": (b"xy\n", "r1"), "Home.md": (b"h\n", "r1"),
    })
    assert sync.pull(mirror, [given.format(root=root)]) == ["added wiki/Designs/2026-12/x.md", "added wiki/Designs/2026-12/x/a.png"]


def test_pull_takes_several_paths(env):
    sync, _, _, _, _ = env
    mirror = FakeMirror({"A.md": (b"a\n", "r1"), "B.md": (b"b\n", "r1"), "C.md": (b"c\n", "r1")})
    assert sync.pull(mirror, ["A", "wiki/C.md"]) == ["added wiki/A.md", "added wiki/C.md"]


def test_a_page_is_pulled_without_its_subpages_unless_asked_as_a_folder(env):
    sync, _, _, _, _ = env
    files = {"P.md": (b"p\n", "r1"), "P/a.png": (b"png", "r1"), "P/sub.md": (b"s\n", "r1"), "P/sub/b.png": (b"b", "r1")}
    assert sync.pull(FakeMirror(files), ["P"], write=False) == ["added wiki/P.md", "added wiki/P/a.png"]
    assert len(sync.pull(FakeMirror(files), ["P/"], write=False)) == 4
