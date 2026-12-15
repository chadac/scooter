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

## Your design docs are published for you

In the owner's conversations, Markdown under `designs/` and `research/` in the
workspace is copied to the wiki 30 seconds after your last save:
`designs/x.md` becomes `Designs/x`, and `research/t/report.md` becomes
`Research/t`. Images the file links to become attachments, and links to other
synced files point at their pages. Keep writing the files as usual; don't
`wiki_write` them as well.

- An edit someone makes in the wiki comes back into the file, if you haven't
  changed it since.
- If you both changed it, nothing is published and you get a message with the
  difference. Edit the file into the version you want, and that is published.
- If the page name already belongs to someone else, your file is published
  under a suffixed name, and you are told which.
- Deleting the file leaves the page; removing it is a person's call.

Git is for bulk work across many pages. Pass the broker token, which plain git
doesn't send:

```sh
git -c http.extraHeader="Authorization: Bearer $(cat /var/run/secrets/broker/token)" \
  clone "$BROKER_URL/otterwiki/.git" wiki
```

Pushing asks a person first.
