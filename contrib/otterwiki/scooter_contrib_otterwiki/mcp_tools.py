"""The agent's wiki tools, each a call to the wiki's scooter-api plugin.

They act as the owner or the bot (see `acting`), and commits carry that commit
identity, crediting the owner when the bot authors.
"""

from __future__ import annotations

import json
from urllib.parse import quote

from fastmcp import FastMCP

from scooter_broker_lib.mcp import ToolContext, ToolContextDep, ToolResult

from .acting import API_HEADER, Acting, Refused, Wiki

__all__ = ["API_HEADER", "Wiki", "configure"]

mcp = FastMCP(name="otterwiki")

TRAILER = "Scooter-Conversation"

_wiki: Wiki | None = None


def configure(wiki: Wiki | None) -> None:
    global _wiki
    _wiki = wiki


async def _acting(ctx: ToolContext, *, write: bool) -> Acting:
    if _wiki is None:
        raise Refused("the wiki tools are not configured on this broker")
    return await _wiki.acting(ctx.identity.conversation_id, write=write)


async def _call(
    ctx: ToolContext, method: str, path: str, *, write: bool = False,
    json_body: dict | None = None, params: dict | None = None,
) -> tuple[dict | None, ToolResult | None]:
    """The plugin's JSON reply, or the result to hand back instead."""
    try:
        acting = await _acting(ctx, write=write)
    except Refused as e:
        return None, ToolResult.error(str(e))
    if json_body and "message" in json_body:
        json_body = {**json_body, "message": acting.credit(json_body["message"])}
    headers = {**acting.headers, "Accept": "application/json"}
    response = await ctx.upstream.request(method, path, json=json_body, params=params, headers=headers)
    try:
        data = response.json()
    except ValueError:
        data = None
    if response.status_code == 403:
        return None, ToolResult.error(
            f"The wiki refused (HTTP 403): its user {acting.headers[_wiki.user_header]} lacks the role this needs. "
            f"{response.text}"
        )
    if not 200 <= response.status_code < 300 or not isinstance(data, dict):
        return None, ToolResult.error(f"The wiki returned HTTP {response.status_code}:\n{response.text}")
    return data, None


def _page_path(page: str) -> str:
    return quote(page.strip().strip("/"), safe="/")


def _message(message: str, ctx: ToolContext) -> str:
    return f"{message.strip()}\n\n{TRAILER}: {ctx.identity.conversation_id}"


def _dump(data: dict) -> str:
    return json.dumps(data, indent=1, ensure_ascii=False)


@mcp.tool
async def wiki_search(query: str, regex: bool = False, limit: int = 20, ctx: ToolContext = ToolContextDep) -> ToolResult:
    """Find wiki pages containing ALL of the words in `query` (case-insensitive), most matches first.

    Each result has the page path, its match count and up to three `line: text` snippets.
    `regex=true` treats `query` as one extended regular expression instead.
    """
    if not query.strip():
        return ToolResult.error("`query` is required")
    data, failed = await _call(ctx, "GET", "search", params={"q": query, "regex": "1" if regex else "0", "limit": limit})
    if failed:
        return failed
    return ToolResult.ok(_dump(data) if data.get("results") else f"No pages match {query!r}.")


@mcp.tool
async def wiki_list(prefix: str = "", ctx: ToolContext = ToolContextDep) -> ToolResult:
    """List the wiki's page paths, optionally only those under a folder such as `Designs`."""
    data, failed = await _call(ctx, "GET", "pages", params={"prefix": prefix.strip("/")})
    if failed:
        return failed
    pages = [p["page"] for p in data.get("pages", [])]
    return ToolResult.ok("\n".join(pages) if pages else "No pages" + (f" under {prefix}." if prefix else "."))


@mcp.tool
async def wiki_read(page: str, revision: str = "", ctx: ToolContext = ToolContextDep) -> ToolResult:
    """A page's Markdown source and the revision it was read at.

    Pass that revision to `wiki_write` as `base_revision` when you edit the page. An
    older `revision` (from `wiki_history`) reads the page as it was then.
    """
    params = {"revision": revision} if revision else None
    data, failed = await _call(ctx, "GET", f"pages/{_page_path(page)}", params=params)
    if failed:
        return failed
    return ToolResult.ok(f"page: {data['page']}\nrevision: {data['revision']}\nlink: {_wiki.link(data['page'])}\n\n{data['content']}")


@mcp.tool
async def wiki_history(page: str, limit: int = 20, ctx: ToolContext = ToolContextDep) -> ToolResult:
    """A page's commits, newest first: revision, author, date and message."""
    data, failed = await _call(ctx, "GET", f"pages/{_page_path(page)}/history", params={"limit": limit})
    if failed:
        return failed
    return ToolResult.ok(_dump(data))


@mcp.tool
async def wiki_changes(limit: int = 20, ctx: ToolContext = ToolContextDep) -> ToolResult:
    """The latest commits across the whole wiki, newest first, with the files each touched."""
    data, failed = await _call(ctx, "GET", "changes", params={"limit": limit})
    if failed:
        return failed
    return ToolResult.ok(_dump(data))


@mcp.tool
async def wiki_write(
    page: str, content: str, message: str, base_revision: str = "", ctx: ToolContext = ToolContextDep,
) -> ToolResult:
    """Create a page, or replace one.

    `page` is a path like `Designs/Wiki sync`; `content` is the whole Markdown page.
    To create, leave `base_revision` empty: it fails if the page exists. To edit, pass
    the revision `wiki_read` gave you: it fails with a conflict if anyone saved since,
    and then you read the page again and redo your edit on top of theirs.
    """
    body = {"content": content, "message": _message(message or f"Update {page}", ctx)}
    if base_revision:
        body["base_revision"] = base_revision
    data, failed = await _call(ctx, "PUT", f"pages/{_page_path(page)}", write=True, json_body=body)
    if failed:
        return failed
    verb = "Saved" if data.get("changed") else "No change to"
    return ToolResult.ok(f"{verb} {data['page']} at revision {data['revision']}: {_wiki.link(data['page'])}")


@mcp.tool
async def wiki_rename(page: str, new_page: str, message: str = "", ctx: ToolContext = ToolContextDep) -> ToolResult:
    """Move a page to a new path, keeping its history. Links to the old path are not rewritten."""
    body = {"new_page": new_page.strip().strip("/"), "message": _message(message or f"Move {page} to {new_page}", ctx)}
    data, failed = await _call(ctx, "POST", f"pages/{_page_path(page)}/rename", write=True, json_body=body)
    if failed:
        return failed
    return ToolResult.ok(f"Moved {page} to {data['page']} (revision {data['revision']}).")


@mcp.tool
async def wiki_delete(page: str, message: str, ctx: ToolContext = ToolContextDep) -> ToolResult:
    """Delete a page. It stays in the wiki's history, so `wiki_history` and `wiki_read` with a revision still find it."""
    body = {"message": _message(message or f"Delete {page}", ctx)}
    data, failed = await _call(ctx, "DELETE", f"pages/{_page_path(page)}", write=True, json_body=body)
    if failed:
        return failed
    return ToolResult.ok(f"Deleted {data['page']}.")


def otterwiki_mcp_server() -> FastMCP:
    """The server the provider factory hands to `McpTools`."""
    return mcp
