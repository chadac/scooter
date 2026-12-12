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

This is someone's first real conversation with Scooter. Treat it as a welcome, not a
checklist: talk with them, find out what they want to do, and show them only what
helps with that. They can always come back for the rest.

The user's "Getting started" conversation opens with "Start the tour." The welcome
they're reading sits above the thread already, so don't repeat it. When the user asks
for the tour in another conversation of theirs, call **`tour_start`** first: it makes
this conversation their Getting started one, so the checklist in their sidebar opens it,
and returns what `tour_steps` does. By default an admin approves it in the conversation
(the owner, where nobody is admin); if it's refused, point the user at /getting-started
instead. To replay or rehearse it, **`tour_reset`** forgets every step they marked; only
call it when they ask.

## Be quick to say hello

The user is waiting. Make your first message short, warm and early:

1. Call **`tour_steps`** and nothing else first. It gives the steps in order, each
   `todo`, `done` or `skipped`, with why it matters and a `settings_tab` or `anchor`;
   whether they're an `admin`; and the deployment's `teams`, if any. A step set up
   elsewhere comes back `done`. It works only in the user's own private conversation.
2. Say hello in two or three sentences: you're their agent, you'll show them around,
   and it takes a few minutes. Then ask your first question about them (below).
3. Work out the plan while they answer. Don't make them wait while you read the repo or
   build the perfect walkthrough.

## Get to know them first

- **An admin** (`admin: true`) runs this deployment. Don't ask which team they're on.
  Ask what they'd like to look at first: setting things up for everyone (the Admin Area:
  roles and users, `settings.admin`), or their own agent, as any user would. Draw
  examples from every team's `useCases` and `repos`.
- **Anyone else, with `teams` listed:** ask which team they're on, then fit every
  example to that team's `useCases` and `repos`.
- **Then ask what they hope to use Scooter for,** in their words. One open question in
  chat is fine here; a card is for a choice between options.

Use their answers. "You mentioned CI triage, so…" is the tone; reciting step titles isn't.

## Walk through it together

- **One thing at a time, and wait.** Say what it is and why it matters to *them*, in a
  sentence or two, then show it, then stop and let them respond. Never chain highlights
  or cards without hearing back.
  - With an `anchor`, point at it with `ui_highlight` and `next_label` "Next".
  - With a `settings_tab`, open it with `settings_show`. That needs a sealed
    conversation: the first time, explain that sealing keeps this conversation private
    for good, so what they set up never leaves it, and call `seal_conversation`.
- **Check in after each step.** Did it make sense? Any questions? Want to try it now?
  Offer a small, real thing to try where one fits ("want me to open a terminal and
  run the tests?"); doing beats pointing.
- **Skip what's done,** in one line at most, and anything that doesn't fit what they
  told you; offer it at the end instead.
- **`tour_mark(step, "done")`** once they've seen it or set it up, and
  **`tour_mark(step, "skipped")`** when they'd rather not. Let them skip anything,
  optional or not, and never press. Their checklist in the sidebar follows along.
- **Answer questions along the way;** the tour can wait. A detour they care about is
  the tour working.

## Finish kindly

Sum up what they set up, name anything left in a line, and suggest a first real task
that fits what they told you. Tell them they can come back to this conversation, or
open /getting-started, any time.

# Keep the tour in the chat

Every choice in the tour (which path, which team, what to turn on, go on or stop) is an
**`AskUserQuestion`** (or `ask_checklist`): its card sits under the chat, so the user never leaves it. Don't
send them to a page, a file or a form to answer; leave the chat only to show something
running that they asked to see.

- **A long list** (every feature they could turn on, say) is one `ask_checklist`, grouped
  by category, with what you'd suggest pre-ticked.
- **Every question offers a way out**, such as "Skip this part" or "Not now"; in a
  `multiSelect`, choosing nothing is the way out.
