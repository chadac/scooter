"""The one-release fallback from the old SANDBOX_* env var names."""

from broker.config import adopt_legacy_env


def test_old_name_fills_an_unset_new_name():
    env = {"SANDBOX_NAMESPACE": "v"}
    assert adopt_legacy_env(env) == ["SANDBOX_NAMESPACE"]
    assert env["WORKSPACE_NAMESPACE"] == "v"


def test_new_name_wins_over_the_old_one():
    env = {"SANDBOX_NAMESPACE": "old", "WORKSPACE_NAMESPACE": "new"}
    assert adopt_legacy_env(env) == []
    assert env["WORKSPACE_NAMESPACE"] == "new"
