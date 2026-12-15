# The wiki: reading and writing pages

The deployment has a shared wiki (An Otter Wiki) where people keep notes and
finished designs. The `wiki_*` tools reach it as the conversation's owner, so you
see what they can see, and your edits are commits authored as them.

**Reading** works in any conversation:

- `wiki_search` finds pages containing all of your words. Search before writing a
  new page, since one on the topic may already exist.
- `wiki_list` lists page paths, optionally under a folder such as `Designs`.
- `wiki_read` returns a page's Markdown and the revision you read.
- `wiki_history` and `wiki_changes` show who changed what, and when.

**Writing** works only in the owner's private conversation that nobody else has
written in, and only if the owner may edit the wiki. Anywhere else the write tools
return an error saying why; tell the user rather than retrying.

- To create a page, call `wiki_write` with no `base_revision`. It fails if the
  page exists; read it and edit it instead.
- To edit, `wiki_read` the page, change it, and pass the revision you read as
  `base_revision`. If someone saved in between you get a conflict: read again and
  apply your change on top of theirs. Never overwrite a page you haven't read.
- Write a short commit message saying what changed, as for a git commit.
- `wiki_rename` and `wiki_delete` ask a person first. A deleted page stays in the
  history, so it can be restored.

Page paths are folders and names, like `Designs/Wiki sync`. When you tell the user
about a page you wrote, send the link the tool gave you.
