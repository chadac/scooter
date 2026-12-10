"""contribs.aws.permissions in Python: globs, verdicts per part, obligations and the expiring policy."""

from __future__ import annotations

import random
from datetime import datetime, timedelta, timezone
from functools import lru_cache

import pytest

from perms import ask, capability, edit, shipped
from scooter_contrib_aws import permissions
from scooter_contrib_aws.permissions import AccountPermissions, GrantPart, Part, action_covers, action_overlaps, glob_covers, glob_overlaps


# --- glob algebra ----------------------------------------------------------
@pytest.mark.parametrize("p,q,want", [
    ("abc", "abc", True),
    ("a*", "*c", True),
    ("a*", "b*", False),
    ("a?c", "abc", True),
    ("a?c", "ac", False),
    ("*", "", True),
    ("get*", "*value", True),
    ("[ab]", "zzz", True),  # brackets fail closed
])
def test_glob_overlaps(p, q, want):
    assert glob_overlaps(p, q) is want


@pytest.mark.parametrize("rule_glob,req,want", [
    ("get*", "getobject", True),
    ("get*", "get*", True),
    ("get*", "g*", False),
    ("*", "*", True),
    ("?", "*", False),  # a rule `?` doesn't cover a request `*`
    ("?", "a", True),
    ("a*b", "a*b", True),
    ("[ab]", "a", False),  # brackets fail closed
])
def test_glob_covers(rule_glob, req, want):
    assert glob_covers(rule_glob, req) is want


# S3 keys reach 1024 bytes; these ARNs go well past that.
_LONG_KEY = "arn:aws:s3:::bucket/" + "k" * 2500


@pytest.mark.parametrize("rule_glob,req,want", [
    ("arn:aws:s3:::*", _LONG_KEY, True),
    ("arn:aws:s3:::bucket/*", _LONG_KEY, True),
    ("arn:aws:s3:::bucket/*k", _LONG_KEY, True),
    ("arn:aws:s3:::bucket/*x", _LONG_KEY, False),
    ("arn:aws:s3:::other/*", _LONG_KEY, False),
    ("arn:aws:s3:::*", _LONG_KEY + "*", True),
    (_LONG_KEY, _LONG_KEY, True),
    ("arn:aws:s3:::bucket/" + "?" * 2500, _LONG_KEY, True),
    ("arn:aws:s3:::bucket/" + "?" * 2500, _LONG_KEY[:-1] + "*", False),
])
def test_glob_covers_long_arns(rule_glob, req, want):
    assert glob_covers(rule_glob, req) is want


@pytest.mark.parametrize("p,q,want", [
    ("arn:aws:s3:::bucket/*", _LONG_KEY, True),
    (_LONG_KEY, "arn:aws:s3:::bucket/*", True),
    ("arn:aws:s3:::bucket/*x", _LONG_KEY, False),
    ("arn:aws:s3:::bucket/k*", "*" + "k" * 2500, True),
    (_LONG_KEY + "*", _LONG_KEY + "x", True),
    (_LONG_KEY + "x", _LONG_KEY + "y", False),
    ("*k*k*k*", _LONG_KEY, True),
])
def test_glob_overlaps_long_arns(p, q, want):
    assert glob_overlaps(p, q) is want


def _overlaps_recursive(p: str, q: str) -> bool:
    """The recursive definition glob_overlaps must agree with."""
    if permissions._opaque(p) or permissions._opaque(q):
        return True

    @lru_cache(maxsize=None)
    def go(i: int, j: int) -> bool:
        if i == len(p):
            return all(c == "*" for c in q[j:])
        if j == len(q):
            return all(c == "*" for c in p[i:])
        if p[i] == "*":
            return go(i + 1, j) or go(i, j + 1)
        if q[j] == "*":
            return go(i, j + 1) or go(i + 1, j)
        return (p[i] == q[j] or "?" in (p[i], q[j])) and go(i + 1, j + 1)

    return go(0, 0)


def _covers_recursive(rule: str, req: str) -> bool:
    """The recursive definition glob_covers must agree with."""
    if permissions._opaque(rule) or permissions._opaque(req):
        return False

    @lru_cache(maxsize=None)
    def go(i: int, j: int) -> bool:
        if i == len(rule):
            return j == len(req)
        if rule[i] == "*":
            return go(i + 1, j) or (j < len(req) and go(i, j + 1))
        if j == len(req):
            return False
        if rule[i] == "?":
            return req[j] != "*" and go(i + 1, j + 1)
        return rule[i] == req[j] and go(i + 1, j + 1)

    return go(0, 0)


def _random_globs(seed: int, count: int) -> list[tuple[str, str]]:
    rng = random.Random(seed)
    alphabet = "ab*?"

    def glob() -> str:
        s = "".join(rng.choice(alphabet) for _ in range(rng.randint(0, 7)))
        return s + "[" if rng.random() < 0.03 else s

    return [(glob(), glob()) for _ in range(count)]


def test_glob_algebra_matches_recursive_definition():
    for p, q in _random_globs(seed=1530, count=20000):
        assert glob_overlaps(p, q) is _overlaps_recursive(p, q), (p, q)
        assert glob_covers(p, q) is _covers_recursive(p, q), (p, q)


def test_actions_match_service_and_verb_separately():
    assert not action_covers("s3:?", "s3:*")
    # `*` can't swallow the colon.
    assert not action_overlaps("kms:Delete*", "*:GetSecret*")
    assert action_overlaps("kms:Delete*", "kms:*")
    assert action_covers("*:Get*", "S3:GETOBJECT")  # case-insensitive




# --- verdicts --------------------------------------------------------------
def perms(stack="guarded", **kw) -> AccountPermissions:
    return AccountPermissions.from_json("dev", edit(shipped(stack), **kw))


def verdict(p: AccountPermissions, action: str, resource: str = "*"):
    return p.decide(Part(action=action, resource=resource))


@pytest.mark.parametrize("action", [
    "iam:CreateRole", "iam:PassRole", "guardduty:DeletePublishingDestination",
    "KMS:ScheduleKeyDeletion", "kms:*", "iam:*", "*:Delete*",
])
def test_anything_that_could_touch_a_guard_is_denied(action):
    v = verdict(perms("standard"), action)
    assert v.effect == "deny"
    assert all(c.startswith("dev.guard.") for c in v.capabilities)


def test_a_secret_read_asks_although_reads_are_allowed():
    v = verdict(perms("standard"), "secretsmanager:GetSecretValue")
    assert (v.effect, v.capabilities, v.ttl) == ("ask", ("dev.secrets.read",), 900)


def test_an_allowed_part_lasts_for_its_capabilitys_ttl():
    v = verdict(perms("standard"), "s3:GetObject", "arn:aws:s3:::b/*")
    assert (v.effect, v.capabilities, v.ttl) == ("allow", ("dev.read",), 28800)


def test_a_broad_action_takes_unclassified_as_well():
    # s3:* touches dev.read (allowed) but dev.read doesn't cover it.
    v = verdict(perms("standard"), "s3:*")
    assert v.effect == "ask" and "unclassified" in v.capabilities and "dev.write" in v.capabilities


def test_an_action_no_capability_names_is_unclassified():
    assert verdict(perms("standard"), "sts:AssumeRole").capabilities == ("unclassified",)
    assert verdict(perms("standard+read-only"), "sts:AssumeRole").effect == "deny"


def test_the_shortest_ttl_of_the_capabilities_touched_wins():
    p = perms("standard", rules={"dev.write": ask(ttl=600)})
    assert verdict(p, "s3:*").ttl == 600


def test_a_resource_scoped_capability_covers_only_its_resources():
    p = perms("guarded", capabilities={"deploy": capability(["sts:AssumeRole"], ["arn:aws:iam::1:role/deploy-*"])},
              rules={"deploy": {"effect": "allow", "ttl": 1800}})
    assert verdict(p, "sts:AssumeRole", "arn:aws:iam::1:role/deploy-api").effect == "allow"
    assert verdict(p, "sts:AssumeRole", "arn:aws:iam::1:role/admin").effect == "ask"
    # Overlapping without being covered asks as unclassified.
    assert verdict(p, "sts:AssumeRole", "*").capabilities == ("unclassified",)


def test_a_managed_policy_matches_by_arn_case_sensitively():
    p = perms("guarded", capabilities={"ro": capability(arns=["arn:aws:iam::aws:policy/ReadOnly*"])},
              rules={"ro": "allow"})
    assert p.decide(Part(arn="arn:aws:iam::aws:policy/ReadOnlyAccess")).effect == "allow"
    assert p.decide(Part(arn="arn:aws:iam::aws:policy/readonlyaccess")).capabilities == ("unclassified",)


def test_a_malformed_document_is_refused():
    with pytest.raises(ValueError, match="unknown capabilities"):
        AccountPermissions.from_json("dev", {"capabilities": {}, "rules": {"x": "allow"}})
    with pytest.raises(ValueError, match="iam.actions or iam.managedPolicyArns"):
        AccountPermissions.from_json("dev", {"capabilities": {"x": {"match": [{"path": "/x"}]}}})


def test_another_accounts_capabilities_never_decide():
    doc = edit(shipped("standard"), capabilities=shipped("standard", "prod")["capabilities"],
               rules={"prod.read": "deny"})
    p = AccountPermissions.from_json("dev", doc)
    assert not any(c.id.startswith("prod.") for c in p.capabilities) and "prod.read" not in p.rules
    assert verdict(p, "s3:GetObject").capabilities == ("dev.read",)


def test_a_matcher_account_glob_picks_its_accounts():
    caps = {"x": {"match": [{"iam": {"account": "prod-*", "actions": ["sts:AssumeRole"]}}]}}
    doc = edit(shipped("guarded"), capabilities=caps, rules={"x": "deny"})
    assert verdict(AccountPermissions.from_json("dev", doc), "sts:AssumeRole").effect == "ask"
    assert verdict(AccountPermissions.from_json("prod-api", doc), "sts:AssumeRole").effect == "deny"


# --- plans and obligations -------------------------------------------------
def test_each_asking_capability_is_one_obligation_over_its_parts():
    p = perms("standard", rules={"dev.secrets.read": ask(900, approvers=["role:security"], self_approve=False)})
    grant, needed, errors = permissions.plan(p, permissions.request_parts({"Statement": [
        {"Effect": "Allow", "Action": ["s3:GetObject", "s3:PutObject", "secretsmanager:GetSecretValue"], "Resource": "*"},
    ]}, []))
    assert errors == []
    assert [(g.action, g.obligations) for g in grant] == [
        ("s3:GetObject", []), ("s3:PutObject", ["dev.write"]), ("secretsmanager:GetSecretValue", ["dev.secrets.read"])]
    by = {o.id: o for o in needed}
    # No approvers anywhere: the owner approves.
    assert by["dev.write"].objects == [] and by["dev.write"].ttl == 3600
    assert by["dev.secrets.read"].objects == ["aws_account:dev/dev.secrets.read"]
    assert by["dev.secrets.read"].self_approve is False
    assert by["dev.secrets.read"].parts == ["secretsmanager:GetSecretValue on *"]


def test_a_denied_part_is_an_error_naming_its_capability():
    _, _, errors = permissions.plan(perms("standard"), [Part(action="iam:PassRole", resource="*")])
    assert errors == ["'iam:PassRole on *' is denied by dev.guard.iam-escalation (contribs.aws.permissions on dev)"]


def test_approver_tuples_cover_each_ask_with_approvers():
    p = perms("standard", rules={"dev.write": ask(approvers=["a@x", "role:ops"])}, unclassified=ask(approvers=["u@x"]))
    assert sorted(permissions.approver_tuples(p)) == [
        ("a@x", "aws_account:dev/dev.write"), ("role:ops", "aws_account:dev/dev.write"), ("u@x", "aws_account:dev/unclassified")]


# --- the policy IAM enforces -----------------------------------------------
NOW = datetime(2026, 12, 10, 12, 0, tzinfo=timezone.utc)


def part(action, resource="*", statement=0, ttl=3600, live=True, **kw):
    p = GrantPart(action=action, resource=resource, statement=statement, ttl=ttl, **kw)
    if live:
        p.start(NOW)
    return p


def test_each_expiry_is_its_own_statement_condition():
    doc = {"Statement": [{"Effect": "Allow", "Action": ["ec2:Describe*", "secretsmanager:GetSecretValue"],
                          "Resource": "*", "Sid": "x", "Condition": {"StringEquals": {"aws:RequestedRegion": "us-east-1"}}}]}
    out = permissions.live_policy(doc, [part("ec2:Describe*", ttl=86400), part("secretsmanager:GetSecretValue", ttl=900)], NOW)
    assert out == {"Version": "2012-10-17", "Statement": [
        {"Effect": "Allow", "Action": ["ec2:Describe*"], "Resource": ["*"], "Condition": {
            "StringEquals": {"aws:RequestedRegion": "us-east-1"}, "DateLessThan": {"aws:CurrentTime": "2026-12-11T12:00:00Z"}}},
        {"Effect": "Allow", "Action": ["secretsmanager:GetSecretValue"], "Resource": ["*"], "Condition": {
            "StringEquals": {"aws:RequestedRegion": "us-east-1"}, "DateLessThan": {"aws:CurrentTime": "2026-12-10T12:15:00Z"}}},
    ]}
    # The request's own statement is untouched.
    assert "DateLessThan" not in doc["Statement"][0]["Condition"]


def test_actions_sharing_resources_and_expiry_share_a_statement():
    doc = {"Statement": [{"Effect": "Allow", "Action": ["s3:GetObject", "s3:ListBucket"], "Resource": ["arn:a", "arn:b"]}]}
    parts = [part(a, r) for a in ("s3:GetObject", "s3:ListBucket") for r in ("arn:a", "arn:b")]
    out = permissions.live_policy(doc, parts, NOW)
    assert [(s["Action"], s["Resource"]) for s in out["Statement"]] == [(["s3:GetObject", "s3:ListBucket"], ["arn:a", "arn:b"])]


def test_waiting_denied_and_lapsed_parts_are_left_out():
    doc = {"Statement": [{"Effect": "Allow", "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"], "Resource": "*"}]}
    lapsed = part("s3:DeleteObject")
    lapsed.expires_at = (NOW - timedelta(seconds=1)).isoformat()
    out = permissions.live_policy(doc, [part("s3:GetObject"), part("s3:PutObject", live=False), lapsed], NOW)
    assert [s["Action"] for s in out["Statement"]] == [["s3:GetObject"]]
    assert permissions.live_policy(doc, [part("s3:PutObject", live=False)], NOW) is None


def test_a_pinned_part_has_no_expiry_condition():
    p = part("s3:GetObject")
    p.expires_at = None
    out = permissions.live_policy({"Statement": [{"Effect": "Allow", "Action": "s3:GetObject", "Resource": "*"}]}, [p], NOW)
    assert "Condition" not in out["Statement"][0]
    assert permissions.grant_expiry([p, part("s3:PutObject")], NOW) == (True, None)


def test_the_grant_lasts_as_long_as_its_longest_part():
    assert permissions.grant_expiry([part("a:b", ttl=900), part("c:d", ttl=7200)], NOW) == (True, (NOW + timedelta(hours=2)).isoformat())
    assert permissions.grant_expiry([part("a:b", live=False)], NOW) == (False, None)


# --- overlap and tags ------------------------------------------------------
def test_the_verdict_doesnt_depend_on_catalog_order():
    doc = shipped("standard")
    flipped = {**doc, "capabilities": dict(reversed(list(doc["capabilities"].items())))}
    fwd, rev = AccountPermissions.from_json("dev", doc), AccountPermissions.from_json("dev", flipped)
    for action in ("s3:GetObject", "secretsmanager:GetSecretValue", "s3:*", "kms:*", "ec2:Describe*", "sts:AssumeRole"):
        a, b = verdict(fwd, action), verdict(rev, action)
        assert (a.effect, sorted(a.capabilities), a.ttl) == (b.effect, sorted(b.capabilities), b.ttl), action


# --- priority --------------------------------------------------------------
REPORTS = {"uploads.reports": capability(["s3:PutObject"], ["arn:aws:s3:::acme-reports/*"])}


def carve_out(stack="standard", priority=10, **rule):
    return perms(stack, capabilities=REPORTS,
                 rules={"uploads.reports": {"effect": "allow", "ttl": 28800, "priority": priority, **rule}})


def test_a_covering_capability_outranks_the_broad_ones_it_touches():
    v = verdict(carve_out(), "s3:PutObject", "arn:aws:s3:::acme-reports/x")
    assert (v.effect, v.capabilities, v.ttl, v.outranked) == ("allow", ("uploads.reports",), 28800, ("dev.write",))


def test_a_capability_that_only_overlaps_outranks_nothing():
    # s3:Put* on the bucket also reaches PutBucketPolicy.
    v = verdict(carve_out(), "s3:Put*", "arn:aws:s3:::acme-reports/*")
    assert (v.effect, v.capabilities, v.outranked) == ("ask", ("dev.write",), ())


def test_a_carve_out_lifts_a_deny_below_it():
    p = perms("standard", capabilities=REPORTS, rules={"dev.write": "deny", "uploads.reports": {"effect": "allow", "priority": 10}})
    assert verdict(p, "s3:PutObject", "arn:aws:s3:::acme-reports/x").effect == "allow"
    assert verdict(p, "s3:PutObject", "arn:aws:s3:::other/x").effect == "deny"


def test_a_read_carve_out_leaves_secret_reads_asking():
    p = perms("guarded", rules={"dev.read": {"effect": "allow", "ttl": 28800, "priority": 10}})
    assert verdict(p, "s3:GetObject").effect == "allow"
    v = verdict(p, "secretsmanager:GetSecretValue")
    assert (v.effect, v.capabilities, v.outranked) == ("ask", ("dev.secrets.read",), ("dev.read",))


def test_read_only_denies_hold_unless_the_carve_out_outranks_them():
    assert verdict(carve_out("standard+read-only"), "s3:PutObject", "arn:aws:s3:::acme-reports/x").effect == "deny"
    assert verdict(carve_out("standard+read-only", 200), "s3:PutObject", "arn:aws:s3:::acme-reports/x").effect == "allow"


def test_a_guard_holds_against_a_carve_out_below_its_tier():
    p = perms("standard", capabilities={"pass": capability(["iam:PassRole"])}, rules={"pass": {"effect": "allow", "priority": 500}})
    v = verdict(p, "iam:PassRole")
    assert (v.effect, v.capabilities, v.outranked) == ("deny", ("dev.guard.iam-escalation",), ("pass",))


def test_a_demoted_capability_drops_out_under_any_cover():
    p = perms("standard", capabilities=REPORTS, rules={"dev.write": {"effect": "ask", "priority": -1}, "uploads.reports": "allow"})
    assert verdict(p, "s3:PutObject", "arn:aws:s3:::acme-reports/x").effect == "allow"
    # Nothing covers s3:*, so nothing drops out.
    assert verdict(p, "s3:*").effect == "ask"


def test_the_summary_shows_a_priority_only_where_set():
    out = carve_out().summary()
    assert out["uploads.reports"]["priority"] == 10 and "priority" not in out["dev.write"]
    assert out["dev.guard.organization"]["priority"] == 1000


def test_a_grant_part_records_what_was_outranked():
    grant, obligations, errors = permissions.plan(carve_out(), [Part(action="s3:PutObject", resource="arn:aws:s3:::acme-reports/x")])
    assert (grant[0].outranked, obligations, errors) == (["dev.write"], [], [])


def test_the_verdict_with_priorities_doesnt_depend_on_catalog_order():
    doc = edit(shipped("standard+read-only"), capabilities=REPORTS,
               rules={"uploads.reports": {"effect": "allow", "priority": 200}, "dev.read": {"effect": "allow", "priority": 5}})
    items = list(doc["capabilities"].items())
    want = None
    for seed in range(6):
        random.Random(seed).shuffle(items)
        p = AccountPermissions.from_json("dev", {**doc, "capabilities": dict(items)})
        got = [(v.effect, sorted(v.capabilities), v.ttl, sorted(v.outranked)) for v in (
            verdict(p, a, r) for a, r in (("s3:PutObject", "arn:aws:s3:::acme-reports/x"), ("s3:GetObject", "*"),
                                           ("s3:*", "*"), ("iam:PassRole", "*"), ("kms:Decrypt", "*")))]
        assert want is None or got == want
        want = got


@pytest.mark.parametrize("priority", ["10", True, 1.5])
def test_a_non_integer_priority_is_refused(priority):
    with pytest.raises(ValueError, match="priority must be an integer"):
        perms("standard", rules={"dev.write": {"effect": "ask", "priority": priority}})




def tagged(stmt_condition=None, action="ec2:TerminateInstances"):
    stmt = {"Effect": "Allow", "Action": action, "Resource": "*"}
    if stmt_condition:
        stmt["Condition"] = stmt_condition
    return permissions.request_parts({"Statement": [stmt]}, [])[0]


def payments(**kw):
    caps = {"payments.write": {"match": [{"iam": {"actions": ["*:Put*", "*:Delete*", "*:Terminate*"],
                                                  "resourceTags": {"Team": "payments"}}}]}}
    return perms("standard", capabilities=caps,
                 rules={"payments.write": ask(approvers=["role:payments"], self_approve=False),
                        "dev.write": {"effect": "allow", "ttl": 3600}}, **kw)


def test_a_statement_scoped_to_the_tag_touches_the_tagged_capability():
    v = payments().decide(tagged({"StringEquals": {"aws:ResourceTag/team": "payments"}}))
    assert (v.effect, v.capabilities) == ("ask", ("payments.write",))


def test_a_statement_not_scoped_to_the_tag_may_reach_tagged_resources():
    v = payments().decide(tagged())
    assert (v.effect, v.capabilities) == ("ask", ("payments.write",))


def test_a_statement_scoped_to_another_tag_value_is_clear_of_it():
    v = payments().decide(tagged({"StringEquals": {"aws:ResourceTag/team": "search"}}))
    assert (v.effect, v.capabilities) == ("allow", ("dev.write",))


def test_a_like_condition_must_stay_within_the_tag():
    assert payments().decide(tagged({"StringLike": {"aws:ResourceTag/team": "pay*"}})).effect == "ask"
    assert payments().decide(tagged({"StringLike": {"aws:ResourceTag/team": "search-*"}})).effect == "allow"


def test_tag_scope_is_part_of_what_an_approval_carries_to():
    a = permissions.plan(payments(), [tagged({"StringEquals": {"aws:ResourceTag/team": "payments"}})])[0][0]
    b = permissions.plan(payments(), [tagged({"StringEquals": {"aws:ResourceTag/team": "search"}})])[0][0]
    assert a.key() != b.key()
