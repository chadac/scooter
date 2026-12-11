"""Databricks providers: one per configured workspace, as databricks-<name>.

The factories are generated at import from DATABRICKS_WORKSPACES, since the
registry keys a factory by its __name__. `databricks` itself (the entry point the
contrib's name requires) mounts the approvals and grants when access is gated, and
is otherwise disabled.
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

import httpx

from scooter_broker_lib.approvals import Approvals, HostCards
from scooter_broker_lib.context import BrokerContext
from scooter_broker_lib.forge import ForgeHost, ForgeHosts
from scooter_broker_lib.grants import Grants
from scooter_broker_lib.registry import register_provider
from scooter_broker_lib.sources.file_token import FileTokenSource
from scooter_broker_lib.sources.refreshing import RefreshingTokenSource
from scooter_broker_lib.transports.http_proxy import HttpProxy
from scooter_broker_lib.types import Identity, Provider

from .config import DatabricksSettings
from .grants import DatabricksGrants, GrantPolicy, grant_approvals
from .store import GrantStore


@dataclass
class Gate:
    """The approvals and grants every workspace provider shares in one broker."""

    store: GrantStore
    approvals: Approvals
    owners: object


_GATES: dict[int, Gate] = {}

API_PREFIXES = ("/api/", "/serving-endpoints/")
# In a workspace's apps: every app the workspace lists when the broker starts.
ALL_APPS = "*"
DISCOVERY_TIMEOUT = 30.0
_BROKER = Identity(conversation_id="", namespace="", service_account="broker")
# Forge hosts claimed by workspaces, so a discovered app another workspace owns is left to it.
_CLAIMED: set[str] = set()

log = logging.getLogger(__name__)


def _hostname(url: str) -> str:
    return (urlsplit(url if "//" in url else f"//{url}").hostname or "").lower()


async def discover_apps(host_url: str, token: str, client: httpx.AsyncClient | None = None) -> list[str]:
    """The hosts of every Databricks App in the workspace, from GET /api/2.0/apps."""
    own = client is None
    client = client or httpx.AsyncClient(timeout=15.0)
    try:
        hosts: list[str] = []
        page = ""
        while True:
            r = await client.get(f"{host_url.rstrip('/')}/api/2.0/apps", params={"page_token": page} if page else None,
                                 headers={"Authorization": f"Bearer {token}"})
            r.raise_for_status()
            body = r.json()
            hosts += [h for h in (_hostname(a.get("url") or "") for a in body.get("apps") or []) if h]
            if not (page := body.get("next_page_token") or ""):
                return hosts
    finally:
        if own:
            await client.aclose()


def _discover_into(name: str, host_url: str, credential: FileTokenSource, forge: ForgeHosts):
    async def on_startup() -> None:
        async def run() -> list[str]:
            return await discover_apps(host_url, (await credential.get(_BROKER)).value.strip())

        try:
            found = await asyncio.wait_for(run(), DISCOVERY_TIMEOUT)
        except Exception as e:  # noqa: BLE001 - the workspace host and listed apps still work
            log.warning("databricks-%s: app discovery failed, intercepting listed apps only: %s", name, e)
            return
        have = {h.host for h in forge.hosts}
        new = [h for h in dict.fromkeys(found) if h not in have]
        if taken := [h for h in new if h in _CLAIMED]:
            log.info("databricks-%s: leaving %d apps to the workspaces that list them: %s", name, len(taken), taken)
        new = [h for h in new if h not in _CLAIMED]
        _CLAIMED.update(new)
        forge.hosts += [ForgeHost(h, api_prefixes=("/",)) for h in new]
        log.info("databricks-%s: intercepting %d discovered apps", name, len(new))

    return on_startup


def gate(ctx: BrokerContext | None, s: DatabricksSettings) -> Gate | None:
    if ctx is None or s.databricks_grant_minutes <= 0:
        return None
    if id(ctx) not in _GATES:
        store = GrantStore(ctx.contrib_store_config("databricks"))
        approvals = grant_approvals(store, s.databricks_grant_minutes)
        approvals.configure(ctx.store_config, HostCards(s.agent_host_url) if s.agent_host_url else None)
        _GATES[id(ctx)] = Gate(store, approvals, ctx.owners)
    return _GATES[id(ctx)]


def workspace_provider(
    name: str, host_url: str, tokens_dir: str, agent_host_url: str = "", gated: Gate | None = None,
    apps: list[str] | None = None, forge: bool = True, tokens_secret: str = "",
) -> Provider:
    """`tokens_secret` set: a missing, expiring or refused token is asked for as key `name` of it."""
    host = _hostname(host_url)
    apps = apps or []
    app_hosts = list(dict.fromkeys(h for h in (_hostname(a) for a in apps if a != ALL_APPS) if h))
    path = Path(tokens_dir) / name
    credential = RefreshingTokenSource.from_settings(path, tokens_secret, name) if tokens_secret else FileTokenSource(path)
    hosts = ForgeHosts(hosts=[ForgeHost(host, api_prefixes=API_PREFIXES)]
                       + [ForgeHost(h, api_prefixes=("/",)) for h in app_hosts])
    if host and forge:
        _CLAIMED.update(h.host for h in hosts.hosts)
    return Provider(
        name=f"databricks-{name}",
        forge_policy=GrantPolicy(name, gated.store, gated.approvals, gated.owners) if gated else None,
        credential=credential,
        transports=([hosts] if forge else []) + [HttpProxy(upstream=host_url, agent_host_url=agent_host_url)]
        if host else [],
        enabled=bool(host),
        # The mounted token as is: a broker start should not open a sign-in.
        on_startup=_discover_into(name, host_url, FileTokenSource(path), hosts) if host and forge and ALL_APPS in apps
        else None,
    )


def _register(name: str) -> None:
    def factory(ctx: BrokerContext | None = None) -> Provider:
        s = DatabricksSettings()
        return workspace_provider(name, s.workspaces[name], s.databricks_tokens_dir, s.agent_host_url, gate(ctx, s),
                                  s.apps.get(name), forge=name not in s.path_only,
                                  tokens_secret=s.databricks_tokens_secret if s.refreshes(name) else "")

    factory.__name__ = f"databricks_{name.replace('-', '_')}"
    register_provider(factory)


@register_provider
def databricks(ctx: BrokerContext | None = None) -> Provider:
    s = DatabricksSettings()
    g = gate(ctx, s) if s.workspaces else None
    transports = [g.approvals, Grants(contrib="databricks", source=DatabricksGrants(
        g.store, g.approvals, s.databricks_grant_minutes))] if g else []
    return Provider(name="databricks", credential=FileTokenSource(Path("/dev/null")), transports=transports,
                    enabled=g is not None)


for _name in DatabricksSettings().workspaces:
    _register(_name)
