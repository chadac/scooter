"""Spinnaker provider: Gate behind the forge proxy and at /spinnaker/*, signed with a session cookie."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

from scooter_broker_lib.forge import Decision, ForgeHost, ForgeHosts, ForgeRequest, MethodAllowList, decoded_path
from scooter_broker_lib.registry import register_provider
from scooter_broker_lib.sources.file_token import FileTokenSource
from scooter_broker_lib.transports.http_proxy import HttpProxy
from scooter_broker_lib.types import Provider

from .config import SpinnakerSettings

ASK = "ask the user to do it in Spinnaker, or to allow writes for this deployment"
READ_ONLY = MethodAllowList.read_only(label="Spinnaker")


def gate_segments(path: str, base: str = "") -> list[str] | None:
    """The decoded path's lowercased segments below `base`, or None if Gate could read it differently."""
    decoded = decoded_path(path)
    if decoded is None:
        return None
    segments = [s.lower() for s in decoded.split("/") if s]
    prefix = [s.lower() for s in base.split("/") if s]
    if segments[: len(prefix)] == prefix:
        segments = segments[len(prefix):]
    return segments


def _acts(segments: list[str]) -> str | None:
    """Why a GET on these segments acts, or None if it only reads."""
    if segments[:1] == ["proxies"]:
        return "/proxies/ forwards to backends the operator configured"
    if any(s.startswith(("evaluateexpression", "evaluatevariables")) for s in segments):
        return "evaluating an expression runs it inside Spinnaker"
    return None


def _logout(segments: list[str]) -> bool:
    # Gate logs out on any method at /auth/logout (CSRF is off), ending the shared session.
    return segments[:1] == ["auth"] and len(segments) > 1 and segments[1].startswith("logout")


@dataclass(frozen=True)
class GatePolicy:
    """Reads only unless allow_writes; logout and ambiguous paths are refused either way."""

    allow_writes: bool = False
    base: str = ""

    async def check(self, request: ForgeRequest) -> Decision:
        what = f"{request.method} {request.path}"
        segments = gate_segments(request.path, self.base)
        if segments is None:
            return Decision.deny(f"{what} refused: send a plain path, without encoding, `;` or dot segments")
        if _logout(segments):
            return Decision.deny(f"{what} refused: it would sign every conversation out of Spinnaker")
        if self.allow_writes:
            return Decision.allow("writes allowed")
        if not (d := await READ_ONLY.check(request)).allowed:
            return Decision.deny(f"Spinnaker is read-only here ({d.reason}): {ASK}")
        if reason := _acts(segments):
            return Decision.deny(f"Spinnaker is read-only here ({what} refused, {reason}): {ASK}")
        return Decision.allow("read")


@register_provider
def spinnaker() -> Provider:
    s = SpinnakerSettings()
    url = s.spinnaker_gate_url.strip().rstrip("/")
    parts = urlsplit(url)
    host = parts.hostname or ""
    return Provider(
        name="spinnaker",
        credential=FileTokenSource(Path(s.spinnaker_session_file), kind="header", header_name="Cookie"),
        transports=[
            ForgeHosts(hosts=[ForgeHost(host, api_prefixes=("/",))]),
            HttpProxy(upstream=url, agent_host_url=s.agent_host_url),
        ] if host else [],
        enabled=bool(host),
        forge_policy=GatePolicy(allow_writes=s.spinnaker_allow_writes, base=parts.path),
    )
