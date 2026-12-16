# selfconfig: agents propose personal skills; the user approves them.
{ ... }:

{
  contribs.selfconfig = {
    src = ./.;

    services.broker = {
      enable = true;
      env.SELFCONFIG_ENABLED = "true";
    };

    # Proposals are approved in-conversation, at /selfconfig/approvals.
    approvals = { };
    ui.interruptRenderers."selfconfig.change" = {
      entry = "ui/ChangeCard.tsx";
      requires = [ "untainted" ];
    };

    skills."scooter-self-config.md" = ./skills/scooter-self-config.md;
  };
}
