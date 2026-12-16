# The wiki: reading and writing pages

The deployment has a shared wiki (An Otter Wiki) where people keep notes and
finished designs. Who the `wiki_*` tools act as depends on the conversation:

- In the owner's private conversation that nobody else has written in, they act
  as the owner. You see what the owner can see, and your edits are commits
  authored as them.
- Anywhere else (a shared conversation, or one someone else wrote in), they act
  as the deployment's bot. You see what the bot's wiki user can see, and your
  edits are authored by the bot, with a `Co-authored-by:` line naming the owner.

**Reading** works in any conversation:

- `wiki_search` finds pages containing all of your words. Search before writing a
  new page, since one on the topic may already exist.
- `wiki_list` lists page paths, optionally under a folder such as `Designs`.
- `wiki_read` returns a page's Markdown and the revision you read.
- `wiki_history` and `wiki_changes` show who changed what, and when.

**Writing** works where two things allow it:

1. The deployment's permission rules. By default every change needs the owner's
   private conversation that nobody else has written in. A deployment may let
   other conversations write pages too. Renames, deletes and pushes usually
   still ask a person first.
2. The wiki's own roles. Whoever you act as (the owner or the bot) must be one
   of the wiki's editors.

If either says no, the tool returns an error saying why. The error may tell you
to call `make_conversation_private` or `request_untaint`; that is the owner's
decision, so tell the user rather than retrying.

- To create a page, call `wiki_write` with no `base_revision`. It fails if the
  page exists; read it and edit it instead.
- To edit, `wiki_read` the page, change it, and pass the revision you read as
  `base_revision`. If someone saved in between you get a conflict: read again and
  apply your change on top of theirs. Never overwrite a page you haven't read.
- Write a short commit message saying what changed, as for a git commit.
- `wiki_rename` and `wiki_delete` usually ask a person first. A deleted page stays in the
  history, so it can be restored.

Page paths are folders and names, like `Designs/Wiki sync`. When you tell the user
about a page you wrote, send the link the tool gave you.

## Writing pages as files: `/workspace/wiki/`

Where you may write pages, `/workspace/wiki/` mirrors the wiki. A Markdown file
there is published 30 seconds after your last save, at the page with the same
path: `wiki/Designs/2026-12/Wiki sync.md` becomes `Designs/2026-12/Wiki sync`.
Images the file links to become attachments, and links to other files under
`wiki/` point at their pages. Don't `wiki_write` these pages as well.

Where pages go, unless the user's own skills say otherwise:

- A design doc goes in `wiki/Designs/<YYYY-MM>/<Title>.md`, with the month you
  start it. Write it there from the start, not in `/workspace/designs/`, and
  keep it there when it's revised in a later month.
- A research report goes in `wiki/Research/<YYYY-MM>/<Topic>.md`.
- Anything else goes where `wiki_list` shows similar pages already live.

The sync only adds and overwrites pages:

- If someone else made the page's latest revision, your file isn't published over
  it. You get one message with the difference; edit the file into the version you
  want, and your next save replaces the page.
- Deleting or renaming a file leaves the old page; removing it is a person's call.

## Keeping a local copy: `wiki-sync pull`

Wiki edits don't come into `wiki/` by themselves. Bring them down with:

- `wiki-sync pull <path>...` downloads just those pages, each with its
  attachments. Give the page path (`"Designs/2026-12/Wiki sync"`) or the file's
  own path (`wiki/Designs/2026-12/Wiki sync.md`). A path ending in `/`
  (`Designs/2026-12/`) takes everything in that folder, subpages included.
  Pull only what you need; with no path it downloads the whole wiki. It works
  in any conversation, since it only reads.
- `wiki-sync diff <path>...` shows what a pull would change, without writing.

A pull adds new pages and updates files you haven't changed since they last
synced. Where both you and the wiki changed a file, it keeps yours and prints
the difference: merge their changes into the file, and your next save replaces
the page. Pull before searching `wiki/` with grep, and before revising a page
others may have touched.

Git is for bulk work across many pages. Pass the broker token, which plain git
doesn't send:

```sh
git -c http.extraHeader="Authorization: Bearer $(cat /var/run/secrets/broker/token)" \
  clone "$BROKER_URL/otterwiki/.git" /tmp/wiki-git
```

Pushing asks a person first.
