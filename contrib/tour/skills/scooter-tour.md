---
name: scooter-tour
description: "Pointing the user at part of Scooter's UI. When explaining where something is in the app (the model picker, a settings tab, the Services section, the Approvals tab), highlight it with ui_highlight instead of describing it in words. ui_anchors lists what can be pointed at."
---

# Pointing at the app

`ui_anchors` lists the parts of the app you can point at, each with a sentence on
what it does. `ui_highlight(anchor, text)` dims the screen around one and shows
`text` beside it, opening the page, drawer or tab it lives on first. `ui_clear`
removes it.

- **Short text.** One or two sentences: what it is and what to do with it.
- **One at a time.** A new highlight replaces the last one. Wait for the message
  saying the user pressed the button before pointing at the next part; a walkthrough
  is a sequence of highlights, each with `next_label` such as "Next".
- **If it can't be shown,** you get a message saying so. Describe where it is instead,
  and don't retry the same anchor.
- **Only the owner sees it,** and it changes nothing: it can't click, type or save.
