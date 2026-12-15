"""JSON API at /-/api/v1, acting as the proxy-header user."""

from __future__ import annotations

import re

from flask import Blueprint, abort, jsonify, request
from otterwiki.plugins import hookimpl

API_HEADER = "X-Scooter-Api"
MAX_LIMIT = 200


class ScooterApi:
    @hookimpl
    def setup(self, app, db, storage):
        bp = make_blueprint(storage)
        # The X-Scooter-Api header check replaces the wiki-wide CSRF.
        csrf = app.extensions.get("csrf")
        if csrf is not None:
            csrf.exempt(bp)
        app.register_blueprint(bp, url_prefix="/-/api/v1")


def make_blueprint(storage) -> Blueprint:
    # These modules need the built app, so import lazily.
    from otterwiki.auth import current_user, get_author, has_permission
    from otterwiki.gitstorage import StorageError, StorageNotFound
    from otterwiki.helper import get_filename, get_pagename

    bp = Blueprint("scooter_api", __name__)

    def need(permission: str) -> None:
        if not current_user.is_authenticated:
            abort(401)
        if not has_permission(permission):
            abort(403)

    def need_api_header() -> None:
        if request.headers.get(API_HEADER) != "1":
            abort(400, description=f"missing {API_HEADER}: 1")

    def body() -> dict:
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            abort(400, description="expected a JSON object")
        return data

    def limit(default: int = 20) -> int:
        try:
            return max(1, min(MAX_LIMIT, int(request.args.get("limit", default))))
        except ValueError:
            abort(400, description="limit must be an integer")

    def entry(meta: dict) -> dict:
        return {
            "revision": meta["revision-full"],
            "author": meta["author_name"],
            "email": meta["author_email"],
            "date": meta["datetime"].isoformat(),
            "message": meta["message"],
            "files": meta.get("files", []),
        }

    def page_of(filename: str) -> str:
        return get_pagename(filename, full=True)

    def latest(filename: str) -> str | None:
        # Deleted pages keep commits, so check the tree first.
        if not storage.exists(filename):
            return None
        try:
            return storage.metadata(filename)["revision-full"]
        except StorageNotFound:
            return None

    @bp.errorhandler(400)
    @bp.errorhandler(401)
    @bp.errorhandler(403)
    @bp.errorhandler(404)
    @bp.errorhandler(409)
    def json_error(e):
        return jsonify(error=e.name, detail=e.description), e.code

    @bp.get("/whoami")
    def whoami():
        need("READ")
        perms = sorted(p for p in ("READ", "WRITE", "UPLOAD", "ADMIN") if has_permission(p))
        name, email = get_author()
        return jsonify(name=name, email=email, permissions=perms)

    @bp.get("/pages")
    def list_pages():
        need("READ")
        prefix = request.args.get("prefix", "").strip("/")
        files, _ = storage.list(p=prefix or None)
        pages = [
            {"page": page_of(f if not prefix else f"{prefix}/{f}")}
            for f in files
            if f.endswith(".md")
        ]
        return jsonify(pages=pages)

    @bp.get("/pages/<path:page>")
    def read(page):
        need("READ")
        filename = get_filename(page)
        revision = request.args.get("revision") or None
        try:
            content = storage.load(filename, revision=revision)
            meta = storage.metadata(filename, revision=revision)
        except StorageNotFound:
            abort(404, description=f"no page {page}")
        return jsonify(page=page_of(filename), content=content, **{"revision": meta["revision-full"]})

    @bp.put("/pages/<path:page>")
    def write(page):
        need_api_header()
        need("WRITE")
        data = body()
        content = data.get("content")
        if not isinstance(content, str):
            abort(400, description="content must be a string")
        content = content.replace("\r\n", "\n").rstrip("\n") + "\n"
        message = str(data.get("message") or "").strip()
        base = data.get("base_revision")
        filename = get_filename(page)
        current = latest(filename)
        if base is None and current is not None:
            abort(409, description=f"{page} exists; pass base_revision {current}")
        if base is not None and (current is None or not current.startswith(str(base))):
            abort(409, description=f"{page} changed since {base}; now at {current}")
        if not message:
            message = f"{'Updated' if current else 'Created'} {page_of(filename)}"
        changed = storage.store(filename, content=content, message=message, author=get_author())
        return jsonify(page=page_of(filename), revision=latest(filename), changed=bool(changed))

    @bp.post("/pages/<path:page>/rename")
    def rename(page):
        need_api_header()
        need("WRITE")
        data = body()
        new_page = str(data.get("new_page") or "").strip("/")
        if not new_page:
            abort(400, description="new_page is required")
        old, new = get_filename(page), get_filename(new_page)
        if latest(old) is None:
            abort(404, description=f"no page {page}")
        try:
            storage.rename(old, new, message=data.get("message") or None, author=get_author())
        except StorageError as e:
            abort(409, description=str(e))
        return jsonify(page=page_of(new), revision=latest(new))

    @bp.delete("/pages/<path:page>")
    def delete(page):
        need_api_header()
        need("WRITE")
        data = request.get_json(silent=True) or {}
        filename = get_filename(page)
        if latest(filename) is None:
            abort(404, description=f"no page {page}")
        storage.delete(filename, message=data.get("message") or None, author=get_author())
        return jsonify(page=page_of(filename), deleted=True)

    @bp.get("/pages/<path:page>/history")
    def history(page):
        need("READ")
        try:
            log = storage.log(get_filename(page), max_count=limit())
        except StorageNotFound:
            abort(404, description=f"no page {page}")
        return jsonify(history=[entry(m) for m in log])

    @bp.put("/pages/<path:page>/attachments/<name>")
    def attach(page, name):
        need_api_header()
        need("UPLOAD")
        if "/" in name or name.startswith("."):
            abort(400, description="bad attachment name")
        filename = get_filename(page)
        if latest(filename) is None:
            abort(404, description=f"no page {page}")
        target = f"{filename[:-3]}/{name}"
        message = request.headers.get("X-Commit-Message") or f"Attached {name} to {page_of(filename)}"
        changed = storage.store(target, content=request.get_data(), message=message, author=get_author(), mode="wb")
        return jsonify(attachment=target, changed=bool(changed))

    @bp.get("/changes")
    def changes():
        need("READ")
        try:
            log = storage.log(max_count=limit())
        except StorageNotFound:
            log = []
        return jsonify(changes=[entry(m) for m in log])

    @bp.get("/search")
    def search():
        need("READ")
        query = request.args.get("q", "").strip()
        if not query:
            abort(400, description="q is required")
        if request.args.get("regex") in ("1", "true"):
            patterns = [query]
        else:
            patterns = [re.escape(w) for w in query.split()]
        args = ["-n", "-I", "-i", "-E", "--all-match"]
        for p in patterns:
            args += ["-e", p]
        try:
            out = storage.repo.git.grep(*args, "--", "*.md")
        except Exception:
            out = ""  # git grep exits 1 on no match
        hits: dict[str, list[str]] = {}
        for line in out.splitlines():
            filename, _, rest = line.partition(":")
            lineno, _, text = rest.partition(":")
            hits.setdefault(filename, []).append(f"{lineno}: {text.strip()[:200]}")
        ranked = sorted(hits.items(), key=lambda kv: -len(kv[1]))[: limit()]
        return jsonify(
            results=[{"page": page_of(f), "matches": len(m), "snippets": m[:3]} for f, m in ranked]
        )

    return bp


# The otterwiki entry point names this instance.
plugin = ScooterApi()
