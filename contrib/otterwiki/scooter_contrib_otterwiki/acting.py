"""Acting as the conversation's owner: the identity headers the wiki trusts.

Reads act as the owner in any conversation. Writes do too, but only in the owner's
untainted private conversation, where Scooter already acts as them; the wiki's own
roles then decide what that person may do.
"""

from __future__ import annotations

from dataclasses import dataclass
from urllib.parse import quote

from scooter_broker_lib import commit_identity
from scooter_broker_lib.owner import TAINTED_HINT, OwnerResolver

API_HEADER = "X-Scooter-Api"
# Otter Wiki needs an email; reads need no real one.
NO_EMAIL = "{user}@users.scooter.invalid"


class Refused(Exception):
    """Why this conversation cannot make the call; the message is for the agent."""


@dataclass(frozen=True)
class Wiki:
    owners: OwnerResolver | None
    user_header: str
    email_header: str
    public_url: str = ""

    def link(self, page: str) -> str:
        return f"{self.public_url}/{quote(page)}" if self.public_url else page

    async def headers(self, conversation_id: str, *, write: bool) -> dict[str, str]:
        """The owner's identity headers, or Refused when this conversation may not act as them."""
        if self.owners is None:
            raise Refused("the wiki is not configured on this broker")
        access = await self.owners.access(conversation_id)
        owner = access.owner if access else None
        if not owner:
            raise Refused("this conversation has no known owner, so the wiki cannot tell who is asking")
        person = await commit_identity.person(owner)
        if write:
            if access is None or access.acting_user != owner:
                hint = f" {TAINTED_HINT}" if access is not None and access.visibility == "private" else ""
                raise Refused(
                    "wiki edits are made as the conversation's owner, so they work only in the owner's "
                    f"private conversation that nobody else has written in.{hint}"
                )
            if person is None:
                raise Refused(
                    "the owner has no commit identity, which wiki edits are authored as; "
                    "call commit_identity_get to see or propose one"
                )
        headers = {
            self.user_header: owner,
            self.email_header: person.email if person else NO_EMAIL.format(user=owner),
        }
        if write:
            headers[API_HEADER] = "1"
        return headers
