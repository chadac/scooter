# The broker CLI the agent's exec'd commands use in the workspace,
# prebuilt onto the workspace image since every workspace needs them.

{ pkgs }:

let
  # A thin curl wrapper for calling the broker with the pod's projected SA token.
  agent-broker = pkgs.writeShellApplication {
    name = "agent-broker";
    runtimeInputs = [ pkgs.curl pkgs.jq pkgs.coreutils ];
    text = builtins.readFile ./agent-broker.sh;
  };

  # Publishes a notification-bus event through router self-access.
  scooter-notify = pkgs.writeShellApplication {
    name = "scooter-notify";
    runtimeInputs = [ pkgs.curl pkgs.jq pkgs.coreutils pkgs.gnused ];
    text = builtins.readFile ./scooter-notify.sh;
  };
in
{
  inherit agent-broker scooter-notify;

  # As a list, for `environment.systemPackages = scooterBrokerTools.all`.
  all = [ agent-broker scooter-notify ];
}
