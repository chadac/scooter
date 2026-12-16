---
name: otterwiki-designs
description: "Where design docs go when the deployment has a wiki. Write every design, proposal or RFC at /workspace/wiki/Designs/<YYYY-MM>/<Title>.md from the start. This replaces the location scooter-design-review gives (a repo's docs/design/ or /workspace/designs/); the rest of that skill still applies. Read it with scooter-design-review whenever you design something."
---

# Design docs go in the wiki

This deployment keeps designs in the wiki, so the doc you write for
scooter-design-review lives at `/workspace/wiki/Designs/<YYYY-MM>/<Title>.md`,
not in a repo's `docs/design/` or in `/workspace/designs/`. Everything else in
scooter-design-review still applies: open questions, the files viewer link,
comments that wake you.

- `<YYYY-MM>` is the month you start the design. Keep the page there when it's
  revised in a later month.
- `<Title>` is a short readable name, like `Keep a workspace awake for a set time`.
- Run `wiki_list` on `Designs` first; if a page on the topic exists,
  `wiki-sync pull` it and revise it rather than starting a new one.
- Link the user to the file in the files viewer as usual
  (`?path=wiki/Designs/<YYYY-MM>/<Title>.md`). It's published to the wiki 30
  seconds after each save, so drafts are visible there too.
- Don't commit the design to a repo unless the user asks.

The otterwiki skill explains how the sync publishes the file and what happens
when someone else edited the page.
