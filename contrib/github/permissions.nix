# GitHub's shipped catalog, its capabilities per connection (`default.pulls.write` for the
# root, `<profile>.pulls.write`), and the layers a deployment composes; none is on by default.
# Repo endpoints match on `repoPath`, so github.com and GHES (`/api/v3`) read alike.
{ lib, host, profiles, catalog }:

let
  clib = import ../lib.nix { inherit lib; };
  layer = clib.permissionLayer;

  reads = "GET|HEAD";
  writes = "POST|PUT|PATCH|DELETE";
  # Paths outside any repo, on github.com or GHES.
  api = p: "{,/api/v3}${p}";
  # One capability pair per API area: reads, and everything else.
  area = name: below: tools: {
    "${name}.read" = {
      description = "Read ${name}";
      match = [ { method = reads; repoPath = below; } ];
      tools = tools.read or [ ];
    };
    "${name}.write" = {
      description = "Create, change or delete ${name}";
      match = [ { method = writes; repoPath = below; } ];
      tools = tools.write or [ ];
    };
  };
  mutation = field: { graphql = { type = "mutation"; inherit field; }; };
  push = { kind = "git"; git.service = "receive-pack"; };

  # The hosts a connection's requests reach (scooter_contrib_github.forge.forge_hosts).
  hostGlob = h: if h == "github.com" then "{github.com,api.github.com,uploads.github.com}" else h;
  globMatches = g: s: builtins.match (builtins.replaceStrings [ "\\*" "\\?" ] [ ".*" "." ] (lib.escapeRegex g)) s != null;
  connections = { default = host; } // lib.mapAttrs (_: p: p.host) profiles;
  # The catalog entries `name` gets, pinned to its hosts.
  # Tools stay on the root's: a profile's deny would hide them for every connection.
  forConnection = name: h: lib.mapAttrs' (cap: c: lib.nameValuePair "${name}.${cap}" {
    description = "${c.description or cap} on ${h}";
    match = map (m: m // { host = hostGlob h; }) c.match;
    tools = if name == "default" then c.tools or [ ] else [ ];
  }) (lib.filterAttrs (_: c: lib.any (g: globMatches g name) (c.profiles or [ "*" ])) catalog);

  shipped =
    area "issues" "/{issues,labels,milestones,assignees}{,/**}" { write = [ "github_comment" ]; }
    // area "checks" "{/{check-runs,check-suites,statuses},/commits/*/{check-runs,check-suites,status,statuses}}{,/**}" { }
    // area "releases" "/releases{,/**}" { }
    // area "deployments" "/deployments{,/**}" { }
    // {
      "repo.read" = {
        description = "Read anything in a repository: the umbrella over every `*.read`";
        match = [
          { kind = "git"; git.service = "upload-pack"; }
          { method = reads; repoPath = "{,/**}"; }
          { graphql.type = "query"; }
        ];
        tools = [ "github_pr_summary" "github_attachment" ];
      };
      "code.read" = {
        description = "Clone, fetch, and read files, commits, branches and tags";
        match = [
          { kind = "git"; git.service = "upload-pack"; }
          { method = reads; repoPath = "/{contents,git,commits,branches,tags,compare,tarball,zipball,readme,languages,contributors}{,/**}"; }
        ];
      };
      "code.push" = {
        description = "Push to any branch, by git or the contents, git data and merge APIs";
        match = [
          push
          { method = "PUT|DELETE"; repoPath = "/contents/**"; }
          { method = "POST|PATCH|DELETE"; repoPath = "/git/**"; }
          { method = "POST"; repoPath = "/{merges,branches/*/rename,merge-upstream}"; }
          (mutation "{createCommitOnBranch,createRef,updateRef,updateRefs,deleteRef}")
        ];
      };
      "code.push.default" = {
        description = "Push to main or master";
        match = [
          (lib.recursiveUpdate push { git.ref = "refs/heads/{main,master}"; })
          { method = "PATCH|DELETE"; repoPath = "/git/refs/heads/{main,master}"; }
        ];
      };
      "pulls.read" = {
        description = "Read pull requests, their diffs, reviews and comments";
        match = [ { method = reads; repoPath = "/pulls{,/**}"; } ];
        tools = [ "github_pr_summary" ];
      };
      "pulls.write" = {
        description = "Open, edit, review and comment on pull requests";
        match = [
          { method = writes; repoPath = "/pulls{,/**}"; }
          (mutation "{create,update,close,reopen,convert}PullRequest*")
          (mutation "markPullRequestReadyForReview")
          (mutation "{add,submit,update,delete,dismiss}PullRequestReview*")
          (mutation "{add,update,delete}*Comment")
          (mutation "{resolve,unresolve}ReviewThread")
          (mutation "requestReviews")
        ];
        tools = [ "github_comment" "github_resolve_thread" ];
      };
      "pulls.merge" = {
        description = "Merge pull requests, or queue or auto-merge them";
        match = [
          { method = "PUT"; repoPath = "/pulls/*/merge"; }
          (mutation "{mergePullRequest,enablePullRequestAutoMerge,enqueuePullRequest}")
        ];
      };
      "actions.read" = {
        description = "Read workflows, runs, jobs, logs and artifacts";
        match = [ { method = reads; repoPath = "/actions/**"; } ];
      };
      "actions.run" = {
        description = "Dispatch, re-run or cancel workflows";
        match = [ { method = "POST"; repoPath = "/{actions/**,dispatches}"; } ];
      };
      "security.read" = {
        description = "Read code scanning, Dependabot and secret scanning alerts";
        match = [ { method = reads; repoPath = "/{code-scanning,dependabot,secret-scanning,vulnerability-alerts}{,/**}"; } ];
      };
      "repo.admin" = {
        description = "Change settings, access, hooks, secrets, branch protection and alerts; delete or transfer the repo";
        match = [
          { method = "PATCH|DELETE"; repoPath = ""; }
          {
            method = writes;
            repoPath = "/{collaborators,teams,hooks,keys,environments,rulesets,branches/*/protection,actions/{secrets,variables,permissions,runners},pages,topics,transfer,code-scanning,dependabot,secret-scanning,vulnerability-alerts,automated-security-fixes}{,/**}";
          }
        ];
      };
      "search" = {
        description = "Search code, issues, commits, repositories and users";
        match = [ { method = reads; path = api "/search/**"; } ];
      };
      "users.read" = {
        description = "Read the authenticated identity and other users";
        match = [ { method = reads; path = api "/{user,users}{,/**}"; } ];
      };
      "orgs.read" = {
        description = "Read organizations, their members, teams and repositories";
        match = [ { method = reads; path = api "/orgs/**"; } ];
      };
      "orgs.admin" = {
        description = "Change organizations, their members, teams, or create repositories in them";
        match = [ { method = writes; path = api "/orgs/**"; } ];
      };
      "meta" = {
        description = "Read rate limits, API metadata and other service-wide constants";
        match = [ { method = reads; path = api "/{rate_limit,meta,versions,zen,octocat,emojis,gitignore/**,licenses{,/**},codes_of_conduct{,/**}}"; } ];
      };
      "notifications" = {
        description = "Read notifications or mark them read";
        match = [ { path = api "/notifications{,/**}"; } { repoPath = "/notifications"; } ];
      };
    };
in
{
  catalog = shipped;

  capabilities = lib.concatMapAttrs forConnection connections;

  profiles = {
    # Everything but pushing to the default branch and administering repos or orgs.
    standard = layer {
      rules = { "*" = "allow"; "*.code.push.default" = "deny"; "*.repo.admin" = "deny"; "*.orgs.admin" = "deny"; };
      unclassified = "allow";
    };
    # A mixin: reads only.
    read-only = layer {
      rules = clib.pinned 100 {
        "*.write" = "deny"; "*.code.push*" = "deny"; "*.pulls.merge" = "deny"; "*.actions.run" = "deny";
        "*.repo.admin" = "deny"; "*.orgs.admin" = "deny";
      };
      unclassified = "deny";
    };
  };
}
