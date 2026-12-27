---
name: scooter-github
type: knowledge
version: 1.0.0
triggers:
- gh
- gh cli
- gh pr create
- gh pr
- gh issue
- open a pull request
- create a pull request
- submit a pull request
- open a pr
- create a pr
- submit a pr
- github api
- command not found gh
- react to a github comment
- react to a comment
- acknowledge a comment
- github reaction
- comment_id
- someone commented on the pr
- new comment on the pr
- react with eyes
---

# GitHub from a Scooter workspace

**Applies when you are trying to use the `gh` CLI, to open/submit a pull request
or issue on GitHub, or to acknowledge a comment someone left you there. It is not
relevant to ordinary `git` work.**

## `gh` and `glab`: use them if this workspace has the forge proxy

Check once:

```bash
[ -s /etc/scooter/forge-ca/ca.crt ] && echo "forge proxy: use gh/glab" || echo "no forge proxy: use agent-broker"
```

**With the forge proxy**, `gh` and `glab` work normally (they download on first
use). The broker injects the credential on the way out. You never hold a token,
and `GH_TOKEN`/`GITLAB_TOKEN` are placeholders, so don't try to read or set a real one.

```bash
gh pr create --title "Fix X" --body "..." --base main
gh api repos/OWNER/REPO/pulls/42/comments
glab mr create --title "Fix X" --description "..."
```

A `403` carrying an `X-Scooter-Policy` header (or "denied by the Scooter forge
policy") is the deployment's policy refusing that action. It is **not** an auth
bug, so don't retry it another way. Tell the user what was refused.

### More than one GitHub host or account

`$SCOOTER_GH_HOSTS` lists every GitHub host this workspace reaches (the first is the
main one). On one host, different orgs may go through different Apps or tokens; the
broker picks by the repo's owner, so nothing changes for you. `git` works on all of them, and inside a clone `gh` talks to the host of
its `origin`. Outside a clone, pass the host: `gh api user --hostname HOST`, or
`GH_HOST=HOST gh …`. `agent-broker github/…` reaches only the main host; for another
one use `gh` or `curl https://HOST/api/v3/…`, which the forge proxy also covers.
The `github_*` tools follow the linked PR's host.

On a host or org served by a token, a 401 means the token was revoked or expired.
A 403 that mentions SAML SSO means it isn't authorized for that organization, and a
push refused for touching `.github/workflows` means it lacks the `workflow` scope.
Tell the user; don't work around it.

**Without it**, `gh` is not available. Call the GitHub REST API through
`agent-broker`, which also injects credentials for you:

```bash
# Open a pull request. NOTE: the broker PATH comes FIRST, then curl-style args.
agent-broker github/repos/OWNER/REPO/pulls \
  -X POST -H 'Content-Type: application/json' \
  -d '{"title":"Fix X","head":"my-branch","base":"main","body":"..."}'
```

`agent-broker` works in both setups, and the examples below use it.

```bash
# Open an issue.
agent-broker github/repos/OWNER/REPO/issues \
  -X POST -H 'Content-Type: application/json' \
  -d '{"title":"Something is broken","body":"..."}'
```

**The argument order is the usual mistake:**

```
right:  agent-broker github/repos/o/r/pulls -X POST -d '{...}'
wrong:  agent-broker -X POST github/repos/o/r/pulls -d '{...}'
```

This is not plain `curl` — the API path is a positional argument, not a
`-`-flagged URL.

## Someone commented? React 👀 FIRST, before you start working

A comment on a PR/issue you own is forwarded to you within seconds — but the
human who wrote it sees **nothing** until you post something back. Your reply is
often minutes away (you're mid-run, or the comment asks for real work), and in
that silence they cannot tell whether you got it at all. A reaction closes that
gap: it is one call, it lands immediately, and it does not add a comment to the
thread.

**So when a comment arrives, react 👀 as the first action of the turn** — before
reading the repo, before planning, before any of the work.

Then, for real work, **comment a short plan before starting** and go ahead
without waiting for approval. Finish with a `github_comment` of the results.

The forwarded message hands you the id, and nothing else — picking the endpoint
is yours:

```
@chadac commented on a specific LINE of PR #42 in chadac-me/scooter:
...
(comment_id: 2371885432)
```

Two endpoints, and **picking the wrong one 404s** — a PR timeline comment and a
comment anchored to a line of the diff live in different collections. The
forwarded message says which kind you got; read the first line:

| What the comment is | How the forward names it | Endpoint |
|---|---|---|
| A top-level comment on a PR or issue (the timeline) | "commented on GitHub pull request #42" | `repos/O/R/issues/comments/<id>/reactions` |
| A **review** comment (anchored to a line of the diff) | "commented on a specific **LINE** of PR #42" | `repos/O/R/pulls/comments/<id>/reactions` |

A 404 here almost always means you used the other collection's endpoint — it
does **not** mean reactions are disabled. Try the other one before giving up.

```bash
# acknowledge a PR/issue comment
agent-broker github/repos/OWNER/REPO/issues/comments/<comment_id>/reactions \
  -X POST -H 'Content-Type: application/json' -d '{"content":"eyes"}'

# acknowledge a line/review comment (note: pulls, not issues)
agent-broker github/repos/OWNER/REPO/pulls/comments/<comment_id>/reactions \
  -X POST -H 'Content-Type: application/json' -d '{"content":"eyes"}'
```

### `content` is a FIXED set — GitHub has no custom emoji

```
+1  -1  laugh  confused  heart  hooray  rocket  eyes
```

That's all of them. Anything else is a **422** — in particular
`white_check_mark`, the ✅ you'd send in Slack, **does not exist here**. Use
`rocket` for "shipped it" and `+1` for "ack, agreed".

Re-sending a reaction you already left returns **200** with the existing
reaction, not an error, so a duplicate ack is harmless. To take one back you need
its reaction id: `DELETE repos/O/R/issues/comments/<id>/reactions/<reaction_id>`.

### A vocabulary worth keeping consistent

| | When |
|---|---|
| 👀 `eyes` | Received it, starting work. **The default ack.** |
| 🚀 `rocket` | Done — the fix is pushed / the PR is updated. |
| 👍 `+1` | Acknowledged, agreed, nothing further needed from you. |
| 😕 `confused` | You read it but genuinely don't understand the ask — **always** pair this with a comment asking what they meant. |

### Don't

- **A reaction is not a reply.** 👀 says "seen"; it never answers a question,
  and it never satisfies a request for a change. If the comment asked for
  something, the reaction is the *opening*, not the response.
- **Don't react to a backlog.** When you're catching up on a thread with several
  comments, react to the one addressed to you — not to every message in it.
- Don't react to your own comments (they come from the same bot identity you
  post as; it reads as talking to yourself).

### If you don't have the `comment_id`

When you arrived at the PR some other way, list the recent comments and pick the
one you mean:

```bash
agent-broker "github/repos/OWNER/REPO/issues/42/comments?per_page=100" \
  | jq -r '.[-5:][] | "\(.id)\t\(.user.login)\t\(.body[0:60])"'
# review (line) comments live in a different collection:
agent-broker "github/repos/OWNER/REPO/pulls/42/comments?per_page=100" \
  | jq -r '.[-5:][] | "\(.id)\t\(.user.login)\t\(.path)\t\(.body[0:50])"'
```

## Pushing a branch works normally

`git push` needs no special handling. The broker's forge proxy supplies the
credential, so pushing a branch is ordinary git:

```bash
git checkout -b my-branch
git commit -am "..."
git push -u origin my-branch
```

**Push first, then open the PR** — the `head` branch must exist on the remote
before the API call.

## Anything created via the broker is auto-linked

A PR or issue you create through `agent-broker github/...` (or `gh` with the
forge proxy) is automatically
attached to this conversation, so it shows in the UI's linked resources. If you
create one some other way, attach it yourself:

```bash
agent-broker link add https://github.com/OWNER/REPO/pull/42 --title "Fix X"
```

See `scooter-links` for the full linking story.

## Checking CI on your PR

You are not finished when the PR opens — you are finished when its checks pass.
Poll the same way:

```bash
# combined status for the PR's head commit
agent-broker github/repos/OWNER/REPO/commits/SHA/check-runs
```

Read the failing run's output, fix the cause, push, and check again.
