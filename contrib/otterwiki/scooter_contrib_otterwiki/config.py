"""otterwiki settings, owned by this contrib."""

from __future__ import annotations

from scooter_lib.settings import ScooterBaseSettings


class OtterwikiSettings(ScooterBaseSettings):
    # The wiki's in-cluster URL; empty disables the provider.
    otterwiki_url: str = ""
    # Where people open the wiki, for links in tool results.
    otterwiki_public_url: str = ""
    otterwiki_user_header: str = "x-forwarded-user"
    otterwiki_email_header: str = "x-forwarded-email"
