# hermes' deployment half: `hermes acp` with its local tools off.
{ config, lib, ... }:

let
  ccfg = config.contribs.hermes;
  # These would run in agent-host, not the workspace.
  localToolsets = [ "terminal" "file" "code_execution" "browser" "computer_use" "delegation" "cronjob" "kanban" "connections" ];
  # JSON is YAML, so no generator or pkgs needed.
  configFile = memory: builtins.toJSON (lib.recursiveUpdate ccfg.settings {
    platform_toolsets.acp = [ "web" "skills" "todo" "vision" "session_search" ] ++ lib.optional memory "memory";
    agent.disabled_toolsets = localToolsets ++ lib.optional (!memory) "memory";
    # "focus" swaps in a coding toolset with the terminal.
    agent.coding_context = "off";
    # Only Scooter's servers, sent with each session.
    mcp_servers = { };
  });
in
{
  config = lib.mkIf ccfg.enable {
    scooter.agent.acpAgents.hermes = {
      command = "hermes";
      args = [ "acp" ];
      home = {
        env = "HERMES_HOME";
        files = {
          "config.yaml".text = configFile true;
        }
        // lib.optionalAttrs (ccfg.environmentFile != null) { ".env".secret = ccfg.environmentFile; }
        // lib.optionalAttrs (ccfg.authFile != null) { "auth.json".secret = ccfg.authFile; };
        # Shared conversations read the owner's memory, never write.
        sharedFiles."config.yaml".text = configFile false;
        userFiles = [ "memories/MEMORY.md" "memories/USER.md" ];
        # Hermes' memory entry separator (tools/memory_tool_store.py).
        entryDelimiter = "\n§\n";
        promptFile = "SOUL.md";
        skillsDir = "skills/scooter";
      };
      preflight = {
        # Hermes' Python, found via the `hermes` wrapper's exec line.
        command = "sh";
        args = [ "-c" ''exec "$(sed -n 's/^exec "\(.*\)\/hermes" .*/\1/p' "$(command -v hermes)")/python" -I -c "$1"'' "hermes-preflight" (builtins.readFile ./preflight.py) ];
      };
    };
  };
}
