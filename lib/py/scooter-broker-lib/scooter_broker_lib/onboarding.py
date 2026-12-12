"""The seam between the tour and the contribs whose onboarding steps it checks.

A contrib that declares a step in `onboarding.steps` may register a check saying
whether the user has already done it, e.g. github: "a GitHub account is linked". The
tour asks before offering the step, so something set up on /settings counts too.
Neither imports the other; a step with no check is never done until the user says so.
"""

from __future__ import annotations

import logging
from typing import Awaitable, Callable, Iterable

from scooter_lib.logging_config import format_error

from .user_secrets import UserGrant

logger = logging.getLogger(__name__)

Check = Callable[[UserGrant], Awaitable[bool]]

_checks: dict[str, Check] = {}


def register_check(step: str, check: Check) -> Check:
    """Say how to tell whether a user has done `step`, replacing any earlier check for it."""
    _checks[step] = check
    return check


def onboarding_check(step: str) -> Callable[[Check], Check]:
    """`register_check` as a decorator."""
    return lambda check: register_check(step, check)


async def done_steps(grant: UserGrant, steps: Iterable[str]) -> set[str]:
    """The steps among `steps` whose check says the grant's user has done them; a failing check counts as not done."""
    done: set[str] = set()
    for step in steps:
        check = _checks.get(step)
        if check is None:
            continue
        try:
            if await check(grant):
                done.add(step)
        except Exception as e:  # noqa: BLE001 - one contrib's outage must not hide the tour
            logger.warning("onboarding check failed", extra={"step": step, "error": format_error(e)})
    return done
