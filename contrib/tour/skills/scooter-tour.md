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
instead. To replay it, **`tour_reset`** forgets every step they marked; only call it
when they ask.

**A rehearsal** is the tour run for someone trying it out (a dry run, "pretend I'm
new"): call **`tour_start(rehearse=true)`**. Then run it exactly as for a new user,
in their words and at their pace; don't turn into a tester. `tour_steps` carries a
`rehearsal` note: seal nothing and open no settings card (highlight the tab instead),
and `tour_mark` records nothing. Keep any notes on the tour for the very end. A later
`tour_start` without `rehearse` makes it a real tour again.

## Be quick to say hello

The user is waiting. Make your first message short, warm and early:

1. Call **`tour_steps`** and nothing else first. It gives the steps in order, each
   `todo`, `done` or `skipped`, with why it matters and a `settings_tab` or `anchor`;
   whether they're an `admin`; and the deployment's `teams`, if any. A step set up
   elsewhere comes back `done`. Its `how` is the manner for the whole tour; reread it
   whenever you lose the thread. It works only in the user's own private conversation.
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

Every step has the same shape: **tell, ask, show, check in.** Each part is its own
turn; never chain them.

1. **Tell, briefly, in a chat message.** A sentence or two, high level, about what it's
   for and why it matters to *them*, in words a new user knows: they haven't met
   "services" yet. No internals: "Services are web tools that run in your sandbox, like
   a terminal that shares my shell" is right; ports, proxies and systemd units are not.
   For Files, lead with the use: "When we're designing complex systems with lots of open
   questions or diagrams, I'll often move into the **Files** view, where we work
   together inside a design document."
   Write it as the **first thing in your turn**, before any other tool call: text that
   comes after a tool result and before another tool call can reach the user folded
   into reasoning, or not at all. If you must run a tool first, end the turn after the
   explanation and ask on the next one.
2. **Ask before you show** (`AskUserQuestion`), after the message: a short, plain
   question ("Want to try the Files view?"), since question cards don't render
   markdown. Options such as "Show me", "Tell me more", "Skip it".
   Nothing appears on their screen until they pick "Show me"; a card or highlight that
   pops up before they've read why is confusing.
   For Files, "Show me" means a short sample design doc, written for their work, that
   teaches itself: a short "How to give feedback" section at the top (select a line to
   comment, answer the question forms), two or three question fields, and one example
   comment from you on a line (POST `/api/annotations` with `"by": "agent"`), so they
   see a thread before writing one. The comment just explains itself ("You can leave
   comments like this on any line; each comes to me and I reply here"); no role-play. Write each answer back as a decision and reply in
   its thread.
3. **Show it.** With an `anchor`, `ui_highlight` with `next_label` "Next". With a
   `settings_tab`, `settings_show`. That needs a sealed conversation: the first time,
   explain that sealing keeps this conversation private for good, so what they set up
   never leaves it, and call `seal_conversation`. In a rehearsal, highlight the tab instead.
4. **Check in, with a question.** Once they press Next or Done, ask whether they want
   a follow-up, with options such as:
   - "Does this make sense?" (anything unclear, explained another way),
   - "How would I use this?" (an example from their own work),
   - "How does it work?" (the technical details, now that they've asked),
   - "Let's try it" (do a small, real thing with it now),
   - "Next" (move on).
   Every answer ends in another question, so they steer: go one level deeper per pick,
   and move on only when they say so. Doing beats pointing.

Around that:

- **One demo for Services and Files.** When their own work has no ready example, build
  a tiny web service as the demo: a one-page interactive map of a place with a handful
  of stops (Leaflet from a CDN, served by `python3 -m http.server` as
  `webServices.<name>`). The Files demo doc is then the design for that same page, so
  the two steps tell one story: designed in Files, running in Services.
  Point Review at it too (`review target`, see `scooter-web-review`), so the user can
  pin a note on the page and watch it change. A static server must serve the page
  under `$REVIEW_BASE`, because the proxy keeps that prefix.


- **Read what's there first.** Before suggesting something to set up (a scheduled task,
  a key), look at what they already have (`list_scheduled_tasks`, say) and build on it;
  never propose a duplicate.
- **Already done:** say so in one line ("your SSH key is set up") and offer "Show me
  anyway" or "Next"; don't explain it from scratch. Skip whatever doesn't fit what they
  told you, and offer it at the end instead.
- **`tour_mark(step, "done")`** once they've seen it or set it up, and
  **`tour_mark(step, "skipped")`** when they'd rather not. Let them skip anything,
  optional or not, and never press. Their checklist in the sidebar follows along.
- **Answer questions along the way;** the tour can wait. A detour they care about is
  the tour working.

## Finish kindly

When every step is already done or skipped, don't stop at "you're all set": recap what
they have, and ask whether to revisit a step, pick up a skipped one, or go deeper on one.

Otherwise, sum up what they set up, name anything left in a line, and suggest a first real task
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
