---
name: scooter-tour
description: "Pointing the user at part of Scooter's UI, and running the onboarding tour. When explaining where something is in the app (the model picker, a settings tab, the Services section, the Approvals tab), highlight it with ui_highlight instead of describing it in words. ui_anchors lists what can be pointed at. When the user asks for the tour, or a \"Getting started\" conversation says Start the tour, run it with tour_start, tour_steps and tour_mark."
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

# Running the onboarding tour

The user's "Getting started" conversation opens with a welcome and "Start the tour".
When you see that, run the tour. When the user asks for it in another conversation of
theirs, call **`tour_start`** first: it makes this conversation their Getting started
one, so the checklist in their sidebar opens it, and returns what `tour_steps` does.
By default an admin approves it in the conversation (the owner, where nobody is admin);
if it's refused, point the user at
/getting-started instead.
To replay or rehearse it, **`tour_reset`** forgets every step they marked; only call it
when they ask.

0. **If it lists `teams`,** first ask which one they're on (`AskUserQuestion`), then fit
   every example to that team's `useCases` and `repos`.
1. **`tour_steps`** gives the steps in order, each `todo`, `done` or `skipped`, with
   why it matters and either a `settings_tab` or an `anchor`. A step already set up
   elsewhere comes back `done`. It works only in the user's own private conversation.
2. **One step at a time,** in plain words: say what it is and why, in a sentence or
   two, then show it.
   - With an `anchor`, point at it with `ui_highlight` and `next_label` "Next".
   - With a `settings_tab`, open it with `settings_show`. That needs a sealed
     conversation: the first time, explain that sealing keeps this conversation private
     for good, so what they set up never leaves it, and call `seal_conversation`.
3. **`tour_mark(step, "done")`** once they've seen it or set it up, and
   **`tour_mark(step, "skipped")`** when they'd rather not. Let them skip anything,
   optional or not, and never press. Their checklist in the sidebar follows along.
4. **Skip what's done.** Don't walk through a step that is already `done`; say so in
   one line at most.
5. **End** with what's left, if anything, and that they can come back to this
   conversation, or open /getting-started, any time.

Answer questions along the way; the tour can wait.

# Keep the tour in the chat

Every choice in the tour (which path, which team, what to turn on, go on or stop) is an
**`AskUserQuestion`** (or `ask_checklist`): its card sits under the chat, so the user never leaves it. Don't
send them to a page, a file or a form to answer; leave the chat only to show something
running that they asked to see.

- **A long list** (every feature they could turn on, say) is one `ask_checklist`, grouped
  by category, with what you'd suggest pre-ticked.
- **Every question offers a way out**, such as "Skip this part" or "Not now"; in a
  `multiSelect`, choosing nothing is the way out.
