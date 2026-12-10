from __future__ import annotations

import copy
import json
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from pathlib import Path

import httpx
import pytest

from scooter_broker_lib.authz import EntryAuthorizer
from scooter_broker_lib.forge import AllOf
from scooter_broker_lib.mcp import ToolContext, tool_context
from scooter_broker_lib.permission_asks import PermissionAsks
from scooter_broker_lib.permissions import Permissions
from scooter_broker_lib.testing import create_schema, sqlite_config
from scooter_broker_lib.types import Identity, Provider
from scooter_contrib_k8s import mcp_tools
from scooter_contrib_k8s.auth import Endpoint
from scooter_contrib_k8s.config import ClusterConfig
from scooter_contrib_k8s.forge import ClusterLink, KubePolicy
from scooter_contrib_k8s.hooks import KubeHooks
from scooter_contrib_k8s.kube import ExecResult, K8sError, Kube, KubeGateway, Resource, card_detail, resolve
from scooter_contrib_k8s.service import Cluster, K8sService
from scooter_schema.broker import Base

# contribs.k8s.permissions for one cluster, `home`, as Nix renders it (examples/check.nix keeps it current).
CATALOG = json.loads((Path(__file__).parent / "catalog.json").read_text())
IDENT = Identity(conversation_id="conv", namespace="ns", service_account="sandbox")
OWNER = "alice"

RESOURCES = [
    Resource("v1", "Pod", "pods", True, ("po",)),
    Resource("v1", "Secret", "secrets", True),
    Resource("v1", "ConfigMap", "configmaps", True, ("cm",)),
    Resource("v1", "Event", "events", True, ("ev",)),
    Resource("v1", "Namespace", "namespaces", False, ("ns",)),
    Resource("events.k8s.io/v1", "Event", "events", True, ("ev",)),
    Resource("apps/v1", "Deployment", "deployments", True, ("deploy",)),
]


def merge(a: dict, b: dict) -> dict:
    out = copy.deepcopy(a)
    for k, v in b.items():
        out[k] = merge(out.get(k) or {}, v) if isinstance(v, dict) else copy.deepcopy(v)
    return out


@dataclass
class FakeKube:
    """One cluster in memory, objects by (kind, namespace, name), for the service's own logic."""

    objects: dict[tuple, dict] = field(default_factory=dict)
    #: (verb, dry_run, card detail) for every write.
    calls: list[tuple] = field(default_factory=list)
    #: Raised by every dry run, as validation or admission would.
    dry_run_error: K8sError | None = None
    #: Raised by every real write, as the permissions do when they ask.
    write_error: K8sError | None = None
    version: int = 0

    def add(self, obj: dict) -> None:
        m = obj["metadata"]
        self.objects[(obj["kind"], m.get("namespace"), m["name"])] = obj

    async def api_resources(self):
        return RESOURCES

    async def resource(self, kind, api_version=""):
        return resolve(RESOURCES, kind, api_version)

    def _find(self, res, name, namespace):
        obj = self.objects.get((res.kind, namespace, name))
        if obj is None:
            raise K8sError(f'404 {res.name} "{name}" not found', 404)
        return obj

    async def list(self, res, namespace, *, label_selector="", field_selector="", limit=0, redacted=False):
        return [copy.deepcopy(o) for (k, ns, _), o in self.objects.items()
                if k == res.kind and (namespace is None or ns == namespace)]

    async def get(self, res, name, namespace, *, redacted=False):
        if not redacted:
            self._write("get", False)
        return copy.deepcopy(self._find(res, name, namespace))

    async def logs(self, pod, namespace, **kw):
        self._find(Resource("v1", "Pod", "pods", True), pod, namespace)
        return "line 1\nline 2\n"

    def _write(self, verb, dry_run):
        self.calls.append((verb, dry_run, card_detail()))
        if dry_run and self.dry_run_error:
            raise self.dry_run_error
        if not dry_run and self.write_error:
            raise self.write_error

    async def apply(self, res, body, *, dry_run):
        return (await self.apply_all([(res, body)], dry_run=dry_run))[0]

    async def apply_all(self, objs, *, dry_run):
        self._write("apply", dry_run)
        out = []
        for res, body in objs:
            m = body["metadata"]
            o = merge(self.objects.get((res.kind, m.get("namespace"), m["name"]), {}), body)
            if not dry_run:
                self.version += 1
                o["metadata"]["resourceVersion"] = str(self.version)
                self.add(o)
            out.append(copy.deepcopy(o))
        return out

    async def delete(self, res, name, namespace, *, dry_run):
        self._find(res, name, namespace)
        self._write("delete", dry_run)
        if not dry_run:
            del self.objects[(res.kind, namespace, name)]

    async def patch(self, res, name, namespace, patch, *, dry_run):
        out = merge(self._find(res, name, namespace), patch)
        self._write("patch", dry_run)
        if not dry_run:
            self.add(out)

    async def restart(self, res, name, namespace, *, dry_run):
        self._find(res, name, namespace)
        self._write("restart", dry_run)

    async def exec(self, pod, namespace, argv, **kw):
        self._write("exec", False)
        return ExecResult(stdout=f"ran {' '.join(argv)}\n", stderr="", exit_code=0)


@pytest.fixture
def kube():
    k = FakeKube()
    k.add({"apiVersion": "apps/v1", "kind": "Deployment",
           "metadata": {"name": "web", "namespace": "default", "managedFields": [{"manager": "x"}]},
           "spec": {"replicas": 2, "template": {"metadata": {}, "spec": {}}}, "status": {"readyReplicas": 2}})
    k.add({"apiVersion": "v1", "kind": "Secret", "type": "Opaque",
           "metadata": {"name": "db", "namespace": "default",
                        "annotations": {"kubectl.kubernetes.io/last-applied-configuration": '{"data":{"password":"aHVudGVyMg=="}}'}},
           "data": {"password": "aHVudGVyMg==", "user": "YWRtaW4="}})
    k.add({"apiVersion": "v1", "kind": "Pod", "metadata": {"name": "web-1", "namespace": "default"},
           "spec": {}, "status": {"phase": "Running"}})
    return k


@pytest.fixture
def configured(kube):
    clusters = {
        "home": Cluster(ClusterConfig(name="home", auth={"type": "inCluster"}), kube),
        "prod": Cluster(ClusterConfig(name="prod", auth={"type": "inCluster"}, impersonate="scooter-k8s"), FakeKube()),
    }
    svc = K8sService(clusters)
    mcp_tools.configure(svc)
    yield svc
    mcp_tools.configure(None)


def ctx(conversation: str = "conv", provider: Provider | None = None, tool: str | None = None) -> ToolContext:
    return ToolContext(
        identity=replace(IDENT, conversation_id=conversation),
        provider=provider or Provider(name="k8s", transports=[]),
        upstream=None,  # type: ignore[arg-type]
        links=None,  # type: ignore[arg-type]
        tool=tool,
    )


# --- the real path: KubeGateway, KubePolicy and the permissions, against a fake API server ---


class FakeAuth:
    ttl = None

    async def endpoint(self):
        return Endpoint(server="https://10.0.0.1:6443/base", token="real-token")


class Api:
    """A fake API server: records each request and answers from `routes`, by path."""

    def __init__(self) -> None:
        self.seen: list[httpx.Request] = []
        self.routes: dict[str, dict | httpx.Response] = {}

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.seen.append(request)
        got = self.routes.get(request.url.path.removeprefix("/base"))
        if isinstance(got, httpx.Response):
            return got
        return httpx.Response(200, json=got if got is not None else {"kind": "Thing", "metadata": {"name": "x"}, "items": []})

    def writes(self) -> list[httpx.Request]:
        return [r for r in self.seen if r.method != "GET"]


class Cards:
    def __init__(self) -> None:
        self.raised: list[dict] = []

    async def raise_(self, conversation_id, contrib, card):
        self.raised.append(card)

    async def withdraw(self, conversation_id, contrib, request_id):
        pass


class _Owners:
    async def access(self, conversation_id):
        return type("A", (), {"owner": OWNER})()


@dataclass
class Stack:
    api: Api
    cards: Cards
    asks: PermissionAsks
    provider: Provider
    kube: Kube

    @contextmanager
    def tool(self, name: str = "k8s_apply"):
        with tool_context(ctx(provider=self.provider, tool=name)):
            yield

    def card_id(self, err: K8sError) -> str:
        return str(err).split("ask:", 1)[1].split()[0]


async def make_stack(*, enforced: bool = True, rules: dict | None = None) -> Stack:
    api, cards = Api(), Cards()
    cfg = {"home": ClusterConfig(name="home", auth={"type": "inCluster"}, impersonate="scooter-k8s")}
    links = {"home": ClusterLink(FakeAuth(), inner=httpx.MockTransport(api))}
    policy = KubePolicy(cfg, enforced=enforced)
    gateway = KubeGateway(cfg, links, policy)
    asks = PermissionAsks.build(sqlite_config(), _Owners(), EntryAuthorizer(None), cards)  # type: ignore[arg-type]
    await create_schema(asks.approvals, Base)
    doc = {**CATALOG, "rules": {**CATALOG["rules"], **(rules or {})}}
    perms = replace(Permissions.from_json("k8s", doc), asker=asks, hooks=KubeHooks(gateway))
    asks.perms = {"k8s": perms}
    provider = Provider(name="k8s", transports=[], permissions=perms if enforced else None,
                        forge_policy=AllOf((policy, perms)) if enforced else policy)
    return Stack(api, cards, asks, provider, Kube(gateway, "home"))


@pytest.fixture
async def stack():
    s = await make_stack()
    yield s
    await s.asks.approvals._engine.dispose()
