"""The onboarding-check seam: registered checks answer per user, and a failing one counts as not done."""

from __future__ import annotations

import pytest

from scooter_broker_lib import onboarding
from scooter_broker_lib.user_secrets import _mint

ALICE = _mint("alice", "settings-session")


@pytest.fixture(autouse=True)
def _clean():
    saved = dict(onboarding._checks)
    yield
    onboarding._checks.clear()
    onboarding._checks.update(saved)


async def test_only_steps_whose_check_passes_are_done():
    @onboarding.onboarding_check("github")
    async def linked(grant) -> bool:
        return grant.user == "alice"

    onboarding.register_check("ssh-key", lambda grant: _false())
    assert await onboarding.done_steps(ALICE, ["github", "ssh-key", "unchecked"]) == {"github"}


async def test_a_failing_check_counts_as_not_done():
    @onboarding.onboarding_check("github")
    async def broken(grant) -> bool:
        raise RuntimeError("forge down")

    @onboarding.onboarding_check("commits")
    async def fine(grant) -> bool:
        return True

    assert await onboarding.done_steps(ALICE, ["github", "commits"]) == {"commits"}


async def _false() -> bool:
    return False
