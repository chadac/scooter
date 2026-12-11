"""snowflake settings, read from the broker's SNOWFLAKE_* env."""

from __future__ import annotations

import json

from scooter_lib.settings import ScooterBaseSettings


class SnowflakeSettings(ScooterBaseSettings):
    snowflake_account_url: str = ""
    snowflake_tokens_dir: str = "/var/run/scooter/snowflake"
    # The Secret mounted there: a refresh asks for its key `token`.
    snowflake_tokens_secret: str = "snowflake-tokens"
    snowflake_role: str = ""
    snowflake_warehouse: str = ""
    snowflake_timeout: int = 300
    snowflake_max_rows: int = 10000
    # JSON [contrib]: scooter-local's `contribs.<name>.local.refresh`, set by its preset.
    credential_refresh_contribs: str = "[]"

    @property
    def refresh(self) -> bool:
        """Ask the host (`scooter.broker.credentialRefresh`) for a missing or refused token."""
        return "snowflake" in json.loads(self.credential_refresh_contribs or "[]")
