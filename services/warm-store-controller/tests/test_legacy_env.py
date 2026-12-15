"""The one-release fallback from the old SANDBOX_* env var names."""

from warm_store_controller.config import adopt_legacy_env


def test_old_name_fills_an_unset_new_name():
    env = {"SANDBOX_IMAGE": "v"}
    assert adopt_legacy_env(env) == ["SANDBOX_IMAGE"]
    assert env["WORKSPACE_IMAGE"] == "v"


def test_new_name_wins_over_the_old_one():
    env = {"SANDBOX_IMAGE": "old", "WORKSPACE_IMAGE": "new"}
    assert adopt_legacy_env(env) == []
    assert env["WORKSPACE_IMAGE"] == "new"
