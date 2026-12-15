"""wiki-sync: publishes the workspace's `wiki/` folder to the wiki, add-and-overwrite only.

`wiki/<path>.md` is the page `<path>`, so `wiki/Designs/2026-12/x.md` is `Designs/2026-12/x`;
where pages go is the writer's choice (the otterwiki skill says what to use). A file is
published once it has been quiet for a while, through the broker's `/otterwiki/*`, so its
owner is the author. Nothing is deleted. A page someone else edited last is not overwritten:
the agent is told once, and its next save goes over it.

Wiki edits come down only when asked: `wiki-sync pull [path...]` fetches the wiki's git
repository (read-only) and updates the files nobody changed here; where both sides changed it
keeps the file and prints the diff. `wiki-sync diff [path...]` shows the same without writing.

Standard library only: it runs on the sandbox's plain python3.
"""

from __future__ import annotations

import argparse
import contextlib
import difflib
import fcntl
import hashlib
import json
import logging
import os
import re
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path

logger = logging.getLogger("wiki-sync")

TRAILER = "Scooter-Conversation"
# Markdown links and images whose target is a plain relative path.
_LINK = re.compile(r"(!?)\[([^\]]*)\]\(([^)\s]+)\)")
_IMAGE_SUFFIXES = frozenset({".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp"})
# A refusal to retry later rather than a failure to report.
_BLOCKED_RETRY = 300.0


class WikiError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(f"{status}: {message}")
        self.status = status


@dataclass(frozen=True)
class Config:
    root: Path
    folder: str
    broker_url: str
    token_path: str
    conversation_id: str
    conversation_url: str
    self_url: str
    self_token_path: str
    quiet: float = 30.0
    interval: float = 5.0

    @property
    def state_path(self) -> Path:
        return self.root / ".wiki-sync.json"

    @property
    def git_dir(self) -> Path:
        return self.root / ".wiki-sync.git"

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> Config:
        env = dict(os.environ if env is None else env)
        return cls(
            root=Path(env.get("WIKI_SYNC_ROOT", "/workspace")),
            folder=env.get("WIKI_SYNC_FOLDER") or "wiki",
            broker_url=env.get("BROKER_URL", "").rstrip("/"),
            token_path=env.get("BROKER_TOKEN_PATH") or "/var/run/secrets/broker/token",
            conversation_id=env.get("CONVERSATION_ID", ""),
            conversation_url=env.get("CONVERSATION_URL", ""),
            self_url=env.get("SCOOTER_SELF_URL", "").rstrip("/"),
            self_token_path=env.get("SCOOTER_SELF_TOKEN_PATH", ""),
            quiet=float(env.get("WIKI_SYNC_QUIET_SECONDS") or 30),
            interval=float(env.get("WIKI_SYNC_INTERVAL_SECONDS") or 5),
        )


class Wiki:
    """The plugin's API through the broker, which acts as the conversation's owner."""

    def __init__(self, broker_url: str, token_path: str, *, timeout: float = 30.0) -> None:
        self.base = f"{broker_url}/otterwiki/-/api/v1"
        self.token_path = token_path
        self.timeout = timeout

    def call(self, method: str, path: str, *, body: dict | bytes | None = None,
             headers: dict[str, str] | None = None) -> dict:
        data = body if isinstance(body, bytes) or body is None else json.dumps(body).encode()
        try:
            token = Path(self.token_path).read_text().strip()
        except OSError as e:
            raise WikiError(0, f"no broker token: {e}") from e
        hdrs = {"authorization": f"Bearer {token}", **(headers or {})}
        if isinstance(body, dict):
            hdrs["content-type"] = "application/json"
        req = urllib.request.Request(f"{self.base}/{path}", data=data, method=method, headers=hdrs)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return json.loads(resp.read() or b"{}")
        except urllib.error.HTTPError as e:
            raw = e.read()[:600].decode(errors="replace")
            try:
                doc = json.loads(raw)
                raw = doc.get("detail") or doc.get("message") or raw
            except ValueError:
                pass
            raise WikiError(e.code, raw) from e
        except (urllib.error.URLError, OSError) as e:
            raise WikiError(0, str(e)) from e

    def page(self, page: str) -> dict | None:
        try:
            return self.call("GET", f"pages/{quote(page)}")
        except WikiError as e:
            if e.status == 404:
                return None
            raise

    def permissions(self) -> list[str]:
        return self.call("GET", "whoami").get("permissions", [])

    def history(self, page: str) -> list[dict]:
        return self.call("GET", f"pages/{quote(page)}/history?limit=1").get("history", [])

    def put(self, page: str, content: str, base: str | None, message: str) -> dict:
        return self.call("PUT", f"pages/{quote(page)}", body={"content": content, "base_revision": base, "message": message})

    def attach(self, page: str, name: str, data: bytes, message: str) -> None:
        self.call("PUT", f"pages/{quote(page)}/attachments/{quote(name)}", body=data,
                  headers={"content-type": "application/octet-stream", "x-commit-message": message})


def quote(page: str) -> str:
    return urllib.parse.quote(page, safe="/")


def normalize(content: str) -> str:
    """The content as the wiki stores it."""
    return content.replace("\r\n", "\n").rstrip("\n") + "\n"


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class Mirror:
    """A read-only copy of the wiki's git repository, fetched through the broker."""

    REF = "refs/heads/wiki"

    def __init__(self, cfg: Config) -> None:
        self.cfg = cfg
        self.dir = cfg.git_dir

    def git(self, *args: str, env: dict[str, str] | None = None) -> bytes:
        try:
            return subprocess.run(
                ["git", "--git-dir", str(self.dir), *args], capture_output=True, check=True,
                env={**os.environ, **(env or {})},
            ).stdout
        except subprocess.CalledProcessError as e:
            raise WikiError(0, f"git {args[0]}: {e.stderr.decode(errors='replace').strip()}") from e

    def fetch(self) -> None:
        if not self.dir.is_dir():
            subprocess.run(["git", "init", "-q", "--bare", str(self.dir)], check=True)
        try:
            token = Path(self.cfg.token_path).read_text().strip()
        except OSError as e:
            raise WikiError(0, f"no broker token: {e}") from e
        # Config from the environment keeps the token out of argv.
        auth = {"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "http.extraHeader",
                "GIT_CONFIG_VALUE_0": f"Authorization: Bearer {token}"}
        self.git("fetch", "-q", "--no-tags", f"{self.cfg.broker_url}/otterwiki/.git", f"+HEAD:{self.REF}", env=auth)

    def tree(self) -> dict[str, str]:
        """Every file in the wiki: path -> blob id."""
        out = {}
        for item in self.git("ls-tree", "-r", "-z", self.REF).split(b"\0"):
            if item:
                meta, _, path = item.partition(b"\t")
                out[path.decode()] = meta.split()[2].decode()
        return out

    def revision(self, path: str) -> str:
        """The page revision, as the API reports it: the last commit that touched the file."""
        return self.git("log", "-1", "--format=%H", self.REF, "--", path).decode().strip()

    def blob(self, blob_id: str) -> bytes:
        return self.git("cat-file", "blob", blob_id)


@dataclass
class Rendered:
    content: str
    # attachment name -> local file.
    attachments: dict[str, Path] = field(default_factory=dict)


class Sync:
    def __init__(self, cfg: Config, wiki: Wiki, notify=None, clock=time.time) -> None:
        self.cfg = cfg
        self.wiki = wiki
        self.notify = notify or (lambda text: None)
        self.clock = clock
        self._saved = ""
        self.state = self._load()
        self.blocked_until = 0.0
        self.ready = False

    # --- state ----------------------------------------------------------------

    def _load(self) -> dict:
        try:
            state = json.loads(self.cfg.state_path.read_text())
        except (OSError, ValueError):
            state = {}
        state.setdefault("files", {})
        self._saved = json.dumps(state, indent=1, sort_keys=True)
        return state

    @contextlib.contextmanager
    def _locked(self):
        """The state, fresh from disk and saved after, so `pull` and the service don't clobber each other."""
        with open(self.cfg.root / ".wiki-sync.lock", "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.state = self._load()
            try:
                yield
            finally:
                self._save()

    def _save(self) -> None:
        doc = json.dumps(self.state, indent=1, sort_keys=True)
        if doc == self._saved:
            return
        self._saved = doc
        tmp = self.cfg.state_path.with_suffix(".tmp")
        tmp.write_text(doc)
        tmp.replace(self.cfg.state_path)

    # --- mapping --------------------------------------------------------------

    def page_for(self, rel: str) -> str | None:
        """The wiki page a workspace file maps to, None when it isn't synced."""
        parts = rel.split("/")
        if parts[0] != self.cfg.folder or len(parts) < 2 or not rel.endswith(".md"):
            return None
        if any(p.startswith(".") for p in parts):
            return None
        return "/".join(parts[1:])[:-3]

    def files(self) -> list[str]:
        base = self.cfg.root / self.cfg.folder
        if not base.is_dir():
            return []
        rels = (p.relative_to(self.cfg.root).as_posix() for p in base.rglob("*.md") if p.is_file())
        return sorted(r for r in rels if self.page_for(r))

    def render(self, rel: str, content: str, page: str) -> Rendered:
        """The content with relative links made to work on the wiki page."""
        out = Rendered(content)
        here = (self.cfg.root / rel).parent
        root = self.cfg.root.resolve()

        def link(m: re.Match) -> str:
            bang, text, target = m.groups()
            if re.match(r"^[a-z][a-z0-9+.-]*:|^/|^#", target, re.I):
                return m.group(0)
            path, _, anchor = target.partition("#")
            local = (here / urllib.parse.unquote(path)).resolve()
            try:
                local_rel = local.relative_to(root).as_posix()
            except ValueError:
                return m.group(0)
            if bang and local.suffix.lower() in _IMAGE_SUFFIXES and local.is_file():
                out.attachments[local.name] = local
                new = f"/{quote(page)}/a/{quote(local.name)}"
            elif (other := self.page_for(local_rel)) is not None:
                new = f"/{quote(other)}" + (f"#{anchor}" if anchor else "")
            else:
                return m.group(0)
            return f"{bang}[{text}]({new})"

        out.content = normalize(_LINK.sub(link, content))
        return out

    # --- the loop -------------------------------------------------------------

    @property
    def where(self) -> str:
        return self.cfg.conversation_url or self.cfg.conversation_id

    def message(self, verb: str, page: str) -> str:
        return f"{verb} {page} from the workspace\n\n{TRAILER}: {self.where}"

    def tick(self, *, flush: bool = False) -> None:
        now = self.clock()
        if now < self.blocked_until:
            return
        try:
            if not self.ready:
                if "WRITE" not in self.wiki.permissions():
                    raise WikiError(403, "the conversation's owner cannot edit the wiki")
                self.ready = True
            with self._locked():
                for rel in self.files():
                    self._one(rel, now, flush=flush)
        except WikiError as e:
            if e.status in (401, 403, 404):
                # No wiki here, not the owner's private conversation, or the owner can't write.
                self.ready = False
                if not self.blocked_until:
                    logger.info("wiki sync is off here: %s", e)
                self.blocked_until = now + _BLOCKED_RETRY
                return
            logger.warning("wiki sync pass failed: %s", e)
            return
        self.blocked_until = 0.0

    def _one(self, rel: str, now: float, *, flush: bool) -> None:
        path = self.cfg.root / rel
        raw = path.read_bytes()
        local_hash = digest(raw)
        entry = self.state["files"].get(rel) or {}
        # After a conflict any new save goes over the wiki, even one back to the last published text.
        if local_hash == (entry.get("conflict_hash") if entry.get("conflict") else entry.get("hash")):
            return
        if not flush and now - path.stat().st_mtime < self.cfg.quiet:
            return
        self._publish(rel, raw.decode(errors="replace"), local_hash, entry)

    def _publish(self, rel: str, content: str, local_hash: str, entry: dict) -> None:
        page = self.page_for(rel)
        assert page is not None
        rendered = self.render(rel, content, page)
        base = entry.get("conflict") or entry.get("revision")
        try:
            result = self.wiki.put(page, rendered.content, base, self.message("Updated" if base else "Created", page))
        except WikiError as e:
            if e.status != 409:
                raise
            remote = self.wiki.page(page)
            if remote is None:
                # Deleted in the wiki since: create it afresh next pass.
                self.state["files"][rel] = {}
                return
            if normalize(remote["content"]) == rendered.content:
                result = remote
            elif self._ours(page):
                result = self.wiki.put(page, rendered.content, remote["revision"], self.message("Updated", page))
            else:
                self._conflict(rel, page, rendered, remote, local_hash)
                return
        for name, file in rendered.attachments.items():
            data = file.read_bytes()
            if entry.get("attachments", {}).get(name) != digest(data):
                # A header, so one line.
                self.wiki.attach(page, name, data, f"Attached {name} to {page} from {self.where}")
                entry.setdefault("attachments", {})[name] = digest(data)
        entry.pop("conflict", None)
        entry.pop("conflict_hash", None)
        entry.update(hash=local_hash, revision=result["revision"])
        self.state["files"][rel] = entry
        logger.info("published %s to %s at %s", rel, page, result["revision"][:8])

    def _ours(self, page: str) -> bool:
        """Whether this conversation made the page's latest revision, so it may overwrite it."""
        cid = self.cfg.conversation_id
        return bool(cid) and any(cid in (h.get("message") or "") for h in self.wiki.history(page)[:1])

    def _conflict(self, rel: str, page: str, rendered: Rendered, remote: dict, local_hash: str) -> None:
        diff = "".join(difflib.unified_diff(
            normalize(remote["content"]).splitlines(keepends=True), rendered.content.splitlines(keepends=True),
            f"wiki {page}@{remote['revision'][:8]}", f"workspace {rel}",
        ))
        entry = self.state["files"].setdefault(rel, {})
        entry.update(conflict=remote["revision"], conflict_hash=local_hash)
        self.notify(
            f"wiki-sync: the wiki page `{page}` was last edited by someone else, so `{rel}` was not "
            f"published over it. Edit `{rel}` into the version you want (merge their changes in, or "
            f"keep yours); your next save replaces the page.\n\n```diff\n{diff[:6000]}```"
        )


    # --- pulling ------------------------------------------------------------------

    def wiki_path(self, path: str) -> str:
        """A page or folder path from what the agent typed: `Designs/x`, `wiki/Designs/x.md` or its full path."""
        path = path.strip().strip("/")
        for lead in (f"{self.cfg.root.as_posix().strip('/')}/", f"{self.cfg.folder}/"):
            path = path.removeprefix(lead)
        return path.removesuffix(".md")

    def pull(self, mirror: Mirror, paths: list[str] | None = None, *, write: bool = True) -> list[str]:
        """Brings wiki changes into the folder; returns what changed, with diffs where both sides did."""
        mirror.fetch()
        wanted = [(self.wiki_path(p), p.rstrip().endswith("/")) for p in paths or []]
        report = []
        with self._locked():
            tree = mirror.tree()
            for path, blob_id in sorted(tree.items()):
                if wanted and not any(_wanted(path, w, folder or f"{w}.md" not in tree) for w, folder in wanted):
                    continue
                if any(p.startswith(".") for p in path.split("/")):
                    continue
                rel = f"{self.cfg.folder}/{path}"
                entry = self.state["files"].get(rel) or {}
                revision = mirror.revision(path)
                if entry.get("revision") == revision:
                    continue  # The wiki hasn't changed since this file last synced.
                theirs = mirror.blob(blob_id)
                local = self.cfg.root / rel
                ours = local.read_bytes() if local.is_file() else None
                if ours is not None and (ours == theirs or _same_text(ours, theirs, path)):
                    entry.update(hash=digest(ours), revision=revision)
                    self.state["files"][rel] = entry
                    continue
                if ours is not None and (entry.get("conflict") or entry.get("hash") != digest(ours)):
                    report.append(f"kept {rel}: changed here and in the wiki; merge by hand, and your "
                                  f"next save replaces the page\n{_diff(theirs, ours, path, revision, rel)}")
                    if write:
                        entry.update(conflict=revision, conflict_hash=digest(ours))
                        self.state["files"][rel] = entry
                    continue
                verb = "added" if ours is None else "updated"
                report.append(f"{verb} {rel}" + ("" if write or ours is None else f"\n{_diff(ours, theirs, rel, '', path)}"))
                if write:
                    local.parent.mkdir(parents=True, exist_ok=True)
                    tmp = local.with_name(f".{local.name}.wiki-sync")
                    tmp.write_bytes(theirs)
                    tmp.replace(local)
                    entry.pop("conflict", None)
                    entry.pop("conflict_hash", None)
                    entry.update(hash=digest(theirs), revision=revision)
                    self.state["files"][rel] = entry
        return report


def _wanted(path: str, want: str, folder: bool) -> bool:
    """A page is itself and its attachments, not its subpages; a folder is everything in it."""
    if path == f"{want}.md":
        return True
    if not path.startswith(f"{want}/"):
        return False
    return folder or ("/" not in path[len(want) + 1:] and not path.endswith(".md"))


def _same_text(a: bytes, b: bytes, path: str) -> bool:
    return path.endswith(".md") and normalize(a.decode(errors="replace")) == normalize(b.decode(errors="replace"))


def _diff(old: bytes, new: bytes, old_name: str, old_rev: str, new_name: str) -> str:
    if not (old_name.endswith(".md") or new_name.endswith(".md")):
        return "(binary)\n"
    label = f"wiki {old_name}@{old_rev[:8]}" if old_rev else old_name
    return "".join(difflib.unified_diff(
        old.decode(errors="replace").splitlines(keepends=True), new.decode(errors="replace").splitlines(keepends=True),
        label, new_name if old_rev else f"wiki {new_name}",
    ))


class SelfNotifier:
    """Wakes the agent with a message, as a files-viewer remark does."""

    def __init__(self, cfg: Config) -> None:
        self.cfg = cfg

    def __call__(self, text: str) -> None:
        cfg = self.cfg
        if not (cfg.self_url and cfg.self_token_path and cfg.conversation_id):
            logger.warning("cannot wake the agent (no self-access): %s", text.splitlines()[0])
            return
        try:
            token = Path(cfg.self_token_path).read_text().strip()
            req = urllib.request.Request(
                f"{cfg.self_url}/conversations/{cfg.conversation_id}/messages",
                data=json.dumps({"text": text, "source": "otterwiki"}).encode(), method="POST",
                headers={"authorization": f"Bearer {token}", "content-type": "application/json"},
            )
            with urllib.request.urlopen(req, timeout=10) as resp:
                resp.read()
        except (OSError, urllib.error.URLError) as e:
            logger.warning("waking the agent failed: %s", e)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="wiki-sync", description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="cmd")
    sub.add_parser("serve", help="publish the folder as it changes (the default)")
    for name, text in (("pull", "bring wiki changes into the folder"), ("diff", "show what pull would change")):
        p = sub.add_parser(name, help=text)
        p.add_argument("paths", nargs="*", help="only these pages or folders, e.g. Designs or wiki/Designs/2026-12/x.md")
    args = parser.parse_args(argv)
    cfg = Config.from_env()
    if args.cmd in ("pull", "diff"):
        logging.basicConfig(level=logging.WARNING, format="%(levelname)s %(message)s", stream=sys.stderr)
        if not cfg.broker_url:
            print("wiki-sync: no BROKER_URL, so there is no wiki to pull from", file=sys.stderr)
            return 1
        sync = Sync(cfg, Wiki(cfg.broker_url, cfg.token_path))
        try:
            report = sync.pull(Mirror(cfg), args.paths, write=args.cmd == "pull")
        except WikiError as e:
            print(f"wiki-sync: {e}", file=sys.stderr)
            return 1
        print("\n".join(report) if report else f"{cfg.folder}/ is up to date with the wiki")
        return 0
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s", stream=sys.stdout)
    if not cfg.broker_url:
        logger.info("no BROKER_URL; wiki sync is off")
        signal.pause()
        return 0
    sync = Sync(cfg, Wiki(cfg.broker_url, cfg.token_path), SelfNotifier(cfg))
    stopping = False

    def stop(*_: object) -> None:
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    while not stopping:
        try:
            sync.tick()
        except Exception:  # a dead loop would stop syncing for the sandbox's life
            logger.exception("wiki sync pass crashed")
        deadline = time.time() + cfg.interval
        while not stopping and time.time() < deadline:
            time.sleep(0.2)
    sync.tick(flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
