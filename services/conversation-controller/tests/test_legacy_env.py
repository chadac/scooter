"""The one-release fallback from the old SANDBOX_* env var names."""

from conversation_controller.config import adopt_legacy_env


def test_old_name_fills_an_unset_new_name():
    env = {"SANDBOX_RETENTION_SECONDS": "v"}
    assert adopt_legacy_env(env) == ["SANDBOX_RETENTION_SECONDS"]
    assert env["WORKSPACE_RETENTION_SECONDS"] == "v"


def test_new_name_wins_over_the_old_one():
    env = {"SANDBOX_RETENTION_SECONDS": "old", "WORKSPACE_RETENTION_SECONDS": "new"}
    assert adopt_legacy_env(env) == []
    assert env["WORKSPACE_RETENTION_SECONDS"] == "new"
