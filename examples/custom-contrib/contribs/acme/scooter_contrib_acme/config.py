"""acme settings, read from the broker's ACME_* env."""

from __future__ import annotations

from scooter_lib.settings import ScooterBaseSettings


class AcmeSettings(ScooterBaseSettings):
    acme_url: str = ""
    acme_token_file: str = "/var/run/scooter/acme/token"
