"""Jenkins provider: the controller behind the forge proxy and at /jenkins/*, signed with a session cookie."""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

from scooter_broker_lib.forge import READ_ONLY_METHODS, Decision, ForgeHost, ForgeHosts, ForgeRequest, decoded_path
from scooter_broker_lib.registry import register_provider
from scooter_broker_lib.sources.file_token import FileTokenSource
from scooter_broker_lib.transports.http_proxy import HttpProxy
from scooter_broker_lib.types import Provider

from .config import JenkinsSettings

# The segment after these is a name the user chose, not a route.
NAMED_BY = frozenset({"job", "view"})
BUILD_ALIASES = frozenset({
    "lastBuild", "lastCompletedBuild", "lastSuccessfulBuild", "lastFailedBuild",
    "lastStableBuild", "lastUnstableBuild", "lastUnsuccessfulBuild",
})
API = frozenset({"json", "xml"})
WFAPI_BUILD = frozenset({"describe", "changesets", "artifacts"})
WFAPI_NODE = frozenset({"describe", "log"})
# Jenkins writes a `/` inside a job or branch name as %252F: Jetty decodes it once to a
# literal %2F, which Stapler then reads as part of the name.
_NAME_SLASH = re.compile("%252f", re.IGNORECASE)
_HOW = "ask the user to do it in Jenkins, or to allow writes for this deployment"
_READABLE = ("only job and build pages, api/json|xml, console logs, pipeline stages (wfapi), "
             "test reports, artifacts, the queue and whoAmI are readable")


def _name_ok(segment: str) -> bool:
    pieces = _NAME_SLASH.split(segment)
    return all((d := decoded_path("/" + p)) is not None and d[1:] not in ("", ".", "..") for p in pieces)


def jenkins_segments(path: str, base: str = "") -> list[str] | None:
    """The path's decoded segments below `base`, names after `job/` and `view/` kept raw; None if ambiguous.

    Each segment goes through `decoded_path`, so encoded separators, `;`, `\\` and dot
    segments refuse it; a name may also carry Jenkins's own `%252F`.
    """
    base = base.rstrip("/")
    if base:
        if path != base and not path.startswith(base + "/"):
            return None
        path = path[len(base):]
    raw = path.strip("/").split("/") if path.strip("/") else []
    segments: list[str] = []
    chain, name_next = True, False
    for seg in raw:
        if name_next:
            if not _name_ok(seg):
                return None
            segments.append(seg)
            name_next = False
            continue
        d = decoded_path("/" + seg)
        if d is None or d == "/":
            return None
        name_next = chain and d[1:] in NAMED_BY
        chain = name_next
        segments.append(d[1:])
    return segments


def _readable(segments: list[str]) -> bool:
    """Whether the decoded segments are on the read allowlist."""
    i, in_job = 0, False
    while i + 1 < len(segments) and segments[i] in NAMED_BY:
        in_job = segments[i] == "job"
        i += 2
    rest = segments[i:]
    if not rest:
        return True
    if rest[0] == "api":
        return len(rest) == 2 and rest[1] in API
    if i == 0:
        return (
            rest in (["queue", "api", "json"], ["queue", "api", "xml"], ["whoAmI", "api", "json"], ["whoAmI", "api", "xml"])
            or (len(rest) == 5 and rest[:2] == ["queue", "item"] and rest[2].isdigit() and rest[3] == "api" and rest[4] in API)
        )
    if not in_job:
        return False
    if rest == ["wfapi", "runs"]:
        return True
    if not (rest[0].isdigit() or rest[0] in BUILD_ALIASES):
        return False
    tail = rest[1:]
    return (
        tail == []
        or (len(tail) == 2 and tail[0] == "api" and tail[1] in API)
        or tail == ["consoleText"]
        or tail == ["logText", "progressiveText"]
        or (len(tail) == 2 and tail[0] == "wfapi" and tail[1] in WFAPI_BUILD)
        or (len(tail) == 5 and tail[:2] == ["execution", "node"] and tail[2].isdigit()
            and tail[3] == "wfapi" and tail[4] in WFAPI_NODE)
        or tail[:1] == ["testReport"]
        or (tail[:1] == ["artifact"] and len(tail) > 1)
    )


@dataclass(frozen=True)
class JenkinsPolicy:
    """An allowlist of reads; with allow_writes, anything but logout and ambiguous paths."""

    allow_writes: bool = False
    base: str = ""

    async def check(self, request: ForgeRequest) -> Decision:
        what = f"{request.method} {request.path}"
        segments = jenkins_segments(request.path, self.base)
        if segments is None:
            return Decision.deny(f"{what} refused: send a plain path, without encoding, `;` or dot segments")
        if segments[:1] == ["logout"]:
            return Decision.deny(f"{what} refused: it would sign every conversation out of Jenkins")
        if self.allow_writes:
            return Decision.allow("writes allowed")
        # A trigger token starts builds through GETs on several plugins' endpoints.
        if any(k.lower() == "token" for k, _ in parse_qsl(request.query, keep_blank_values=True)):
            return Decision.deny(f"Jenkins is read-only here ({what}?token= refused, it triggers builds): {_HOW}")
        if request.method.upper() not in READ_ONLY_METHODS:
            return Decision.deny(f"Jenkins is read-only here ({what} refused): {_HOW}")
        if not _readable(segments):
            return Decision.deny(f"Jenkins is read-only here ({what} refused, {_READABLE}): {_HOW}")
        return Decision.allow("read")


@register_provider
def jenkins() -> Provider:
    s = JenkinsSettings()
    url = s.jenkins_url.strip().rstrip("/")
    parts = urlsplit(url)
    host = parts.hostname or ""
    return Provider(
        name="jenkins",
        credential=FileTokenSource(Path(s.jenkins_session_file), kind="header", header_name="Cookie"),
        transports=[
            ForgeHosts(hosts=[ForgeHost(host, api_prefixes=("/",))]),
            HttpProxy(upstream=url, agent_host_url=s.agent_host_url),
        ] if host else [],
        enabled=bool(host),
        forge_policy=JenkinsPolicy(allow_writes=s.jenkins_allow_writes, base=parts.path),
    )
