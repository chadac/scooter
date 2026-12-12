"""tour's onboarding routes, mounted under /tour/*.

    GET /user/tour           {intro, steps (each with its status), finished, conversation_id, dismissed, started}
                             conversation_id is null once that conversation is shared or has others' messages
    PUT /user/steps/{id}     {status: "done" | "skipped" | null}: mark a step, or clear the mark
    PUT /user/conversation   {conversation_id}: remember the user's "Getting started" conversation
    PUT /user/dismissed      {dismissed}: hide or show the checklist

/user/* is reached only through the /contrib-api relay, which names the user.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from fastapi import APIRouter, Body, Depends, HTTPException

from scooter_broker_lib.owner import OwnerResolver
from scooter_broker_lib.types import AuthDependency, Provider
from scooter_broker_lib.user import user_grant
from scooter_broker_lib.user_secrets import UserGrant

from .steps import Step, finished, payload, statuses
from .store import STATUSES, TourStore


@dataclass
class Onboarding:
    store: TourStore | None = None
    steps: list[Step] = field(default_factory=list)
    intro: str = ""
    owners: OwnerResolver | None = None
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

    def routes(self, provider: Provider, authed: AuthDependency) -> APIRouter:
        router = APIRouter()
        grant_dep = user_grant(authed)

        @router.get("/user/tour")
        async def tour(grant: UserGrant = Depends(grant_dep)) -> dict:
            store = self._ready()
            status = await statuses(self.steps, store, grant)
            user = await store.user(grant.user)
            return {
                "intro": self.intro,
                "steps": payload(self.steps, status),
                "finished": finished(self.steps, status),
                "conversation_id": await self._usable(user.conversation_id, grant.user) if user else None,
                "dismissed": bool(user and user.dismissed),
                "started": user is not None,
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
        async def conversation(body: dict = Body(...), grant: UserGrant = Depends(grant_dep)) -> dict:
            cid = body.get("conversation_id")
            if not isinstance(cid, str) or not cid.strip():
                raise HTTPException(status_code=400, detail="conversation_id must be a string")
            await self._ready().set_conversation(grant.user, cid.strip())
            return {"ok": True}

        @router.put("/user/dismissed")
        async def dismissed(body: dict = Body(...), grant: UserGrant = Depends(grant_dep)) -> dict:
            await self._ready().dismiss(grant.user, bool(body.get("dismissed", True)))
            return {"ok": True}

        return router
