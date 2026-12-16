"""Broker configuration: secrets and enable/disable flags, while providers own their upstream URLs."""

from __future__ import annotations

import logging
import os
from collections.abc import MutableMapping
from typing import TYPE_CHECKING

from pydantic_settings import BaseSettings

from scooter_lib.settings import ScooterBaseSettings

if TYPE_CHECKING:  # import at runtime would pull sqlalchemy into every config import
    from scooter_broker_lib.store import StoreConfig


class BrokerSettings(ScooterBaseSettings):
    # Auth
    token_audience: str = "agent-broker"
    # Seconds one TokenReview may take before the caller gets a 502.
    token_review_timeout_s: float = 5.0
    workspace_namespace: str = "scooter"

    # SA usernames admitted as non-sandbox callers acting for a user (CSV of
    # system:serviceaccount:{ns}:{name}), which sets Identity.is_approver.
    approver_service_accounts: str = ""

    # SA usernames trusted to name a user in X-Scooter-User (CSV of
    # system:serviceaccount:{ns}:{name}): the agent-host, relaying a contrib settings
    # tab's /contrib-api call. Sets Identity.relayed_user; any other caller's header is
    # ignored.
    user_relay_service_accounts: str = ""

    # SA usernames that run system tasks (CSV of system:serviceaccount:{ns}:{name}): the
    # scheduler, whose tasks call a contrib's /system routes. Sets Identity.is_system_task.
    system_task_service_accounts: str = ""

    # --- The agent-facing MCP server (broker/mcp/) --------------------------
    # Contrib-contributed agent tools served at POST /mcp to one conversation at a time.
    mcp_enabled: bool = True

    # SA usernames allowed to act for a conversation by presenting a conversation token
    # (CSV of system:serviceaccount:{ns}:{name}), a separate authorization from
    # approver_service_accounts even though both name the agent-host.
    mcp_caller_service_accounts: str = ""

    # The HS256 secret the agent-host signs conversation tokens with; empty fails closed.
    conv_token_secret: str = ""

    # Signs user assertions; relayed approvers must carry one.
    user_assertion_secret: str = ""
    # False only with auth.enforce off; else no secret refuses approvers.
    user_assertion_required: bool = True

    # The `test` whoami provider, off in prod.
    test_provider_enabled: bool = False

    # `contribs.<name>.type = "tokenproxy"` providers, as JSON {name: {url, apiPrefixes,
    # credential}}; each one's token is the file <tokenproxy_dir>/<name>/token.
    tokenproxy_providers: str = "{}"
    tokenproxy_dir: str = "/var/run/scooter/tokenproxy"
    # The ones that ask the host for a new token, as JSON {name: {name, key}} of the
    # Secret to refresh (scooter-local's `contribs.<name>.local.refresh`).
    tokenproxy_refresh: str = "{}"
    # Providers with <permissions_dir>/<name>.json, as a JSON list.
    permissions: str = "[]"
    permissions_dir: str = "/etc/scooter/permissions"
    # Each file's rendered sha256, as JSON {name: hex}; a stale mount stops startup.
    permissions_sha256: str = "{}"
    # Card kind -> conditions its conversation must meet, as JSON (`ui.interruptRenderers.<kind>.requires`).
    card_requires: str = "{}"

    # --- The shared `broker` database ---------------------------------------
    # Components for the platform Postgres database named `broker`, which every broker
    # store uses; the SQLite default is the dev path and a set password wins (see store_config).
    broker_db_dsn: str = "sqlite+aiosqlite:////tmp/broker.db"
    broker_db_host: str = "agent-shared-db.agent-manager.svc.cluster.local"
    broker_db_port: int = 5432
    broker_db_user: str = "broker"
    broker_db_password: str = ""
    broker_db_name: str = "broker"
    broker_db_sslmode: str = ""  # e.g. "require" for RDS; empty means no ssl param
    # --- OpenFGA authorization --------------------------------------------
    # Off by default, which selects the NoopAuthorizer.
    fga_enabled: bool = False
    fga_api_url: str = ""             # e.g. http://openfga.agent-manager.svc:8080
    fga_store_id: str = ""
    fga_authorization_model_id: str = ""
    # Contribs' OpenFGA types, merged with the core into the model.
    fga_types: str = "{}"

    # --- User roles ---------------------------------------------------------
    # `scooter.roles` as JSON {name: {description, members}}.
    scooter_roles: str = "{}"
    # Seconds between role-tuple syncs, besides each agent-host nudge.
    roles_sync_interval_s: float = 300.0

    # --- Workspace-adjacent settings --------------------------------------------
    # A mounted directory of `.nix` files served unauthenticated as the deployment's
    # default modules at GET /modules/default.tar.gz; empty serves an empty tarball.
    workspace_default_modules_dir: str = ""

    # --- The forge egress proxy (broker/forge/) --------------------------------
    # Workspaces reach git/gh/glab hosts through this CONNECT proxy, which injects the provider credential.
    forge_proxy_port: int = 3128

    port: int = 8080

    def store_config(self, dsn: str = "") -> "StoreConfig":
        """The shared-Postgres components as a StoreConfig, where `dsn` is the store's own dev-SQLite default that loses to Postgres whenever a password is set."""
        from scooter_broker_lib.store import StoreConfig

        return StoreConfig(
            dsn=dsn or self.broker_db_dsn,
            db_host=self.broker_db_host,
            db_port=self.broker_db_port,
            db_user=self.broker_db_user,
            db_password=self.broker_db_password,
            db_name=self.broker_db_name,
            db_sslmode=self.broker_db_sslmode,
        )


# TODO(remove next release): pre-rename env var names, old -> new.
_RENAMED_ENV = {
    "SANDBOX_NAMESPACE": "WORKSPACE_NAMESPACE",
    "SANDBOX_DEFAULT_MODULES_DIR": "WORKSPACE_DEFAULT_MODULES_DIR",
}


def adopt_legacy_env(environ: MutableMapping[str, str]) -> list[str]:
    """Copy each set old env var to its unset new name; return the old names used."""
    used = [old for old, new in _RENAMED_ENV.items() if old in environ and new not in environ]
    for old in used:
        environ[_RENAMED_ENV[old]] = environ[old]
    if used:
        logging.getLogger(__name__).warning(
            "env vars set under their old SANDBOX_* names, which stop working next release: %s",
            ", ".join(f"{o} -> {_RENAMED_ENV[o]}" for o in used))
    return used


adopt_legacy_env(os.environ)

# The process-wide settings snapshot, which `refresh_settings()` updates in place.
settings = BrokerSettings()


def get_settings() -> BrokerSettings:
    """A fresh BrokerSettings read from the current environment."""
    return BrokerSettings()


def refresh_settings() -> BrokerSettings:
    """Re-read the environment into the shared `settings` object in place and return it."""
    fresh = BrokerSettings()
    settings.__dict__.update(fresh.__dict__)
    return settings
