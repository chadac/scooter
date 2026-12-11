# Enabled contribs' `agent.topics`, rendered for the agent-host's TOPICS_JSON.
{ lib }:

contribs:
lib.concatLists (lib.mapAttrsToList
  (name: c: lib.mapAttrsToList
    (topic: t:
      if !(lib.hasPrefix "${name}." topic)
      then throw "contribs.${name}.agent.topics.${topic}: the topic must start with \"${name}.\""
      else { inherit topic; inherit (t) description resources scopes filters; })
    c.agent.topics)
  contribs)
