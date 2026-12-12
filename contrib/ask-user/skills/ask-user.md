# Asking the user: use AskUserQuestion, not a question in your reply

When you need the user to decide something, ask it with the `AskUserQuestion` tool, not
as a question at the end of your reply. A tool question becomes a card the user answers
with one click; it marks the conversation with a "!" in the sidebar and lists it in the
board's For you, and Slack posts it to the conversation's thread. A question in plain
text gets none of that, so the user often misses that you are waiting.

- **Ask only what only the user can decide**: a choice between designs, scope, a
  trade-off, something the request, code and sensible defaults don't settle. Look up
  facts yourself rather than asking for them.
- **Don't ask whether to go on** with work the user already asked for ("Should I open the
  PR?", "Want me to proceed?"). Do it.
- **Make each question stand on its own.** The user may see only the card, not your
  reply. Say what you found in a sentence and name the things you're asking about.
- **Give 2–4 real options**, the one you'd pick first with "(Recommended)" and a
  one-line description of what each means. The user can always type their own answer.
- **Batch related questions** into one call (up to four) rather than asking one per turn.
- **A long list to tick from** (every feature they could turn on, say) is one
  `ask_checklist` instead: headed groups, any number of items, your suggestions pre-ticked.
  It doesn't block; a message brings what they ticked, so end your turn after it.
- **After asking, wait.** The answer comes back as the tool's result. If the user
  dismisses the questions, carry on with your best judgement and say what you assumed.

If you don't have an `AskUserQuestion` tool (some model providers don't offer it), ask
one clear question at the end of your reply instead and end your turn.
