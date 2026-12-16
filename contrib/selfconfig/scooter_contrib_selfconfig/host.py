"""The agent-host's personal skills, read and written for one owner over its service-only routes."""

from __future__ import annotations

from dataclasses import dataclass

import httpx
from scooter_broker_lib.autolink import router_headers


@dataclass(frozen=True)
class Skill:
    name: str
    description: str
    body: str
    enabled: bool


class Rejected(Exception):
    """The agent-host refused the write; the message is its reason."""


@dataclass
class HostSkills:
    agent_host_url: str
    timeout: float = 10.0
    # For tests (httpx.MockTransport).
    transport: httpx.AsyncBaseTransport | None = None

    def _client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            base_url=self.agent_host_url.rstrip("/"), timeout=self.timeout, headers=router_headers(),
            transport=self.transport,
        )

    async def list(self, owner: str) -> tuple[list[Skill], list[str]]:
        """The owner's skills, and the deployment's skill names, which shadow theirs."""
        async with self._client() as c:
            r = await c.get("/internal/user-skills", params={"owner": owner})
        r.raise_for_status()
        body = r.json()
        skills = [Skill(s["name"], s["description"], s["body"], bool(s["enabled"])) for s in body.get("skills", [])]
        return skills, list(body.get("builtinNames", []))

    async def get(self, owner: str, name: str) -> Skill | None:
        skills, _ = await self.list(owner)
        return next((s for s in skills if s.name == name), None)

    async def put(self, owner: str, name: str, description: str, body: str) -> None:
        async with self._client() as c:
            r = await c.put(
                f"/internal/user-skills/{name}", params={"owner": owner}, json={"description": description, "body": body},
            )
        _check(r)

    async def delete(self, owner: str, name: str) -> bool:
        """False when the owner has no skill by that name."""
        async with self._client() as c:
            r = await c.delete(f"/internal/user-skills/{name}", params={"owner": owner})
        if r.status_code == 404:
            return False
        _check(r)
        return True


def _check(r: httpx.Response) -> None:
    if r.status_code == 400:
        raise Rejected(r.json().get("error") or "the agent-host refused it")
    r.raise_for_status()
