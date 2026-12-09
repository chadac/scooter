"""Authorization seam: the broker's policy enforcement point, backed by OpenFGA when
configured and the in-process EntryAuthorizer otherwise.

The rest of the broker depends only on the `Authorizer` protocol, which lives with the
stand-ins in scooter_broker_lib.authz so a provider can be typed against it; the OpenFGA
implementation stays here and the app hands the built authorizer to each provider via
BrokerContext.
"""

from __future__ import annotations

import json
import logging

from scooter_broker_lib.authz import Authorizer, EntryAuthorizer, NoopAuthorizer, Tuple, user_object
from scooter_broker_lib.roles import RoleDirectory

__all__ = [
    "Authorizer",
    "EntryAuthorizer",
    "NoopAuthorizer",
    "FgaAuthorizer",
    "authorizer_from_settings",
    "model_from_types",
    "user_object",
]

logger = logging.getLogger(__name__)

# The core types every model has; contribs add theirs through FGA_TYPES.
CORE_TYPES: dict[str, dict[str, list[str]]] = {
    "user": {},
    "role": {"member": ["user", "role#member"]},
}

READ_PAGE_SIZE = 100


def model_from_types(types: dict[str, dict[str, list[str]]]) -> dict:
    """An OpenFGA 1.1 model in which every relation is directly assignable to the listed user types."""
    defs = []
    for name in sorted(types):
        rels = types[name]
        d: dict = {"type": name}
        if rels:
            d["relations"] = {r: {"this": {}} for r in sorted(rels)}
            d["metadata"] = {"relations": {r: {"directly_related_user_types": [
                _user_type(u) for u in sorted(rels[r])
            ]} for r in sorted(rels)}}
        defs.append(d)
    return {"schema_version": "1.1", "type_definitions": defs}


def _user_type(ref: str) -> dict:
    t, _, rel = ref.partition("#")
    return {"type": t, "relation": rel} if rel else {"type": t}


def _types_of(type_definitions: list[dict]) -> dict[str, dict[str, list[str]]] | None:
    """The {type: {relation: [user types]}} a model grants, or None if it uses anything but direct assignment."""
    out: dict[str, dict[str, list[str]]] = {}
    for d in type_definitions:
        rels = d.get("relations") or {}
        meta = ((d.get("metadata") or {}).get("relations")) or {}
        out[d["type"]] = {}
        for r, body in rels.items():
            if set(k for k, v in body.items() if v is not None) != {"this"}:
                return None
            users = (meta.get(r) or {}).get("directly_related_user_types") or []
            out[d["type"]][r] = sorted(
                f"{u['type']}#{u['relation']}" if u.get("relation") else u["type"] for u in users
            )
    return out


def merged_types(extra_json: str) -> dict[str, dict[str, list[str]]]:
    """CORE_TYPES plus the contribs' FGA_TYPES JSON; a relation both name takes the union of user types."""
    types = {t: {r: list(us) for r, us in rels.items()} for t, rels in CORE_TYPES.items()}
    for t, rels in (json.loads(extra_json or "{}") or {}).items():
        mine = types.setdefault(t, {})
        for r, us in rels.items():
            mine[r] = sorted(set(mine.get(r, [])) | set(us))
    return {t: {r: sorted(us) for r, us in rels.items()} for t, rels in types.items()}


class FgaAuthorizer:
    """OpenFGA-backed authorizer, importing the SDK lazily so it is only needed when FGA is enabled."""

    def __init__(
        self,
        *,
        api_url: str,
        store_id: str,
        model_id: str | None = None,
        types: dict[str, dict[str, list[str]]] | None = None,
    ) -> None:
        self._api_url = api_url
        self._store_id = store_id
        self._model_id = model_id
        self._types = types
        self._client = None

    def _ensure_client(self):
        if self._client is None:
            from openfga_sdk import ClientConfiguration, OpenFgaClient

            cfg = ClientConfiguration(
                api_url=self._api_url,
                store_id=self._store_id,
                authorization_model_id=self._model_id,
            )
            self._client = OpenFgaClient(cfg)
        return self._client

    async def ensure_model(self) -> str | None:
        """Write Scooter's model if the latest differs; a pinned model wins."""
        if self._model_id or self._types is None:
            return self._model_id
        from openfga_sdk import WriteAuthorizationModelRequest

        client = self._ensure_client()
        want = {t: {r: sorted(us) for r, us in rels.items()} for t, rels in self._types.items()}
        latest_id = None
        try:
            res = await client.read_latest_authorization_model()
            model = getattr(res, "authorization_model", None)
            if model is not None:
                latest_id = model.id
                have = _types_of([td.to_dict() for td in model.type_definitions or []])
                if have == want:
                    client.set_authorization_model_id(latest_id)
                    return latest_id
        except Exception:
            logger.info("no readable authorization model; writing Scooter's")
        body = model_from_types(want)
        res = await client.write_authorization_model(WriteAuthorizationModelRequest(
            schema_version=body["schema_version"], type_definitions=body["type_definitions"],
        ))
        client.set_authorization_model_id(res.authorization_model_id)
        logger.info("wrote the authorization model", extra={
            "fga_model_id": res.authorization_model_id, "replaced_model_id": latest_id,
        })
        return res.authorization_model_id

    async def check(self, *, user: str, relation: str, obj: str) -> bool:
        from openfga_sdk.client.models import ClientCheckRequest

        client = self._ensure_client()
        try:
            res = await client.check(ClientCheckRequest(user=user, relation=relation, object=obj))
            return bool(getattr(res, "allowed", False))
        except Exception:
            # A permission gate fails closed.
            logger.exception(
                "OpenFGA check failed; denying",
                extra={"fga_object": obj, "relation": relation, "fga_user": user},
            )
            return False

    async def grant(self, *, user: str, relation: str, obj: str) -> None:
        from openfga_sdk.client.models import (
            ClientTuple,
            ClientWriteRequest,
            ClientWriteRequestOnDuplicateWrites,
            ConflictOptions,
        )

        # Ignore duplicates server-side; startup re-seeding rewrites existing tuples.
        await self._ensure_client().write(
            ClientWriteRequest(writes=[ClientTuple(user=user, relation=relation, object=obj)]),
            options={"conflict": ConflictOptions(
                on_duplicate_writes=ClientWriteRequestOnDuplicateWrites.IGNORE,
            )},
        )

    async def revoke(self, *, user: str, relation: str, obj: str) -> None:
        from openfga_sdk.client.models import (
            ClientTuple,
            ClientWriteRequest,
            ClientWriteRequestOnMissingDeletes,
            ConflictOptions,
        )

        await self._ensure_client().write(
            ClientWriteRequest(deletes=[ClientTuple(user=user, relation=relation, object=obj)]),
            options={"conflict": ConflictOptions(
                on_missing_deletes=ClientWriteRequestOnMissingDeletes.IGNORE,
            )},
        )

    async def read(self, *, relation: str, object_type: str) -> list[Tuple]:
        from openfga_sdk import ReadRequestTupleKey

        # A type-only read needs a user, so filter here.
        client = self._ensure_client()
        prefix = f"{object_type}:"
        out: list[Tuple] = []
        token = None
        while True:
            opts: dict = {"page_size": READ_PAGE_SIZE}
            if token:
                opts["continuation_token"] = token
            res = await client.read(ReadRequestTupleKey(), opts)
            for t in res.tuples or []:
                k = t.key
                if k.relation == relation and k.object.startswith(prefix):
                    out.append((k.user, k.relation, k.object))
            token = res.continuation_token
            if not token:
                return out


def authorizer_from_settings(settings, roles: RoleDirectory | None = None) -> Authorizer:
    """OpenFGA when enabled; otherwise the in-process EntryAuthorizer, or allow-all without a role directory."""
    if getattr(settings, "fga_enabled", False) and getattr(settings, "fga_api_url", "") and getattr(settings, "fga_store_id", ""):
        return FgaAuthorizer(
            api_url=settings.fga_api_url,
            store_id=settings.fga_store_id,
            model_id=getattr(settings, "fga_authorization_model_id", "") or None,
            types=merged_types(getattr(settings, "fga_types", "") or "{}"),
        )
    if roles is not None:
        return EntryAuthorizer(roles)
    return NoopAuthorizer()
