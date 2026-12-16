"""Commit identities: Chad has one, Dana none, and the deployment's bot one."""

from __future__ import annotations

import pytest

from scooter_broker_lib import commit_identity
from scooter_broker_lib.commit_identity import Person

BOT = Person("scooter[bot]", "bot@example.com")
CHAD = Person("Chad", "chad@example.com")


async def _chosen(user: str) -> Person | None:
    return CHAD if user == "chadac" else None


async def _bot(user: str | None) -> Person | None:
    return BOT if user is None else None


@pytest.fixture(autouse=True)
def identities():
    commit_identity.provide_chosen(_chosen)
    commit_identity.register_commit_identity(_bot)
    yield
    commit_identity.provide_chosen(None)
    commit_identity._sources.clear()


@pytest.fixture
def no_bot():
    commit_identity._sources.clear()
