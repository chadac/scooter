"""settings settings, owned by this contrib."""

from __future__ import annotations

from scooter_lib.settings import ScooterBaseSettings


class SettingsSettings(ScooterBaseSettings):
    settings_enabled: bool = False
    # The tabs settings_show may open, as JSON [{id, label}].
    settings_tabs: str = "[]"


settings = SettingsSettings()
