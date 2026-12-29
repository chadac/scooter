from __future__ import annotations

import re

import pytest

from scooter_webhooks_lib import issue_trackers
from scooter_webhooks_lib.issue_trackers import IssueRef, issue_refs, register_issue_tracker


@pytest.fixture(autouse=True)
def _empty_registry(monkeypatch):
    monkeypatch.setattr(issue_trackers, "_trackers", {})


def _grammar(pattern: str):
    return lambda *texts: [m for t in texts for m in re.findall(pattern, t)]


def test_no_tracker_finds_nothing():
    assert issue_refs("ENG-42: fix it") == []


def test_each_tracker_names_its_own_source_and_type():
    register_issue_tracker("jira", "issue", _grammar(r"\b[A-Z]+-\d+\b"))
    register_issue_tracker("linear", "ticket", _grammar(r"\blin_\d+\b"))

    assert issue_refs("ENG-42 and lin_7", None) == [
        IssueRef("jira", "issue", "ENG-42"),
        IssueRef("linear", "ticket", "lin_7"),
    ]


def test_registering_again_replaces_the_grammar():
    register_issue_tracker("jira", "issue", _grammar(r"\bA-\d+\b"))
    register_issue_tracker("jira", "issue", _grammar(r"\bB-\d+\b"))

    assert issue_refs("A-1 B-2") == [IssueRef("jira", "issue", "B-2")]
