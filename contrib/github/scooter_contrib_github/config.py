"""GitHub settings, owned by this contrib; the deployment-wide trigger policy is read through scooter_webhooks_lib.policy instead."""

from __future__ import annotations

from typing import Literal

from scooter_lib.settings import ScooterBaseSettings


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
    # A `module:attr` ForgePolicy (scooter_broker_lib.forge) checked on every request the broker makes to GitHub; empty allows all.
    github_forge_policy: str = ""

    # Acting as the user (the App's user-to-server OAuth flow, or a pasted PAT); off unless enabled.
    github_user_auth_enabled: bool = False
    github_app_client_id: str = ""
    github_app_client_secret: str = ""
    # Where GitHub sends the browser back: <public url>/contrib-api/github/callback.
    github_oauth_redirect_url: str = ""

    github_enabled: bool = False
    github_webhook_secret: str = ""
    # "all" adds green-CI summaries and clean enqueues to "actionable".
    github_pr_notifications: Literal["actionable", "all"] = "actionable"

    @property
    def app_owners(self) -> tuple[str, ...]:
        return tuple(o.strip().lower() for o in self.github_app_owners.split(",") if o.strip())


settings = GitHubSettings()
