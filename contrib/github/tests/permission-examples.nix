# The contribs.github.permissions examples in docs/tutorial/contribs.md, for profiles `work` and `partner`.
{
  # github.com as usual; nothing is written on GHES.
  ghes-read-only = {
    profiles.work-read-only.rules = {
      "work.*.write" = "deny"; "work.code.push*" = "deny"; "work.pulls.merge" = "deny"; "work.actions.run" = "deny";
    };
    profile = [ "standard" "work-read-only" ];
  };

  # Writes on GHES wait for an approver; each merge is approved on its own.
  ghes-ask = {
    profile = [ "standard" ];
    rules = {
      "work.*.write" = { effect = "ask"; ttl = "1h"; approvers = [ "role:approvers" ]; };
      "work.code.push" = { effect = "ask"; ttl = "1h"; approvers = [ "role:approvers" ]; };
      "work.pulls.merge" = { effect = "ask"; ttl = "5m"; approvers = [ "role:approvers" ]; selfApprove = false; };
    };
  };

  # A partner's GHES: open and update PRs, never merge them or touch issues.
  partner-contributor = {
    profile = [ "standard" ];
    rules = { "partner.pulls.merge" = "deny"; "partner.issues.write" = "deny"; };
  };

  # GHES comments and reviews only through the github_* tools, not raw `gh api`.
  ghes-tools-only = {
    profile = [ "standard" ];
    rules."work.*.write".via = [ "mcp" ];
  };

  # One workflow on GHES, its own capability, waits for an approver; other runs don't.
  ghes-deploy = {
    catalog."deploy.run" = {
      description = "Dispatch the deploy workflow";
      match = [ { method = "POST"; repo = "acme/deploy"; repoPath = "/actions/workflows/deploy.yml/dispatches"; } ];
      profiles = [ "work" ];
    };
    profile = [ "standard" ];
    rules."work.deploy.run" = { effect = "ask"; ttl = "15m"; approvers = [ "role:approvers" ]; };
  };
}
