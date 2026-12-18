# Fails unless every ACP tool Hermes resolves is allowlisted.
import sys

ALLOWED = {
    "web_search", "web_extract", "vision_analyze", "skills_list", "skill_view", "skill_manage",
    "todo_list", "memory", "session_search", "clarify",
}

try:
    from hermes_cli.config import load_config
    from gateway.session_policy import _resolve_toolsets
    from tools.toolsets import resolve_toolset

    config = load_config()
    if config.get("mcp_servers"):
        sys.exit("config.yaml declares MCP servers; only Scooter's may be offered")
    tools = set()
    # A coding workspace may resolve a different toolset list.
    for posture in (False, True):
        for name in _resolve_toolsets({}, config, "acp", False, posture):
            tools.update(resolve_toolset(name))
except Exception as e:  # noqa: BLE001 — unproven containment fails closed
    sys.exit(f"could not resolve Hermes' ACP tools: {e!r}")

extra = sorted(tools - ALLOWED)
if extra:
    sys.exit(f"Hermes would run these tools in agent-host: {', '.join(extra)}")
