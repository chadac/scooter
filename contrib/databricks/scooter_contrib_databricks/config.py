"""databricks settings, read from the broker's DATABRICKS_* env."""

from __future__ import annotations

import json

from scooter_lib.settings import ScooterBaseSettings


class DatabricksSettings(ScooterBaseSettings):
    # JSON {name: host}.
    databricks_workspaces: str = "{}"
    # JSON {name: [app URL or "*"]}: Databricks Apps reached with that workspace's token.
    databricks_apps: str = "{}"
    # JSON [name]: workspaces reached only by path (agent-broker), not through the forge proxy.
    databricks_path_only: str = "[]"
    # JSON [name]: workspaces whose token is a personal access token, never refreshed.
    databricks_pat: str = "[]"
    databricks_tokens_dir: str = "/var/run/scooter/databricks"
    # The Secret mounted there: a refresh asks for key <workspace> of it.
    databricks_tokens_secret: str = "databricks-tokens"
    # JSON [contrib]: scooter-local's `contribs.<name>.local.refresh`, set by its preset.
    credential_refresh_contribs: str = "[]"
    # How long an approval lasts; 0 sends every call without asking.
    databricks_grant_minutes: int = 0

    @property
    def workspaces(self) -> dict[str, str]:
        raw = json.loads(self.databricks_workspaces or "{}")
        return {str(k): str(v).strip().rstrip("/") for k, v in raw.items() if str(v).strip()}

    @property
    def apps(self) -> dict[str, list[str]]:
        raw = json.loads(self.databricks_apps or "{}")
        return {str(k): [str(a).strip().rstrip("/") for a in v if str(a).strip()] for k, v in raw.items()}

    @property
    def refresh(self) -> bool:
        """Ask the host (`scooter.broker.credentialRefresh`) for a missing or expiring token."""
        return "databricks" in json.loads(self.credential_refresh_contribs or "[]")

    def refreshes(self, name: str) -> bool:
        """Whether workspace `name` asks the host for a new token: OAuth, with refresh on."""
        return self.refresh and name not in set(json.loads(self.databricks_pat or "[]"))

    @property
    def path_only(self) -> set[str]:
        return {str(n) for n in json.loads(self.databricks_path_only or "[]")}
