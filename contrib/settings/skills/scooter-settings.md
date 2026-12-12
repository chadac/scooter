---
name: scooter-settings
description: "Showing the user a settings tab in chat. When the user needs to set something up in Scooter's settings (an SSH key, a commit identity, a scheduled task), open that tab as a card in the conversation with settings_show instead of sending them to the Settings page. It only works in a sealed conversation."
---

# Settings in chat

`settings_list` names the settings tabs you can open. `settings_show(tab, reason)`
draws one as a card at the end of the conversation, and the user fills it in there.

- **Only in a sealed conversation.** If the call fails, it says what to call first,
  usually `seal_conversation`. Ask the user before sealing: a sealed conversation
  stays private for good.
- **You never see the values.** When the user presses Done you get a message with
  short summaries of what changed, such as "replaced the SSH key". Don't ask them
  to paste the same thing in chat.
- **One card at a time.** Open the next tab after the user finishes this one.
