"""AWS's shipped permission profiles against sample grant parts, as Nix renders them."""

from __future__ import annotations

import pytest

from perms import shipped
from scooter_contrib_aws.permissions import AccountPermissions, Part

G, S, RO = "guarded", "standard", "standard+read-only"

# (what, action, resource, {stack: (effect, ttl)}).
TABLE = [
    ("describe instances", "ec2:DescribeInstances", "*", {G: ("ask", 3600), S: ("allow", 28800), RO: ("allow", 28800)}),
    ("read an object", "s3:GetObject", "arn:aws:s3:::b/*", {G: ("ask", 3600), S: ("allow", 28800), RO: ("allow", 28800)}),
    ("read a secret", "secretsmanager:GetSecretValue", "*", {G: ("ask", 900), S: ("ask", 900), RO: ("deny", None)}),
    ("read a parameter", "ssm:GetParametersByPath", "*", {G: ("ask", 900), S: ("ask", 900), RO: ("deny", None)}),
    ("decrypt", "kms:Decrypt", "*", {G: ("ask", 900), S: ("ask", 900), RO: ("deny", None)}),
    ("put an object", "s3:PutObject", "*", {G: ("ask", 3600), S: ("ask", 3600), RO: ("deny", None)}),
    ("run instances", "ec2:RunInstances", "*", {G: ("ask", 3600), S: ("ask", 3600), RO: ("deny", None)}),
    ("every s3 action", "s3:*", "*", {G: ("ask", 3600), S: ("ask", 3600), RO: ("deny", None)}),
    ("assume a role", "sts:AssumeRole", "*", {G: ("ask", 3600), S: ("ask", 3600), RO: ("deny", None)}),
    ("pass a role", "iam:PassRole", "*", {G: ("deny", None), S: ("deny", None), RO: ("deny", None)}),
    ("stop logging", "cloudtrail:StopLogging", "*", {G: ("deny", None), S: ("deny", None), RO: ("deny", None)}),
    ("every kms action", "kms:*", "*", {G: ("deny", None), S: ("deny", None), RO: ("deny", None)}),
    ("close the account", "account:CloseAccount", "*", {G: ("deny", None), S: ("deny", None), RO: ("deny", None)}),
]


@pytest.mark.parametrize("what,action,resource,want", TABLE, ids=[t[0] for t in TABLE])
@pytest.mark.parametrize("stack", [G, S, RO])
def test_shipped_profiles(stack, what, action, resource, want):
    v = AccountPermissions.from_json("dev", shipped(stack)).decide(Part(action=action, resource=resource))
    effect, ttl = want[stack]
    assert v.effect == effect, f"{what} under {stack}: {v}"
    if ttl is not None:
        assert v.ttl == ttl, f"{what} under {stack}: {v}"

