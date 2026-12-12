"""The tour's steps and each one's status for a user."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from scooter_broker_lib.onboarding import done_steps
from scooter_broker_lib.user_secrets import UserGrant

from .store import TourStore


@dataclass(frozen=True)
class Step:
    id: str
    title: str
    why: str
    settings_tab: str | None = None
    anchor: str | None = None
    optional: bool = False

    @staticmethod
    def parse(row: dict[str, Any]) -> "Step":
        return Step(
            id=row["id"], title=row["title"], why=row["why"],
            settings_tab=row.get("settingsTab"), anchor=row.get("anchor"), optional=bool(row.get("optional")),
        )


async def statuses(steps: list[Step], store: TourStore, grant: UserGrant) -> dict[str, str]:
    """Step id -> 'done', 'skipped' or 'todo'. A passing check wins over what the user marked."""
    marked = await store.progress(grant.user)
    checked = await done_steps(grant, [s.id for s in steps])
    return {s.id: "done" if s.id in checked else marked.get(s.id, "todo") for s in steps}


def finished(steps: list[Step], status: dict[str, str]) -> bool:
    """Every required step is done or skipped."""
    return all(s.optional or status.get(s.id) != "todo" for s in steps)


def payload(steps: list[Step], status: dict[str, str]) -> list[dict[str, Any]]:
    return [
        {"id": s.id, "title": s.title, "why": s.why, "settingsTab": s.settings_tab, "anchor": s.anchor,
         "optional": s.optional, "status": status[s.id]}
        for s in steps
    ]
