"""tour settings, owned by this contrib."""

from __future__ import annotations

from scooter_lib.settings import ScooterBaseSettings


class TourSettings(ScooterBaseSettings):
    tour_enabled: bool = False
    # The UI anchors, as JSON {id: {label, description}}.
    tour_anchors: str = "{}"


settings = TourSettings()
