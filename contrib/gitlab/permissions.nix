# GitLab's catalog and the layers a deployment composes; none is on by default.
# Project endpoints match on `repoPath`, the path below `/api/v4/projects/<id>`.
{ lib }:

let
  clib = import ../lib.nix { inherit lib; };
  layer = clib.permissionLayer;

  reads = "GET|HEAD";
  writes = "POST|PUT|PATCH|DELETE";
  api = p: "/api/v4${p}";
  # One capability pair per API area: reads, and everything else.
  area = name: below: tools: {
    "${name}.read" = {
      description = "Read ${name}.";
      match = [ { method = reads; repoPath = below; } ];
      tools = tools.read or [ ];
    };
    "${name}.write" = {
      description = "Create, change or delete ${name}.";
      match = [ { method = writes; repoPath = below; } ];
      tools = tools.write or [ ];
    };
  };
  mutation = field: { graphql = { type = "mutation"; inherit field; }; };
  push = { kind = "git"; git.service = "receive-pack"; };
in
{
  capabilities =
    area "issues" "/{issues,labels,milestones}{,/**}" { }
    // area "releases" "/releases{,/**}" { }
    // {
      "repo.read" = {
        description = "Read anything in a project: the umbrella over every `*.read`.";
        match = [
          { kind = "git"; git.service = "upload-pack"; }
          { method = reads; repoPath = "{,/**}"; }
          { method = reads; path = api "/projects"; }
          { graphql.type = "query"; }
        ];
        tools = [ "gitlab_mr_summary" "gitlab_attachment" ];
      };
      "code.read" = {
        description = "Clone, fetch, and read files, commits, branches and tags.";
        match = [
          { kind = "git"; git.service = "upload-pack"; }
          { method = reads; repoPath = "/repository{,/**}"; }
        ];
      };
      "code.push" = {
        description = "Push to any branch, by git or the repository files, commits, branches and tags APIs.";
        match = [
          push
          { method = writes; repoPath = "/repository/{files,commits,branches,tags}{,/**}"; }
          (mutation "commitCreate")
        ];
      };
      "code.push.default" = {
        description = "Push to main or master.";
        match = [
          (lib.recursiveUpdate push { git.ref = "refs/heads/{main,master}"; })
          { method = "DELETE"; repoPath = "/repository/branches/{main,master}"; }
        ];
      };
      "mrs.read" = {
        description = "Read merge requests, their diffs, discussions and approvals.";
        match = [ { method = reads; repoPath = "/merge_requests{,/**}"; } ];
        tools = [ "gitlab_mr_summary" ];
      };
      "mrs.write" = {
        description = "Open, edit, approve and comment on merge requests.";
        match = [
          { method = writes; repoPath = "/merge_requests{,/**}"; }
          (mutation "mergeRequest{Create,Update,SetDraft,SetAssignees,SetReviewers,SetLabels}*")
          (mutation "{createNote,createDiffNote,createImageDiffNote,updateNote,destroyNote,discussionToggleResolve}")
        ];
        tools = [ "gitlab_comment" "gitlab_resolve_discussion" ];
      };
      "mrs.merge" = {
        description = "Merge merge requests, or set them to merge when the pipeline succeeds.";
        match = [
          { method = "PUT|POST"; repoPath = "/merge_requests/*/{merge,merge_when_pipeline_succeeds}"; }
          (mutation "mergeRequestAccept")
        ];
      };
      "pipelines.read" = {
        description = "Read pipelines, jobs, logs, artifacts, environments and deployments.";
        match = [ { method = reads; repoPath = "/{pipelines,jobs,pipeline_schedules,environments,deployments}{,/**}"; } ];
      };
      "pipelines.run" = {
        description = "Create, retry, cancel or play pipelines and jobs.";
        match = [
          { method = writes; repoPath = "/{pipeline,pipelines,jobs,pipeline_schedules,trigger}{,/**}"; }
          (mutation "{pipelineRetry,pipelineCancel,jobRetry,jobCancel,jobPlay}")
        ];
      };
      "security.read" = {
        description = "Read vulnerabilities and security findings.";
        match = [ { method = reads; repoPath = "/{vulnerabilities,vulnerability_findings}{,/**}"; } ];
      };
      "repo.admin" = {
        description = "Change settings, members, hooks, variables and protection; delete, archive or transfer the project.";
        match = [
          { method = "PUT|DELETE"; repoPath = ""; }
          {
            method = writes;
            repoPath = "/{members,invitations,hooks,variables,protected_branches,protected_tags,deploy_keys,deploy_tokens,access_tokens,share,transfer,archive,unarchive,fork,approval_rules,push_rule}{,/**}";
          }
        ];
      };
      "search" = {
        description = "Search code, issues, merge requests, projects and users.";
        match = [ { method = reads; path = api "/search"; } { method = reads; repoPath = "/search"; } ];
      };
      "users.read" = {
        description = "Read the authenticated identity and other users.";
        match = [ { method = reads; path = api "/{user,users}{,/**}"; } ];
      };
      "groups.read" = {
        description = "Read groups, their members, subgroups and projects.";
        match = [ { method = reads; path = api "/{groups,namespaces}{,/**}"; } ];
      };
      "groups.admin" = {
        description = "Change groups or their members, or create projects.";
        match = [
          { method = writes; path = api "/groups{,/**}"; }
          { method = "POST"; path = api "/projects"; }
        ];
      };
      "meta" = {
        description = "Read the GitLab version, metadata and other instance-wide constants.";
        match = [ { method = reads; path = api "/{version,metadata,templates/**,application/appearance}"; } ];
      };
    };

  profiles = {
    # Everything but pushing to the default branch and administering projects or groups.
    standard = layer {
      rules = { "*" = "allow"; "code.push.default" = "deny"; "repo.admin" = "deny"; "groups.admin" = "deny"; };
      unclassified = "allow";
    };
    # A mixin: reads only.
    read-only = layer {
      rules = clib.pinned 100 {
        "*.write" = "deny"; "code.push*" = "deny"; "mrs.merge" = "deny"; "pipelines.run" = "deny";
        "repo.admin" = "deny"; "groups.admin" = "deny";
      };
      unclassified = "deny";
    };
  };
}
