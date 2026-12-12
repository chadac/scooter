"""One cluster's API: the few calls the tools make, through KubeGateway.

The gateway does what the forge proxy does for kubectl: it checks each request against
KubePolicy and contribs.k8s.permissions and adds the credential, so both paths obey
one policy.
Kinds resolve by kind, plural, singular or short name, so `deploy` finds apps/v1
Deployment; subresources never resolve.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import time
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any
from urllib.parse import quote, urlencode

import httpx
import websocket

from scooter_broker_lib.forge import ForgeRequest
from scooter_broker_lib.mcp import ToolContext, current_tool_context

from .config import ClusterConfig
from .forge import ClusterLink, KubePolicy, KubeRequest, KubeTransport, auth_headers, host_for, parse

logger = logging.getLogger(__name__)

FIELD_MANAGER = "scooter"
_DRY = "All"
DISCOVERY_TTL = 300
# Aggregated discovery (Kubernetes 1.26+) answers each root in one request.
_AGGREGATED = ("application/json;g=apidiscovery.k8s.io;v=v2;as=APIGroupDiscoveryList,"
               "application/json;g=apidiscovery.k8s.io;v=v2beta1;as=APIGroupDiscoveryList,application/json")


class K8sError(Exception):
    """An API call failed or was refused; the message is fit for the agent."""

    def __init__(self, message: str, status: int | None = None) -> None:
        super().__init__(message)
        self.status = status


@dataclass(frozen=True)
class Resource:
    api_version: str
    kind: str
    name: str
    namespaced: bool
    short_names: tuple[str, ...] = ()
    verbs: tuple[str, ...] = ()
    #: The group's preferred version, which a bare kind resolves to.
    preferred: bool = True


@dataclass(frozen=True)
class ExecResult:
    stdout: str
    stderr: str
    exit_code: int | None


@dataclass(frozen=True)
class Call:
    """One API request a tool makes."""

    method: str
    path: str
    query: str = ""
    body: bytes | None = None
    content_type: str = "application/json"
    # What allow-once binds to, when not `body`: a restart's patch without its timestamp.
    once_body: bytes | None = None


@dataclass(frozen=True)
class _Asking:
    what: str
    detail: str
    # Approval scope the tool adds beyond the request's own.
    scope: Mapping[str, object] = field(default_factory=dict)


_ASKING: ContextVar[_Asking | None] = ContextVar("k8s_asking", default=None)


@contextmanager
def asking(what: str, detail: str = "", scope: Mapping[str, object] | None = None) -> Iterator[None]:
    """Names the tool call for its approval card, with `detail` (a diff, say) under it."""
    token = _ASKING.set(_Asking(what, detail, dict(scope or {})))
    try:
        yield
    finally:
        _ASKING.reset(token)


def card_detail() -> str:
    a = _ASKING.get()
    return a.detail if a else ""


def card_scope() -> Mapping[str, object]:
    a = _ASKING.get()
    return a.scope if a else {}


def _tool() -> ToolContext | None:
    try:
        return current_tool_context()
    except RuntimeError:
        return None


def _error(resp: httpx.Response) -> K8sError:
    message = resp.reason_phrase
    try:
        message = resp.json().get("message") or message
    except (ValueError, AttributeError):
        pass
    return K8sError(f"{resp.status_code} {message}", resp.status_code)


def _denied(reason: str) -> K8sError:
    return K8sError(f"403 denied by the Scooter forge policy: {reason}", 403)


class KubeGateway:
    """The tools' path to every cluster: KubePolicy and the permissions, as the proxy applies them, then the credential.

    A tool call's requests are checked together, so one card covers them all. Outside a
    tool call (the ask hooks' own lookups), only reads that run as the broker go out.
    """

    def __init__(self, clusters: dict[str, ClusterConfig], links: dict[str, ClusterLink],
                 policy: KubePolicy) -> None:
        self._clusters = clusters
        self._links = links
        self._policy = policy
        self._http = {
            name: httpx.AsyncClient(transport=KubeTransport(link), base_url=f"https://{host_for(name)}",
                                    timeout=httpx.Timeout(30, read=120))
            for name, link in links.items()
        }

    async def authorize(self, cluster: str, calls: list[Call], *, redacted: bool = False) -> list[dict[str, str]]:
        """Each call's auth headers, once every one of them may go; K8sError 403 otherwise."""
        tool = _tool()
        parsed = [parse(c.method, c.path, c.query) for c in calls]
        verdicts = [self._policy.evaluate(cluster, r, via="mcp", redacted=redacted) for r in parsed]
        if denied := next((v for v in verdicts if not v.decision.allowed), None):
            raise _denied(denied.decision.reason)
        if tool is None:
            if any(v.impersonate for v in verdicts):
                raise _denied("only a tool call may write, exec or read Secrets")
        else:
            await self._permit(tool, cluster, calls, parsed, redacted)
        cid = tool.identity.conversation_id if tool else ""
        token = await self._links[cluster].token()
        return [auth_headers(token, self._clusters[cluster].impersonate, cid, v) for v in verdicts]

    async def _permit(self, tool: ToolContext, cluster: str, calls: list[Call], parsed: list[KubeRequest],
                      redacted: bool) -> None:
        perms = tool.provider.permissions
        if perms is None:
            # KubePolicy already closed what needs them.
            return
        checked = []
        for c, r in zip(calls, parsed):
            if redacted and r.secret and not r.write:
                # Values stay in the broker, so it is a read like any other.
                effect = perms.rule(f"{cluster}.read").on("mcp")
                if effect != "allow":
                    raise _denied(f"k8s:{cluster}.read is {effect} for tools (contribs.k8s.permissions)")
                continue
            checked.append(self._forge_request(tool, cluster, c))
        if not checked:
            return
        a = _ASKING.get()
        what = a.what if a else f"{checked[0].method} {checked[0].path}"
        d = await perms.check_all(checked, what)
        if not d.allowed:
            raise _denied(d.reason)

    def _forge_request(self, tool: ToolContext, cluster: str, c: Call) -> ForgeRequest:
        once = c.once_body if c.once_body is not None else c.body
        return ForgeRequest(
            identity=tool.identity, provider=tool.provider.name, via="mcp", method=c.method.upper(),
            host=host_for(cluster), path=c.path, query=c.query, kind="api", tool=tool.tool,
            # The API server reads parameters from the query alone.
            body_params={}, body_sha256=hashlib.sha256(once or b"").hexdigest(),
        )

    async def send(self, cluster: str, c: Call, headers: dict[str, str], *,
                   accept: str = "application/json") -> httpx.Response:
        headers = {**headers, "Accept": accept}
        if c.body is not None:
            headers["Content-Type"] = c.content_type
        url = f"{c.path}?{c.query}" if c.query else c.path
        resp = await self._http[cluster].request(c.method, url, content=c.body, headers=headers)
        if resp.status_code >= 400:
            raise _error(resp)
        return resp

    async def request(self, cluster: str, method: str, path: str, *, params: dict | None = None, body: Any = None,
                      content_type: str = "application/json", accept: str = "application/json",
                      redacted: bool = False) -> httpx.Response:
        c = call(method, path, params=params, body=body, content_type=content_type)
        headers = (await self.authorize(cluster, [c], redacted=redacted))[0]
        return await self.send(cluster, c, headers, accept=accept)

    async def lookup(self, cluster: str, path: str) -> dict:
        """A read the broker makes for itself, such as an ask hook's: as the broker, and not asked about."""
        c = Call("GET", path)
        v = self._policy.evaluate(cluster, parse(c.method, c.path), via="mcp")
        if not v.decision.allowed or v.impersonate:
            raise _denied(v.decision.reason or "the broker reads only what runs as itself")
        headers = auth_headers(await self._links[cluster].token(), None, "", v)
        return (await self.send(cluster, c, headers)).json()

    async def stream(self, cluster: str, path: str, query: list[tuple[str, str]]):
        """The URL, headers and TLS for a websocket to `path`, once the policy allows it."""
        q = urlencode(query)
        headers = (await self.authorize(cluster, [Call("GET", path, q)]))[0]
        conn = await self._links[cluster].current()
        base = conn.base
        scheme = "wss" if base.scheme == "https" else "ws"
        url = f"{scheme}://{base.netloc.decode('ascii')}{base.raw_path.decode('ascii').rstrip('/')}{path}?{q}"
        sslopt: dict[str, Any] = {"context": conn.ssl} if conn.ssl else {}
        if conn.endpoint.tls_server_name:
            sslopt["server_hostname"] = conn.endpoint.tls_server_name
        return url, headers, sslopt

    async def aclose(self) -> None:
        for c in self._http.values():
            await c.aclose()


def call(method: str, path: str, *, params: dict | None = None, body: Any = None,
         content_type: str = "application/json", once_body: Any = None) -> Call:
    params = {k: v for k, v in (params or {}).items() if v not in (None, "")}
    return Call(method, path, urlencode(params), None if body is None else json.dumps(body).encode(), content_type,
                None if once_body is None else json.dumps(once_body).encode())


def _path(res: Resource, namespace: str | None, name: str = "", sub: str = "") -> str:
    out = f"/apis/{res.api_version}" if "/" in res.api_version else f"/api/{res.api_version}"
    if res.namespaced and namespace:
        out += f"/namespaces/{quote(namespace, safe='')}"
    out += f"/{res.name}"
    if name:
        out += f"/{quote(name, safe='')}"
    return out + (f"/{sub}" if sub else "")


def _from_aggregated(items: list[dict]) -> list[Resource]:
    out = []
    for g in items:
        group = (g.get("metadata") or {}).get("name") or ""
        for i, v in enumerate(g.get("versions") or []):
            gv = f"{group}/{v['version']}" if group else v["version"]
            for r in v.get("resources") or []:
                kind = (r.get("responseKind") or {}).get("kind") or ""
                out.append(Resource(api_version=gv, kind=kind, name=r.get("resource") or "",
                                    namespaced=r.get("scope") == "Namespaced",
                                    short_names=tuple(r.get("shortNames") or ()), verbs=tuple(r.get("verbs") or ()),
                                    preferred=i == 0))
    return out


def _from_list(doc: dict, preferred: bool) -> list[Resource]:
    gv = doc.get("groupVersion") or ""
    return [
        Resource(api_version=gv, kind=r.get("kind") or "", name=r.get("name") or "",
                 namespaced=bool(r.get("namespaced")), short_names=tuple(r.get("shortNames") or ()),
                 verbs=tuple(r.get("verbs") or ()), preferred=preferred)
        for r in doc.get("resources") or []
    ]


class Kube:
    """One cluster, as the tools use it."""

    def __init__(self, gateway: KubeGateway, cluster: str) -> None:
        self._gw = gateway
        self._cluster = cluster
        self._found: tuple[float, list[Resource]] | None = None
        self._lock = asyncio.Lock()

    async def _call(self, method: str, path: str, **kw) -> httpx.Response:
        return await self._gw.request(self._cluster, method, path, **kw)

    async def _json(self, method: str, path: str, **kw) -> dict:
        return (await self._call(method, path, **kw)).json()

    # --- discovery ------------------------------------------------------------------

    async def api_resources(self) -> list[Resource]:
        async with self._lock:
            if self._found is None or time.monotonic() - self._found[0] > DISCOVERY_TTL:
                self._found = (time.monotonic(), await self._discover())
            found = self._found[1]
        out = {
            (r.api_version, r.kind): r for r in found
            if r.kind and "/" not in r.name and not r.kind.endswith("List")
        }
        return sorted(out.values(), key=lambda r: (r.api_version, r.kind))

    async def _discover(self) -> list[Resource]:
        core, apis = await asyncio.gather(self._json("GET", "/api", accept=_AGGREGATED),
                                          self._json("GET", "/apis", accept=_AGGREGATED))
        if core.get("kind") == apis.get("kind") == "APIGroupDiscoveryList":
            return _from_aggregated(core.get("items") or []) + _from_aggregated(apis.get("items") or [])
        wanted = [(f"/api/{v}", True) for v in core.get("versions") or []]
        for g in apis.get("groups") or []:
            pref = (g.get("preferredVersion") or {}).get("groupVersion")
            wanted += [(f"/apis/{v['groupVersion']}", v["groupVersion"] == pref) for v in g.get("versions") or []]
        docs = await asyncio.gather(*(self._json("GET", p) for p, _ in wanted), return_exceptions=True)
        out = []
        for (p, preferred), doc in zip(wanted, docs):
            if isinstance(doc, K8sError):
                # A down aggregated API (metrics, say) hides only itself.
                logger.warning("k8s discovery skipped a group", extra={"cluster": self._cluster, "path": p,
                                                                       "error": str(doc)})
                continue
            if isinstance(doc, BaseException):
                raise doc
            out += _from_list(doc, preferred)
        return out

    async def resource(self, kind: str, api_version: str = "") -> Resource:
        return resolve(await self.api_resources(), kind, api_version)

    # --- reads ----------------------------------------------------------------------

    async def list(self, res: Resource, namespace: str | None, *, label_selector: str = "",
                   field_selector: str = "", limit: int = 0, redacted: bool = False) -> list[dict]:
        """`redacted`: the caller hides Secret values, so the policy lets Secrets list."""
        got = await self._json("GET", _path(res, namespace), redacted=redacted, params={
            "labelSelector": label_selector, "fieldSelector": field_selector, "limit": limit or None,
        })
        return got.get("items") or []

    async def get(self, res: Resource, name: str, namespace: str | None, *, redacted: bool = False) -> dict:
        """`redacted` when the caller hides Secret values."""
        return await self._json("GET", _path(res, namespace, name), redacted=redacted)

    async def logs(self, pod: str, namespace: str, *, container: str = "", tail: int = 200,
                   since_seconds: int = 0, previous: bool = False) -> str:
        res = Resource("v1", "Pod", "pods", True)
        r = await self._call("GET", _path(res, namespace, pod, "log"), accept="*/*", params={
            "container": container, "tailLines": tail or None, "sinceSeconds": since_seconds or None,
            "previous": "true" if previous else None,
        })
        return r.text

    # --- writes ---------------------------------------------------------------------

    def _apply_call(self, res: Resource, body: dict, dry_run: bool) -> Call:
        meta = body.get("metadata") or {}
        ns = meta.get("namespace") if res.namespaced else None
        return call("PATCH", _path(res, ns, meta.get("name") or ""), body=body,
                    content_type="application/apply-patch+yaml",
                    params={"fieldManager": FIELD_MANAGER, "force": "false", "dryRun": _DRY if dry_run else None})

    async def apply(self, res: Resource, body: dict, *, dry_run: bool) -> dict:
        return (await self.apply_all([(res, body)], dry_run=dry_run))[0]

    async def apply_all(self, objs: list[tuple[Resource, dict]], *, dry_run: bool) -> list[dict]:
        """Server-side apply each object, checked as one request for approval."""
        calls = [self._apply_call(res, body, dry_run) for res, body in objs]
        headers = await self._gw.authorize(self._cluster, calls)
        return [(await self._gw.send(self._cluster, c, h)).json() for c, h in zip(calls, headers)]

    async def delete(self, res: Resource, name: str, namespace: str | None, *, dry_run: bool) -> None:
        await self._call("DELETE", _path(res, namespace, name),
                         body={"kind": "DeleteOptions", "apiVersion": "v1", "propagationPolicy": "Background"},
                         params={"dryRun": _DRY if dry_run else None})

    async def patch(self, res: Resource, name: str, namespace: str | None, patch: dict, *, dry_run: bool) -> None:
        await self._call("PATCH", _path(res, namespace, name), body=patch,
                         content_type="application/merge-patch+json",
                         params={"fieldManager": FIELD_MANAGER, "dryRun": _DRY if dry_run else None})

    async def restart(self, res: Resource, name: str, namespace: str | None, *, dry_run: bool) -> None:
        """Roll the pod template, as `kubectl rollout restart`; allow-once ignores the timestamp."""
        c = call("PATCH", _path(res, namespace, name), body=_restart_patch(_now()),
                 content_type="application/merge-patch+json", once_body=_restart_patch(""),
                 params={"fieldManager": FIELD_MANAGER, "dryRun": _DRY if dry_run else None})
        headers = (await self._gw.authorize(self._cluster, [c]))[0]
        await self._gw.send(self._cluster, c, headers)

    async def exec(self, pod: str, namespace: str, argv: list[str], *, container: str = "",
                   timeout: int = 60, limit: int = 64 * 1024) -> ExecResult:
        query = [("command", a) for a in argv] + [("stdout", "true"), ("stderr", "true")]
        if container:
            query.append(("container", container))
        path = _path(Resource("v1", "Pod", "pods", True), namespace, pod, "exec")
        url, headers, sslopt = await self._gw.stream(self._cluster, path, query)

        def run() -> ExecResult:
            ws = websocket.WebSocket(sslopt=sslopt, skip_utf8_validation=True)
            ws.connect(url, header=[f"{k}: {v}" for k, v in headers.items()]
                       + ["Sec-WebSocket-Protocol: v4.channel.k8s.io"])
            out, err, status, closed = bytearray(), bytearray(), None, False
            deadline = time.monotonic() + timeout
            try:
                while not closed and (left := deadline - time.monotonic()) > 0:
                    ws.settimeout(min(left, 1))
                    try:
                        op, data = ws.recv_data()
                    except websocket.WebSocketTimeoutException:
                        continue
                    except websocket.WebSocketConnectionClosedException:
                        closed = True
                        continue
                    if op == websocket.ABNF.OPCODE_CLOSE:
                        closed = True
                    elif data:
                        channel, body = data[0], data[1:]
                        if channel == 1 and len(out) < limit:
                            out += body
                        elif channel == 2 and len(err) < limit:
                            err += body
                        elif channel == 3:
                            status = body
            finally:
                ws.close()
            timed_out = not closed
            stderr = err[:limit].decode(errors="replace") + (f"\n[timed out after {timeout}s]" if timed_out else "")
            code = None if timed_out else _exit_code(status)
            return ExecResult(stdout=out[:limit].decode(errors="replace"), stderr=stderr, exit_code=code)

        try:
            return await asyncio.to_thread(run)
        except websocket.WebSocketBadStatusException as e:
            raise K8sError(f"{e.status_code} exec refused: {e.resp_body.decode(errors='replace') if e.resp_body else e}",
                           e.status_code) from None
        except (websocket.WebSocketException, OSError) as e:
            raise K8sError(f"exec failed: {e}") from None


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _restart_patch(at: str) -> dict:
    return {"spec": {"template": {"metadata": {"annotations": {"kubectl.kubernetes.io/restartedAt": at}}}}}


def _exit_code(status: bytes | None) -> int | None:
    """The exit code from the v4 error channel's Status; K8sError if the command never ran."""
    if status is None:
        return None
    try:
        doc = json.loads(status)
    except ValueError:
        return None
    if doc.get("status") == "Success":
        return 0
    for cause in (doc.get("details") or {}).get("causes") or []:
        if cause.get("reason") == "ExitCode":
            try:
                return int(cause.get("message"))
            except (TypeError, ValueError):
                return None
    # e.g. the executable isn't in the container's image.
    raise K8sError(f"exec failed: {doc.get('message') or doc.get('reason') or 'no reason given'}", doc.get("code"))


def resolve(resources: list[Resource], kind: str, api_version: str = "") -> Resource:
    """The one resource `kind` names; the core group wins a tie, else K8sError."""
    want = kind.strip().lower()
    hits = [
        r for r in resources
        if (not api_version or r.api_version == api_version)
        and (api_version or r.preferred)
        and want in (r.kind.lower(), r.name.lower(), *(s.lower() for s in r.short_names))
    ]
    groups = {r.api_version.rpartition("/")[0] for r in hits}
    if not hits:
        raise K8sError(f"no resource kind {kind!r}{f' in {api_version}' if api_version else ''}; see k8s_api_resources", 404)
    if len(groups) > 1:
        core = [r for r in hits if "/" not in r.api_version]
        if core:
            return core[0]
        raise K8sError(
            f"{kind!r} is ambiguous: " + ", ".join(sorted({f'{r.api_version} {r.kind}' for r in hits}))
            + "; pass api_version", 400,
        )
    return hits[0]
