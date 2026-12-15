---
name: agent-tools
type: knowledge
version: 1.0.0
triggers:
- respond in slack
- reply in slack
- slack_respond
- react in slack
- slack_react
- emoji reaction
- comment on the PR
- comment on the MR
- github_comment
- gitlab_comment
- github_pr_summary
- gitlab_mr_summary
- github_attachment
- gitlab_attachment
- jira_attachment
- attachment
- screenshot
- pr status
- pr summary
- ci status
- is the pr ready
- mark ready for review
- draft pr
- unresolved threads
- comment on jira
- jira_comment
- query jira
- jira issue
- jql
- transition jira
- confluence
- confluence page
- confluence_search
- confluence_get_page
- confluence_create_page
- confluence_update_page
- confluence_comment
- cql
- broker endpoint
- broker api
- web search
- web_search
- brave_web_search
- kagi_web_search
- duckduckgo_web_search
- search the web
- fetch a url
- web_fetch
- read a web page
- acknowledge the request
- reply to the requester
- tool not available
---

# Your built-in tools — PREFER THESE over shell/curl

You have first-class **MCP tools** for the things you do constantly. **Always
prefer these tools over shelling out** (`curl`, `gh`, `glab`, the Jira API, etc.).
They are faster, they know the context so you don't have to pass it, and — most
importantly — they report the REAL result (a Slack `{ok:false}`, a GitHub 422, a
GitLab error) instead of failing silently the way `curl -sf` does. A silent curl
failure is exactly how you end up retrying and posting duplicate messages. Use the
tools.

If a tool ever returns an error, READ it and fix the cause — do NOT blindly retry
(that duplicates comments/messages). The tool tells you what actually went wrong.

**Names:** call each tool by the name it shows in **your own tool list** — that is
the authoritative name. The descriptions below identify tools by PURPOSE, not by an
exact string to type: match the purpose to the tool in your list and call THAT. If a
call comes back empty or a tool seems missing, re-check your tool list and use the
matching tool — a tool returning nothing does NOT mean "the tools are gone," and it
is NEVER a reason to fall back to raw `curl`/shell for something a tool does. Most of
all **Slack**: a raw post lands in the wrong (root) channel because it doesn't carry
the thread context the Slack tool sets for you.

## Responding where the request came from

When you were triggered by a Slack thread / GitHub PR / GitLab MR / Jira issue,
the target is **already known** — you only supply the message body. The tools for
this (by purpose — find them in your tool list):

- **Respond in the Slack thread** — post a message to the current Slack thread.
  The channel + thread are already known; you only provide the text. Use this to
  acknowledge and to reply. (Do not hand-build a Slack `chat.postMessage` — this
  tool targets the correct thread; a raw call can leak to the whole channel.)
- **React to the Slack message** — add an emoji reaction to a SPECIFIC Slack
  message. Pass `message_ts` (required) — the timestamp shown in the Slack
  notification as `message_ts: …` — so the reaction lands on that exact message
  (not the thread root). Emoji name WITHOUT colons, e.g. `"eyes"`,
  `"white_check_mark"`, `"tada"`. A quick 👀 to acknowledge or a ✅ when done —
  cheaper than a reply. Don't spam it.
- **Get the Slack thread context** — returns the Slack channel + `thread_ts` this
  conversation is attached to. You rarely need it (the respond/react tools already
  know), but use it when you need the raw ids — e.g. to build a permalink.
- **Comment on the GitHub PR/issue** — comment on the PR/issue this conversation
  came from. (Optional reply-to a review-comment id to reply inside a review thread.)
  When the conversation is linked to more than one PR/issue, pass `target`
  (`owner/repo#N`) naming the one the comment you're answering was left on.
  There is **no** github-react tool: GitHub reactions go through the broker
  (`agent-broker github/repos/O/R/issues/comments/<id>/reactions -X POST -d
  '{"content":"eyes"}'`). React 👀 the moment a comment reaches you — the same
  acknowledge-first habit as Slack. See the **scooter-github** skill for which
  endpoint a line comment needs and the fixed set of allowed reactions (✅ is not
  one of them on GitHub).
- **Comment on the GitLab MR** — comment on the MR this conversation came from.
  (Optional discussion id to reply inside a review discussion.)
  React 👀 to a forwarded note right away: `agent-broker
  'gitlab/api/v4/projects/<project>/merge_requests/<iid>/notes/<note_id>/award_emoji?name=eyes'
  -X POST` (`issues/<iid>` for an issue; `<project>` URL-encoded, e.g. `group%2Frepo`).
- **Comment on the Jira issue** — comment on the Jira issue this conversation came from.

**These provider tools appear ONLY when that resource is attached** to this
conversation. If there's no Slack reply tool in your tool list, this conversation
is **not** attached to a Slack thread — do NOT try to reach Slack by another route
(a raw `curl` to the broker leaks to the whole channel). Same for github / gitlab /
jira: no comment tool for a provider ⇒ nothing of that kind is attached to comment
on. Match the tool to your live tool list, not to this doc — the doc lists what's
*possible*, your tool list shows what's *attached right now*.

Typical flow: **acknowledge first** (a short "on it" via the matching tool), do the
work, then post your result with the same tool. One acknowledgment, one result —
don't repeat.

**Confluence** tools are the exception: they're listed whenever the deployment
has Confluence on, since they take the page explicitly: `confluence_search` (CQL),
`confluence_get_page`, `confluence_create_page`, `confluence_update_page` and
`confluence_comment`. `confluence_comment` without a page uses the page linked to
this conversation. The `scooter-atlassian` skill covers them.

## Keeping track of a PR / MR: the summary tools

**Get a PR's or MR's status in one call**: `github_pr_summary` / `gitlab_mr_summary`.
It returns the state (open/merged/closed), **draft** status, mergeability and
conflicts, the review decision or approvals (who approved, who asked for changes,
who has not reviewed yet), **CI** on the head commit (failing and pending jobs
named), the comment count, and the **unresolved threads**, each with the id that
the comment tool takes to reply in that thread. The last line, `Blockers:`, lists
what stands between the PR and a merge.

Unlike the comment tools, these are always available. With no argument they read
the PR/MR linked to this conversation; pass a URL (or `owner/repo#123`,
`group/project!123`) for any other one, such as a PR you opened yourself.

Call it instead of piecing the state together from `check-runs`, `reviews` and
`comments` by hand, and call it at these points:

- **Before you say a PR is ready, done, or green.** Check that `CI` is `SUCCESS`
  for the head commit you pushed and that `Blockers:` reads `none`, apart from
  anything you are deliberately leaving.
- **Before you move a draft to ready for review.** Open your PRs as drafts while
  you are still working; the summary tells you when CI and the open threads allow
  you to mark it ready.
- **When you pick work back up** (a new comment arrives, a scheduled run fires, a
  subagent finishes), so you don't lose track of a draft, a red check, or a thread
  you never answered.

## Attachments on an issue, PR, MR or comment

A forwarded GitHub, GitLab or Jira message ends with an **Attachments** list when
it has uploads: each line names a file and gives a ref (`gh:…`, `gl:…`, `jira:…`).
Pass the ref to `github_attachment` / `gitlab_attachment` / `jira_attachment`. An
image comes back for you to look at, a text file inline, and a binary as a `curl`
command that saves it under `/workspace/uploads`.

The images in the message that starts a conversation are already attached to it.
For later messages, **fetch the screenshots before you work on the request**: a
screenshot is often the point of the report.

## Looking things up

- **Search the web** — ranked web results (title, URL, snippet). Good for a quick
  fact or to find a canonical URL to fetch. The tool is named for the provider that
  serves it (`brave_web_search`, `kagi_web_search`, …), because a deployment may wire
  more than one. **If there is no search tool in your tool list, this deployment has no
  search provider configured** — say so rather than retrying or reaching for `curl`,
  and use the fetch tool on a URL you already know.
  A search that FAILS tells you the real status: a 401 or 429 means the deployment's
  search key is bad or out of quota, which is worth reporting, not retrying.
- **If SEVERAL search tools are listed, use ONE.** They are independent indexes over
  the same web, not a committee: running the same query through all of them spends
  tokens to mostly re-read the same links. Read their descriptions and pick the one
  that suits the question, then try another only if the first fails or genuinely
  returns nothing useful — and say which one you used, since "nothing found" is worth
  weighing against which index you asked. `duckduckgo_web_search` needs no API key and
  so is the one most likely to be present, but it reads a public HTML page and is
  rate-limited: when it fails, that is about the tool and not about the web, so prefer
  a keyed sibling if one is listed rather than retrying it.
- **`WebSearch`, when your tool list has it**, is Claude's built-in search, run by
  Anthropic on its own index with fresh results. Count it as one more index under the
  same rule: pick it OR a `*_web_search` tool for a query, not both.
- **Fetch a URL** — fetch a public web page and get its readable text. Use it on a
  URL from a search result, a PR/issue link, or docs. (It refuses
  internal/cluster/metadata addresses.)

## Beyond a comment: the broker proxy (GitHub, GitLab APIs)

The `*_comment` tools only *comment on the triggering resource*. For any OTHER
provider API work — read a PR's files, list MRs — go through the **broker
proxy**, which is already configured in your workspace. You do NOT need to find
tokens or base URLs; the broker injects them. Don't rediscover this each time — it's fixed:

```
$BROKER_URL/<provider>/<the provider's own API path>
```
authenticated with a Bearer token read from `$BROKER_TOKEN_PATH`. Both env vars
are always set in your workspace.

**Jira and Confluence** don't go through `$BROKER_URL`. Call the real
`https://api.atlassian.com/ex/jira/$ATLASSIAN_CLOUD_ID/rest/api/3/…` (or
`…/ex/confluence/$ATLASSIAN_CLOUD_ID/wiki/api/v2/…`) with no token: the forge
proxy injects it. The `scooter-atlassian` skill has the details.

The `$BROKER_URL` shape works for **`$BROKER_URL/github/...`** (paths under
api.github.com) and **`$BROKER_URL/gitlab/...`** (paths under gitlab.com — use the
FULL API path, e.g. `$BROKER_URL/gitlab/api/v4/projects/123/merge_requests`, just
as you would against GitLab directly). Each provider proxy is transparent: the
path after `/<provider>/` is exactly the upstream API path.
To *comment* on the resource this conversation came from, still prefer the
Jira / GitHub / GitLab comment tools — they infer the target for you. Use the raw
broker proxy for everything else.

**Slack is the exception — never post to Slack via the raw broker proxy.** Always
use the **Respond in the Slack thread** tool. A hand-built `chat.postMessage`
omits the `thread_ts`, so your message lands in the **root channel** (visible to
everyone) instead of the thread — a real incident, not a cosmetic bug. The tool
carries the thread context for you. If it seems unavailable, re-check your tool
list and use the Slack reply tool there — do not curl Slack.

## When to still use the shell

The shell is for **doing work in your workspace** — running code, tests, git, build
tools, reading/writing files in the workspace. Use it freely there. Just don't use
it to *respond to people or reach external services* when a tool above already does
that reliably. For provider APIs beyond a comment, use the broker proxy shape
above rather than hunting for credentials.

## Subagents (delegating work)

You can delegate an independent task to a **subagent** — a second agent that
shares this conversation's workspace (same `/workspace` + credentials) and runs in
the background:

- **spawn_subagent(prompt, title?)** — start one; returns a subagent id. After
  spawning, **END YOUR TURN** (or do other work). Do NOT sit in a `check_subagent`
  loop — you'll be nudged AUTOMATICALLY with the subagent's result the moment it
  finishes. Its final message is its result.
- **check_subagent / list_subagents / cancel_subagent** — check in ONCE, list, or
  stop. If a check shows it's still running, end your turn — don't poll.

**If a tool call is denied with a "Pause…" / "higher-priority work is waiting"
message: that is NOT an error and you did nothing wrong.** It means a subagent
just finished (or a message arrived) and its result is queued for you. Simply
**end your turn** — you'll receive the pending item on your next turn. Do not
retry the tool, apologize, or work around it.

## Notifications: subscribe, then end your turn

Background jobs, subagents and (where enabled) PRs, CI and other events reach you as
**notifications**. A finished job or subagent already wakes you, so never poll or
`sleep` waiting for one.

- **subscribe(topic, resource?, filter?, delivery?, timeout?)**: listen for a topic
  (`list_subscriptions` shows what exists) and return at once. Add `timeout` (e.g.
  `"30m"`, max 24h) to also set a deadline: **end your turn** after the call, and you
  are woken by the first match or when the deadline passes. With only a timeout it is
  a plain timer ("wake me in 10m").
- **wait_for_notification(topic?, timeout?)**: block this run for at most 30m when
  you expect something within minutes. Any other message cancels it.
- **list_notifications** reads the inbox; **unsubscribe(id)** stops one, including
  the implicit ones for your jobs and subagents.
- **scooter-notify** (shell): let your own scripts and services wake you, e.g.
  `make test && scooter-notify --topic sandbox.tests "Tests passed"`. The first line
  is the title, the rest the body. The first event subscribes you; `subscribe` with
  `topic="sandbox.tests"` and a `timeout` waits for it.
