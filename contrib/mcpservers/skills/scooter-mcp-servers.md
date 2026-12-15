# MCP servers from Settings (scooter-mcp-servers)

The user can list MCP servers in Settings → MCP servers: an **npm** package (run with
`npx -y`), a **PyPI** package (run with `uv tool run`) or a **nixpkgs** attribute (run
with `nix run`), each with optional arguments. Every workspace of theirs starts them, and
their tools reach you as `mcp__workspace-<name>__<tool>` from the next message after one
is running.

- **Adding one.** Settings offers a curated catalog of common servers and a live
  search of the official MCP registry. Entries needing an API key stay greyed out
  until secrets land.
- **Proposing a change.** In the user's private conversation you have
  `user_mcp_servers_list`, `user_mcp_server_propose` (adds a server, or replaces the
  one with that name) and `user_mcp_server_remove`. They manage only the user's own
  servers from Settings, never your environment's `mcpServers` or the deployment's
  MCP servers. You never change the list yourself: each call
  puts a card in the user's Approvals, and only their Approve applies it. Give a
  `summary` of one or two plain sentences on what the server does and why you propose
  it; the card shows it above the exact command that will run. Propose only packages
  you have checked exist and are what you say. Don't wait on the card: carry on, and
  tell the user it is waiting there.
- **Commands.** `scooter-mcp-servers list` shows each server, its state and the last
  sync. `scooter-mcp-servers sync` applies a Settings change now instead of within two
  minutes.
- **A failing server.** Each runs as the unit `mcp-user@<name>`, so read
  `journalctl -u mcp-user@<name>`. Its first start can take a minute while the package
  downloads.
- **Names.** A server declared in your environment (`mcpServers.<name>`) wins over one
  from Settings with the same name.
- **No secrets yet.** There's no way to give these servers an API key. Don't ask the user
  to paste one into the arguments, since you can read anything in the workspace.
