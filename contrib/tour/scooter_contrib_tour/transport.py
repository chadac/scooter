"""tour's onboarding routes, mounted under /tour/*.

    GET /user/tour           {intro, steps (each with its status), finished, conversation_id, dismissed, started}
                             conversation_id is null once that conversation is shared or has others' messages
    PUT /user/steps/{id}     {status: "done" | "skipped" | null}: mark a step, or clear the mark
    PUT /user/conversation   {conversation_id}: remember the user's "Getting started" conversation
    PUT /user/dismissed      {dismissed}: hide or show the checklist
    GET /getting-started     ?conversation_id=: {getting_started}, for agent-host's hooks only

/user/* is reached only through the /contrib-api relay, which names the user.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from fastapi import APIRouter, Body, Depends, HTTPException, Request

from scooter_broker_lib.owner import OwnerResolver
from scooter_broker_lib.roles import ADMIN, RoleDirectory
from scooter_broker_lib.types import AuthDependency, Identity, Provider
from scooter_broker_lib.user import user_grant
from scooter_broker_lib.user_secrets import UserGrant
from scooter_lib.svcauth import EMAIL_HEADER

from .steps import Step, finished, payload, statuses
from .store import STATUSES, TourStore


@dataclass
class Onboarding:
    store: TourStore | None = None
    steps: list[Step] = field(default_factory=list)
    intro: str = ""
    owners: OwnerResolver | None = None
    roles: RoleDirectory | None = None
    name: str = "tour"

    def _ready(self) -> TourStore:
        if self.store is None:
            raise HTTPException(status_code=503, detail="the tour is not configured")
        return self.store

    async def _usable(self, conversation_id: str | None, user: str) -> str | None:
        """The saved conversation, None once the tour can't run there."""
        if not conversation_id or self.owners is None:
            return conversation_id
        access = await self.owners.access(conversation_id)
        # Unknown access keeps it: the page drops deleted ones itself.
        if access is not None and access.acting_user != user:
            return None
        return conversation_id

    async def _remember_admin(self, request: Request, grant: UserGrant) -> None:
        """Only a browser's request carries the email roles are keyed by, so keep the answer for the agent."""
        if self.roles is None:
            return
        email = request.headers.get(EMAIL_HEADER, "")
        admin = ADMIN in await self.roles.roles_of(id=grant.user, email=email)
        await self._ready().set_admin(grant.user, admin)

    def routes(self, provider: Provider, authed: AuthDependency) -> APIRouter:
        router = APIRouter()
        grant_dep = user_grant(authed)

        @router.get("/user/tour")
        async def tour(request: Request, grant: UserGrant = Depends(grant_dep)) -> dict:
            store = self._ready()
            await self._remember_admin(request, grant)
            status = await statuses(self.steps, store, grant)
            user = await store.user(grant.user)
            return {
                "intro": self.intro,
                "steps": payload(self.steps, status),
                "finished": finished(self.steps, status),
                "conversation_id": await self._usable(user.conversation_id, grant.user) if user else None,
                "dismissed": bool(user and user.dismissed),
                "started": user is not None,
                "admin": bool(user and user.admin),
            }

        @router.put("/user/steps/{step_id}")
        async def mark(step_id: str, body: dict = Body(...), grant: UserGrant = Depends(grant_dep)) -> dict:
            if step_id not in {s.id for s in self.steps}:
                raise HTTPException(status_code=404, detail="no such step")
            status = body.get("status")
            if status is not None and status not in STATUSES:
                raise HTTPException(status_code=400, detail=f"status must be one of {', '.join(STATUSES)}, or null")
            await self._ready().mark(grant.user, step_id, status)
            return {"ok": True}

        @router.put("/user/conversation")
        async def conversation(request: Request, body: dict = Body(...), grant: UserGrant = Depends(grant_dep)) -> dict:
            cid = body.get("conversation_id")
            if not isinstance(cid, str) or not cid.strip():
                raise HTTPException(status_code=400, detail="conversation_id must be a string")
            await self._ready().set_conversation(grant.user, cid.strip())
            await self._remember_admin(request, grant)
            return {"ok": True}

        @router.get("/getting-started")
        async def getting_started(conversation_id: str = "", identity: Identity = Depends(authed)) -> dict:
            if not identity.is_approver:
                raise HTTPException(status_code=403, detail="only a platform service may ask")
            if not conversation_id:
                raise HTTPException(status_code=400, detail="conversation_id required")
            return {"getting_started": await self._ready().getting_started(conversation_id)}

        @router.put("/user/dismissed")
        async def dismissed(body: dict = Body(...), grant: UserGrant = Depends(grant_dep)) -> dict:
            await self._ready().dismiss(grant.user, bool(body.get("dismissed", True)))
            return {"ok": True}

        return router
