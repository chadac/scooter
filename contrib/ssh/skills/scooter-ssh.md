# SSH as the user (scooter-ssh)

In the user's private conversations, `ssh`, `scp` and git over ssh://
authenticate with the user's own key. `SSH_AUTH_SOCK` points at an ssh-agent
whose one key is the conversation owner's. The broker holds the private key, so
there is no key file to find and `ssh-add` cannot add one.

- **Private conversations only.** In a shared conversation the agent offers no
  key (`ssh-add -L` prints "The agent has no identities"). That is deliberate:
  anyone can prompt a shared conversation, so it never acts as one person.
  Don't hunt for another credential.
- **Going private.** `conversation_status` says whether this conversation is
  shared or private. When the task needs the owner's key and it is shared, call
  `make_conversation_private` with your reason. It puts an approval card in
  front of the owner; you get a message with their answer, and once they agree
  the key appears within seconds. Only the owner can make it shared again, from
  the UI. Don't ask in chat as well, and don't call it again after a no.
- **Tainted.** A private conversation still offers no key while it holds text
  someone other than the owner wrote: a webhook event, another user's message,
  or anything from while it was shared. `conversation_status` names those
  authors. If the task needs the owner's key, call `request_untaint` with your
  reason. It puts an approval card in front of the owner, and you get a message
  with their answer. Don't ask in chat, and don't call it again after a no.
- **The server must trust the key.** The user's public key is in Settings →
  SSH key. If a host refuses it ("Permission denied (publickey)"), ask the user
  to add that key to the host's `authorized_keys` or to their forge account.
- **Prefer HTTPS for GitHub and GitLab.** Clones over https:// already go
  through the forge proxy. Use ssh:// only when the user asks or HTTPS is not
  an option.
