# The deployment's own settings, on top of the local preset.
{
  scooter = {
    local.provider = "claude-code";
    # The published broker image has no acme, so `up` builds this one.
    images.agent-broker.local.build = true;
  };

  contribs.acme = {
    enable = true;
    url = "https://api.acme.example";
  };
}
