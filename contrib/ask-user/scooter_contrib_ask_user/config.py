"""ask-user settings, owned by this contrib."""

from __future__ import annotations

from scooter_lib.settings import ScooterBaseSettings


class AskUserSettings(ScooterBaseSettings):
    ask_user_enabled: bool = False


settings = AskUserSettings()
