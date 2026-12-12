"""tour settings, owned by this contrib."""

from __future__ import annotations

from scooter_lib.settings import ScooterBaseSettings


class TourSettings(ScooterBaseSettings):
    tour_enabled: bool = False
    # The UI anchors, as JSON {id: {label, description}}.
    tour_anchors: str = "{}"
    # The onboarding steps in order, as contrib/onboarding.nix resolves them.
    tour_steps: str = "[]"
    # What the "Getting started" conversation opens with.
    tour_intro: str = ""


settings = TourSettings()
