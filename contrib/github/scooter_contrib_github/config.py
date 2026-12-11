"""GitHub settings, owned by this contrib; the deployment-wide trigger policy is read through scooter_webhooks_lib.policy instead."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from typing import Any, Literal

from scooter_lib.settings import ScooterBaseSettings


DEFAULT = "default"


def profile_env(name: str, what: str) -> str:
    """The env var holding one of a profile's secrets: ("ghes-a", "TOKEN") -> GITHUB_PROFILE_GHES_A_TOKEN."""
    return f"GITHUB_PROFILE_{name.upper().replace('-', '_')}_{what}"


@dataclass(frozen=True)
class Connection:
    """One way into one GitHub host: the root settings or a profile."""

    name: str
    host: str
    app_id: str = ""
    private_key: str = ""
    installation_id: int = 0
    owners: tuple[str, ...] = ()
    token: str = ""
    # Acting as the user: the App's OAuth client (empty leaves only a pasted PAT).
    user_auth: bool = False
    client_id: str = ""
    client_secret: str = ""

    @property
    def is_root(self) -> bool:
        return self.name == DEFAULT

    @property
    def uses_app(self) -> bool:
        return bool(self.app_id and self.private_key)

    @property
    def enabled(self) -> bool:
        return self.uses_app or bool(self.token)

    @classmethod
    def from_profile(cls, name: str, raw: dict[str, Any]) -> Connection:
        return cls(
            name=name,
            host=str(raw.get("host", "")).strip().lower(),
            app_id=str(raw.get("app_id", "")),
            private_key=os.environ.get(profile_env(name, "APP_PRIVATE_KEY"), ""),
            installation_id=int(raw.get("installation_id") or 0),
            owners=tuple(str(o).strip().lower() for o in raw.get("owners", ()) if str(o).strip()),
            token=os.environ.get(profile_env(name, "TOKEN"), "").strip(),
            user_auth=bool(raw.get("user_auth")),
            client_id=str(raw.get("client_id", "")),
            client_secret=os.environ.get(profile_env(name, "APP_CLIENT_SECRET"), ""),
        )


class GitHubSettings(ScooterBaseSettings):
    # The GitHub App, preferred: the broker mints an installation token from these and webhooks mints one per repo.
    github_app_id: str = ""
    github_app_private_key: str = ""  # PEM content or a path to a .pem file
    # Broker only; webhooks looks the installation up per repo instead.
    github_app_installation_id: int = 0
    # Comma-separated accounts the App serves; empty serves the one installation.
    github_app_owners: str = ""

    # PAT fallback when github_app_* is unset, and the optional token on the public email lookup.
    github_token: str = ""
    # Who commits are authored by in place of the App bot; a token has none.
    github_commit_name: str = ""
    github_commit_email: str = ""
    # github.com, or a GHES hostname.
    github_host: str = "github.com"
    # JSON {name: {host, app_id, owners, user_auth, ...}}; secrets via profile_env.
    github_profiles: str = "{}"
    # A `module:attr` ForgePolicy (scooter_broker_lib.forge) checked on every request the broker makes to GitHub; empty allows all.
    github_forge_policy: str = ""

    # Acting as the user (the App's user-to-server OAuth flow, or a pasted PAT); off unless enabled.
    github_user_auth_enabled: bool = False
    github_app_client_id: str = ""
    github_app_client_secret: str = ""
    # Where GitHub sends the browser back: <public url>/contrib-api/github/callback.
    github_oauth_redirect_url: str = ""

    github_enabled: bool = False
    # Poll linked PRs for their state, for a deployment GitHub's webhooks can't reach.
    github_poll_pr_state: bool = False
    github_webhook_secret: str = ""
    # "all" adds green-CI summaries and clean enqueues to "actionable".
    github_pr_notifications: Literal["actionable", "all"] = "actionable"

    @property
    def host(self) -> str:
        return self.github_host.strip().lower()

    def connections(self) -> list[Connection]:
        """The root connection, named "default", then each profile's, in name order."""
        root = Connection(
            name=DEFAULT, host=self.host, app_id=self.github_app_id, private_key=self.github_app_private_key,
            installation_id=self.github_app_installation_id, owners=self.app_owners, token=self.github_token,
            user_auth=self.github_user_auth_enabled,
            client_id=self.github_app_client_id, client_secret=self.github_app_client_secret,
        )
        profiles = json.loads(self.github_profiles or "{}")
        return [root] + [Connection.from_profile(name, profiles[name]) for name in sorted(profiles)]

    def redirect_url(self, c: Connection) -> str:
        """The connection's OAuth callback: a profile's sits under its name."""
        base = self.github_oauth_redirect_url
        if c.is_root or not base.endswith("/callback"):
            return base
        return f"{base.removesuffix('/callback')}/{c.name}/callback"

    def served_hosts(self) -> tuple[str, ...]:
        """Every host the github_* tools may call: the root one first."""
        root, *profiles = self.connections()
        return tuple(dict.fromkeys([root.host, *(c.host for c in profiles if c.enabled)]))

    @property
    def app_owners(self) -> tuple[str, ...]:
        return tuple(o.strip().lower() for o in self.github_app_owners.split(",") if o.strip())


settings = GitHubSettings()
