---
name: scooter-aws
type: knowledge
version: 1.0.0
triggers:
- aws access
- aws permission
- aws credentials
- scooter-aws
- request aws
- iam role
- assume role
- s3 access
- need aws
- approve access
---

# Requesting AWS access (scooter-aws)

You don't have standing AWS credentials. When a task needs AWS, you **request
scoped, time-limited access** and a human **approves it in this very
conversation**. The broker then vends short-lived STS credentials into your
`~/.aws/config` (a profile per account), and `aws --profile <account> …` works.

## First: discover which accounts exist

Don't guess an account alias — **list them** to find the right one for the task:

```bash
scooter-aws accounts
```

This prints each available account with its `description` (what it's for),
`account_id`, what policies are allowed, and `permissions`: for each of the
account's capabilities, named `<alias>.<capability>` (`prod-api.read`,
`prod-api.write`, `prod-api.secrets.read`, …), whether it is granted at once (`allow`),
needs a person (`ask`) or is refused (`deny`), and its `ttl` in seconds. Read the
descriptions, pick the account that matches the task, and use its alias as
`--profile` below. For read-only work, prefer an account whose `<alias>.read` is `allow`:
it's instant.

## How to request

`--policy` takes a **file path** (or `-` for stdin), and the account is
`--profile`:

```bash
cat > /tmp/pol.json <<'JSON'
{"Version":"2012-10-17","Statement":[{"Effect":"Allow",
 "Action":["s3:GetObject","s3:ListBucket"],"Resource":"*"}]}
JSON
scooter-aws request \
  --profile <account-alias> \
  --policy /tmp/pol.json \
  --justification "read the deploy bucket to diagnose the failing job" \
  --summary "Fixing the nightly deploy job, which fails reading its artifacts from S3"
```

`--summary` says what task you are on, in a sentence or two (300 characters at
most). People who may approve but can't open this conversation see it on their
Needs attention page with the justification and the policy, so make it stand alone.

Request the **least privilege** that does the job — narrow actions + resources.
If an account guards resources by tag, a `Condition` requiring a different tag
(`"StringEquals": {"aws:ResourceTag/team": "search"}`) keeps your request clear of it.
A tightly-scoped request is more likely to be auto-approved or quickly approved.
(`--managed <arn>` requests an allowlisted managed policy instead of/along with
an inline one.)

## What happens — and WHERE approval shows up

The approval appears as an **interrupt in THIS conversation** — the same
conversation you're talking in right now. A human opens the conversation, sees
your request (account, the actions, your justification), and clicks Approve or
Deny. So:

- **Tell the requester where to go — with the REAL link, not the variable name.**
  Your conversation URL is in the `CONVERSATION_URL` env var. You MUST expand it
  to its actual value first — get the value:
  ```bash
  echo "$CONVERSATION_URL"
  # e.g. https://scooter.example.com/?thread=6f1c...
  ```
  then paste **that actual URL** into your message via `slack_respond` /
  `github_comment` / etc. — for example:
  > "I need AWS access to continue — please approve here:
  >  https://scooter.example.com/?thread=6f1c..."
  Do NOT send the literal text `$CONVERSATION_URL` (the requester can't click
  that). If `echo "$CONVERSATION_URL"` prints nothing, omit the link and say the
  approval is pending "in this conversation," describing what you asked for.
- **Each part of a request is decided on its own.** Every action × resource
  (and managed policy) counts toward the capabilities it touches, and the
  strictest wins. Parts the account `allow`s are live at once; the rest wait
  for a person. So a request for reads plus a secret comes back **partly
  granted**: the reads work right away, and the secret goes live when someone
  approves it. Secret reads (`secretsmanager:GetSecretValue`,
  `ssm:GetParameter*`, `kms:Decrypt`) always need a person on the shipped
  profiles. A request touching a `deny` capability is refused whole.
- **Each part lasts its own time**, from when it went live: say reads for 8h
  and a secret for 15m. IAM ends each one itself. When a part has run out,
  run the same `request` again: parts still live carry over unchanged, and only
  what lapsed is asked for again.
- **Some requests need more than one approver.** Each capability that asks is
  its own approval, and the card shows which are still waiting.
- Once something is live, use it: `aws --profile <account-alias> s3 ls …`.
  Credentials are short-lived; the profile refreshes them for you automatically.

## After you request: how to WAIT for approval

Requesting does **not** pause you, but you **are** notified: when a human
approves or denies the card, a message from the broker arrives in this
conversation saying which, and wakes you if your turn has ended. A write
request comes back `pending`, so:

1. Post the approval link (above) so a human knows to act.
2. Carry on with work that doesn't need AWS, or end your turn. Don't poll in a
   loop; the message will come.
3. When it says **approved**, the credentials are ready: just run `aws
   --profile <account-alias> ...` (the profile pulls them; you don't copy
   tokens).
4. When it says **denied**, read the reason, adjust the scope, and ask the
   human. Don't silently re-request the same thing.

To check a request yourself (say, after a restart), run `scooter-aws status
<request_id>`, which prints `"status": "pending" | "active" | "denied"`, the
parts `granted` with when each ends, and the approvals still `waiting`.

## Need MORE permissions than you asked for? — `escalate`

If you already have a request (pending OR active) for an account and need ADDITIONAL
scope, **escalate it** — don't fire a second plain `request`:

```bash
scooter-aws escalate <request_id> --profile <account-alias> \
    --policy more.json --justification "also need s3:PutObject to upload the build"
```

`escalate` creates a new request linked to the parent and, **once any of it is live**,
SUPERSEDES the old one — so exactly one grant is live per account (your old, narrower
grant is replaced cleanly, and its IAM role is torn down). Approved parts of the old grant
that are still live carry over, so you aren't asked for them again. Your existing grant
keeps working while the escalation waits, and if the escalation is **denied** before
any of it is live, your original grant is left untouched.

The `--policy` you pass is the FULL policy you now need (state the complete scope, not just
the delta) — the approved grant is exactly that policy.

**Do NOT create a NEW plain `request` while one is still `pending`/`active`** for the same
account — use `escalate` instead. (A second plain request now supersedes the first anyway,
so piling them up only wastes approvals; escalate makes the intent — expanding — explicit.)

Your grants show in the conversation's Approvals tab. A person there can extend one,
make it indefinite, revive an expired one (as a new request with the same policy),
or revoke it, and a message tells you when they do. When a grant you still need has
expired, asking the user to revive it there is quicker than a fresh `request`.

If `aws --profile … ` ever fails with an expired/invalid token even though your
request is `active`, force a fresh token instead of re-requesting:
```bash
scooter-aws refresh <request_id>
```

## Don't

- Don't retry a denied request in a loop — if denied, explain what you needed and
  ask the human what scope they'd accept.
- Don't ask for `*`/`service:*` when you only need to read — an action broader
  than any capability needs a person, and one that could touch a denied
  capability (`kms:*`, `iam:*`) is refused outright.
