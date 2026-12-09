"""spinnaker settings, read from the broker's SPINNAKER_* env."""

from __future__ import annotations

from scooter_lib.settings import ScooterBaseSettings


class SpinnakerSettings(ScooterBaseSettings):
    spinnaker_gate_url: str = ""
    spinnaker_allow_writes: bool = False
    spinnaker_session_file: str = "/var/run/scooter/spinnaker/cookie"
