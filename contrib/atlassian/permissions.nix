# Atlassian's catalog and the layers a deployment composes; none is on by default.
# Paths start with `**` so they match Cloud over OAuth (`/ex/<product>/<cloud id>/…`),
# a Cloud site (`/wiki/…`) and Data Center under any context path alike.
{ lib }:

let
  clib = import ../lib.nix { inherit lib; };
  layer = clib.permissionLayer;

  reads = "GET|HEAD";
  writes = "POST|PUT|DELETE";
  jira = p: "**/rest/{api/{2,3,latest},agile/{1.0,latest}}${p}";
  # Confluence's v1 resources by name, so Jira's `/rest/api/<version>` never matches.
  wiki = p: "**/rest/api/${p}";
  wiki2 = p: "**/api/v2/${p}";
in
{
  capabilities = {
    "jira.read" = {
      description = "Read issues, projects, boards and sprints, and run JQL searches.";
      match = [
        { method = reads; path = jira "/**"; }
        # These POSTs only read.
        { method = "POST"; path = jira "/{search,search/jql,jql/**,issue/picker,expression/eval}"; }
      ];
    };
    "jira.issues.write" = {
      description = "Create, edit, transition, assign, link or delete issues.";
      match = [
        { method = writes; path = jira "/{issue,issue/bulk,issue/*,issueLink{,/**}}"; }
        { method = writes; path = jira "/issue/*/{transitions,assignee,attachments,watchers,worklog{,/**},remotelink{,/**},properties/**}"; }
        { method = writes; path = jira "/{sprint,board,epic,backlog}/**"; }
      ];
    };
    "jira.comment" = {
      description = "Comment on issues.";
      match = [ { method = writes; path = jira "/issue/*/comment{,/**}"; } ];
    };
    "jira.admin" = {
      description = "Change projects, workflows, fields, screens, schemes, users or groups.";
      match = [
        {
          method = writes;
          path = jira "/{project,projectCategory,workflow,workflowscheme,field,screens,screenscheme,issuetype,issuetypescheme,permissionscheme,notificationscheme,role,user,group,application-properties,webhook}{,/**}";
        }
      ];
    };
    "confluence.read" = {
      description = "Read pages, blog posts, spaces and comments, and run CQL searches.";
      match = [
        { method = reads; path = wiki "{content,space,search,user,contentbody,label,template,longtask}{,/**}"; }
        { method = reads; path = wiki2 "**"; }
      ];
      tools = [ "confluence_search" "confluence_get_page" ];
    };
    "confluence.write" = {
      description = "Create, edit or delete pages and blog posts.";
      match = [
        { method = "POST"; path = wiki "content"; params.type = [ "page" "blogpost" ]; }
        { method = "PUT|DELETE"; path = wiki "content/*"; }
        { method = writes; path = wiki "content/*/{child/attachment,label,property,restriction}{,/**}"; }
        { method = writes; path = wiki2 "{pages,blogposts}{,/**}"; }
      ];
      tools = [ "confluence_create_page" "confluence_update_page" ];
    };
    "confluence.comment" = {
      description = "Comment on pages and blog posts.";
      match = [
        { method = "POST"; path = wiki "content"; params.type = "comment"; }
        { method = writes; path = wiki2 "{footer,inline}-comments{,/**}"; }
      ];
      tools = [ "confluence_comment" ];
    };
    "confluence.admin" = {
      description = "Create, change or delete spaces, their permissions and settings.";
      match = [
        { method = writes; path = wiki "{space,settings,group,audit}{,/**}"; }
        { method = writes; path = wiki2 "spaces{,/**}"; }
      ];
    };
  };

  profiles = {
    # Everything but administering Jira or Confluence.
    standard = layer {
      rules = { "*" = "allow"; "jira.admin" = "deny"; "confluence.admin" = "deny"; };
      unclassified = "allow";
    };
    # A mixin: reads only.
    read-only = layer {
      rules = clib.pinned 100 { "*.write" = "deny"; "*.comment" = "deny"; "*.admin" = "deny"; };
      unclassified = "deny";
    };
  };
}
