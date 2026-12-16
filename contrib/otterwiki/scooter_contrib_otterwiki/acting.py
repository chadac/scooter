"""Who the wiki sees: the identity headers it trusts, and who a commit credits.

As with forge commits (`commit_identity.resolve`), the owner's untainted private
conversation acts as the owner; any other conversation acts as the bot's wiki user,
crediting the owner as co-author. Whether a conversation may write at all is
`contribs.otterwiki.permissions`'s call; the wiki's roles then decide what the
acting user may do.
"""

from __future__ import annotations

from dataclasses import dataclass
from urllib.parse import quote

from scooter_broker_lib import commit_identity
from scooter_broker_lib.commit_identity import Person
from scooter_broker_lib.owner import OwnerResolver

API_HEADER = "X-Scooter-Api"
# Otter Wiki needs an email; reads need no real one.
NO_EMAIL = "{user}@users.scooter.invalid"


class Refused(Exception):
    """Why this conversation cannot make the call; the message is for the agent."""


@dataclass(frozen=True)
class Acting:
    """The headers a call carries, and who its commit credits besides the author."""

    headers: dict[str, str]
    co_author: Person | None = None

    def credit(self, message: str) -> str:
        """`message` with a Co-authored-by trailer for the co-author, if any."""
        if self.co_author is None:
            return message
        return f"{message.rstrip()}\nCo-authored-by: {self.co_author.ident()}"


@dataclass(frozen=True)
class Wiki:
    owners: OwnerResolver | None
    user_header: str
    email_header: str
    public_url: str = ""
    # The wiki user id the bot acts as outside the owner's private conversation.
    bot_user: str = "scooter"

    def link(self, page: str) -> str:
        return f"{self.public_url}/{quote(page)}" if self.public_url else page

    async def acting(self, conversation_id: str, *, write: bool) -> Acting:
        """Who this conversation acts as, or Refused when no author can be named."""
        if self.owners is None:
            raise Refused("the wiki is not configured on this broker")
        access = await self.owners.access(conversation_id)
        owner = access.owner if access else None
        if not owner:
            raise Refused("this conversation has no known owner, so the wiki cannot tell who is asking")
        if access.acting_user == owner:
            wiki_user, author, co_author = owner, await commit_identity.person(owner), None
            missing = (
                "the owner has no commit identity, which their wiki edits are authored as; "
                "call commit_identity_get to see or propose one"
            )
        else:
            ident = await commit_identity.resolve(None, owner)
            wiki_user, author, co_author = self.bot_user, ident.author, ident.co_author
            missing = (
                "wiki edits outside the owner's private conversation are authored as the "
                "deployment's bot, which has no commit identity"
            )
        if write and author is None:
            raise Refused(missing)
        headers = {
            self.user_header: wiki_user,
            self.email_header: author.email if author else NO_EMAIL.format(user=wiki_user),
        }
        if write:
            headers[API_HEADER] = "1"
        return Acting(headers, co_author)
