"""wiki-sync: publishes the workspace's design docs to the wiki, and brings wiki edits back.

Each Markdown file under a synced folder maps to a page (`designs/x.md` to `Designs/x`,
`research/t/report.md` to `Research/t`). A file is published once it has been quiet for
a while, through the broker's `/otterwiki/*`, so its owner is the author. A wiki edit
comes back into the file when the file hasn't changed since; when both changed, the file
wins locally, nothing is published, and the agent is told once.

Standard library only: it runs on the sandbox's plain python3.
"""

from __future__ import annotations

import difflib
import hashlib
import json
import logging
import os
import re
import signal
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
    folders: dict[str, str]
    broker_url: str
    token_path: str
    conversation_id: str
    conversation_url: str
    self_url: str
    self_token_path: str
    quiet: float = 30.0
    interval: float = 5.0
    pull_every: float = 60.0

    @property
    def state_path(self) -> Path:
        return self.root / ".wiki-sync.json"

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> Config:
        env = dict(os.environ if env is None else env)
        return cls(
            root=Path(env.get("WIKI_SYNC_ROOT", "/workspace")),
            folders=json.loads(env.get("WIKI_SYNC_FOLDERS") or '{"designs": "Designs", "research": "Research"}'),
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
        return self.call("GET", f"pages/{quote(page)}/history?limit=100").get("history", [])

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


@dataclass
class Rendered:
    content: str
    # wiki link target -> the local one it replaced, to undo on the way back.
    links: dict[str, str] = field(default_factory=dict)
    # attachment name -> local file.
    attachments: dict[str, Path] = field(default_factory=dict)


class Sync:
    def __init__(self, cfg: Config, wiki: Wiki, notify=None, clock=time.time) -> None:
        self.cfg = cfg
        self.wiki = wiki
        self.notify = notify or (lambda text: None)
        self.clock = clock
        self.state = self._load()
        self._saved = ""
        self.blocked_until = 0.0
        self.ready = False
        self.last_pull = 0.0

    # --- state ----------------------------------------------------------------

    def _load(self) -> dict:
        try:
            state = json.loads(self.cfg.state_path.read_text())
        except (OSError, ValueError):
            state = {}
        state.setdefault("files", {})
        return state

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
        prefix = self.cfg.folders.get(parts[0])
        if prefix is None or len(parts) < 2 or not rel.endswith(".md") or any(p.startswith(".") for p in parts):
            return None
        rest = parts[1:]
        if rest[-1] == "report.md" and len(rest) > 1:
            rest = rest[:-1]
        else:
            rest[-1] = rest[-1][:-3]
        return "/".join([prefix, *rest])

    def files(self) -> list[str]:
        out = []
        for folder in self.cfg.folders:
            base = self.cfg.root / folder
            if base.is_dir():
                out += [p.relative_to(self.cfg.root).as_posix() for p in base.rglob("*.md") if p.is_file()]
        return sorted(r for r in out if self.page_for(r))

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
            out.links[new] = target
            return f"{bang}[{text}]({new})"

        out.content = normalize(_LINK.sub(link, content))
        return out

    @staticmethod
    def unrender(content: str, links: dict[str, str]) -> str:
        def link(m: re.Match) -> str:
            bang, text, target = m.groups()
            return f"{bang}[{text}]({links[target]})" if target in links else m.group(0)
        return _LINK.sub(link, content)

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
        pull = flush is False and now - self.last_pull >= self.cfg.pull_every
        try:
            if not self.ready:
                if "WRITE" not in self.wiki.permissions():
                    raise WikiError(403, "the conversation's owner cannot edit the wiki")
                self.ready = True
            for rel in self.files():
                self._one(rel, now, flush=flush, pull=pull)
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
        finally:
            self._save()
        self.blocked_until = 0.0
        if pull:
            self.last_pull = now

    def _one(self, rel: str, now: float, *, flush: bool, pull: bool) -> None:
        path = self.cfg.root / rel
        raw = path.read_bytes()
        local_hash = digest(raw)
        entry = self.state["files"].get(rel)
        if entry and entry.get("hash") == local_hash:
            # Back at the last synced version after a conflict: take the wiki's.
            if entry.pop("conflict", None):
                entry.pop("conflict_hash", None)
                self._pull(rel, entry)
            elif pull:
                self._pull(rel, entry)
            return
        if entry and entry.get("conflict") and entry.get("conflict_hash") == local_hash:
            return  # Told the agent; waits for its edit.
        if not flush and now - path.stat().st_mtime < self.cfg.quiet:
            return
        self._publish(rel, raw.decode(errors="replace"), local_hash, entry)

    def _pull(self, rel: str, entry: dict) -> None:
        remote = self.wiki.page(entry["page"])
        if remote is None or remote["revision"] == entry["revision"]:
            return
        content = self.unrender(remote["content"], entry.get("links", {}))
        path = self.cfg.root / rel
        tmp = path.with_name(f".{path.name}.wiki-sync")
        tmp.write_text(content)
        tmp.replace(path)
        entry.update(hash=digest(content.encode()), revision=remote["revision"])
        logger.info("pulled %s from %s", rel, entry["page"])

    def _publish(self, rel: str, content: str, local_hash: str, entry: dict | None) -> None:
        if entry is None:
            entry = self._claim(rel)
            if entry is None:
                return
        page = entry["page"]
        rendered = self.render(rel, content, page)
        base = entry.get("conflict") or entry.get("revision")
        try:
            result = self.wiki.put(page, rendered.content, base, self.message("Updated" if base else "Created", page))
        except WikiError as e:
            if e.status != 409:
                raise
            self._conflict(rel, page, content, rendered, local_hash, entry)
            return
        for name, file in rendered.attachments.items():
            data = file.read_bytes()
            if entry.get("attachments", {}).get(name) != digest(data):
                # A header, so one line.
                self.wiki.attach(page, name, data, f"Attached {name} to {page} from {self.where}")
                entry.setdefault("attachments", {})[name] = digest(data)
        entry.pop("conflict", None)
        entry.pop("conflict_hash", None)
        entry.update(hash=local_hash, revision=result["revision"], links=rendered.links)
        self.state["files"][rel] = entry
        logger.info("published %s to %s at %s", rel, page, result["revision"][:8])

    def _claim(self, rel: str) -> dict | None:
        """The page a new file publishes to: its own, or a suffixed one if someone else's holds the name."""
        page = self.page_for(rel)
        assert page is not None
        existing = self.wiki.page(page)
        if existing is not None and not self._ours(page):
            page = f"{page}-{self.cfg.conversation_id[:8]}"
            self.notify(
                f"wiki-sync: the wiki already has a page named after `{rel}` that another conversation "
                f"made, so this file publishes to `{page}` instead."
            )
            existing = self.wiki.page(page)
        entry = {"page": page, "revision": existing["revision"] if existing else None}
        self.state["files"][rel] = entry
        return entry

    def _ours(self, page: str) -> bool:
        cid = self.cfg.conversation_id
        return bool(cid) and any(cid in (h.get("message") or "") for h in self.wiki.history(page))

    def _conflict(self, rel: str, page: str, content: str, rendered: Rendered, local_hash: str, entry: dict) -> None:
        remote = self.wiki.page(page)
        if remote is None:
            # Deleted in the wiki since: publish afresh next pass.
            entry.update(revision=None)
            entry.pop("conflict", None)
            entry.pop("conflict_hash", None)
            return
        if normalize(remote["content"]) == rendered.content:
            entry.update(hash=local_hash, revision=remote["revision"], links=rendered.links)
            entry.pop("conflict", None)
            entry.pop("conflict_hash", None)
            return
        theirs = self.unrender(remote["content"], rendered.links)
        diff = "".join(difflib.unified_diff(
            theirs.splitlines(keepends=True), normalize(content).splitlines(keepends=True),
            f"wiki {page}@{remote['revision'][:8]}", f"workspace {rel}",
        ))
        entry.update(conflict=remote["revision"], conflict_hash=local_hash)
        self.notify(
            f"wiki-sync: `{rel}` and its wiki page `{page}` both changed, so it was not published. "
            f"Edit `{rel}` into the version you want (merge the wiki's changes in, or keep yours); "
            f"the next save is published over the wiki's revision.\n\n```diff\n{diff[:6000]}```"
        )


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


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s", stream=sys.stdout)
    cfg = Config.from_env()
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
