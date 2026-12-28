# Hermes Agent for conversations on `availableModels.hermes` models.
{ lib, ... }:

let
  secretRef = holds: lib.types.nullOr (lib.types.submodule {
    options = {
      secret = lib.mkOption { type = lib.types.str; description = "Name of the Secret, in the platform namespace."; };
      key = lib.mkOption { type = lib.types.str; description = "The key holding ${holds}."; };
    };
  });
in
{
  contribs.hermes = {
    options = {
      environmentFile = lib.mkOption {
        type = secretRef "the `.env` file";
        default = null;
        example = { secret = "hermes-env"; key = "env"; };
        description = ''
          A Secret key holding Hermes' `.env`: `KEY=value` lines for its API-key providers
          (OPENROUTER_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY, …). Bedrock, Vertex and Azure
          use agent-host's own cloud credentials instead.
        '';
      };
      authFile = lib.mkOption {
        type = secretRef "`auth.json`";
        default = null;
        description = ''
          A Secret key holding Hermes' `auth.json`, for its OAuth/subscription providers (Nous
          Portal, ChatGPT/Codex, Claude Max, …). Create it by running `hermes auth add` once and
          storing the file. Hermes' token refreshes are not written back to the Secret.
        '';
      };
      settings = lib.mkOption {
        type = lib.types.attrsOf lib.types.anything;
        default = { };
        example = lib.literalExpression ''
          {
            model = { provider = "openrouter"; default = "anthropic/claude-sonnet-4.5"; };
            custom_providers = [{ name = "local"; base_url = "http://vllm:8000/v1"; }];
          }
        '';
        description = ''
          Hermes' `config.yaml` (model, providers, fallbacks, routing). Scooter sets the tool
          settings itself: Hermes' terminal, file, code, browser and delegation tools would run
          in agent-host, so they stay off and the workspace's tools are offered instead.
        '';
      };
    };

    config = {
      src = ./.;
      enable = lib.mkDefault false;
    };
  };
}
