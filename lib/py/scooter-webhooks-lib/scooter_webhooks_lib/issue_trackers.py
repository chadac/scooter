"""Issue-tracker keys in free text, from whichever trackers are installed.

A tracker contrib registers its key grammar here, so a forge can find the tickets
an MR or issue names without importing the tracker. With no tracker registered,
`issue_refs` finds nothing.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

# (*texts) -> every key mentioned, first mention first, de-duplicated.
KeyExtractor = Callable[..., list[str]]


@dataclass(frozen=True)
class IssueRef:
    """One ticket a text names, as the (source, resource_type, resource_id) its links use."""

    source: str
    resource_type: str
    key: str


_trackers: dict[str, tuple[str, KeyExtractor]] = {}


def register_issue_tracker(source: str, resource_type: str, extract: KeyExtractor) -> None:
    """Make `source`'s key grammar visible to every forge; registering again replaces it."""
    _trackers[source] = (resource_type, extract)


def issue_refs(*texts: str | None) -> list[IssueRef]:
    """Every ticket any registered tracker finds in `texts`, tracker by tracker."""
    clean = [t or "" for t in texts]
    refs: list[IssueRef] = []
    for source, (resource_type, extract) in _trackers.items():
        refs.extend(IssueRef(source, resource_type, key) for key in extract(*clean))
    return refs
