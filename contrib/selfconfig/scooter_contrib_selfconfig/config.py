"""selfconfig settings, owned by this contrib."""

from __future__ import annotations

from scooter_lib.settings import ScooterBaseSettings


class SelfconfigSettings(ScooterBaseSettings):
    selfconfig_enabled: bool = False
