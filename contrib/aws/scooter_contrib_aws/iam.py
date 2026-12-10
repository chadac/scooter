"""IAM provisioning: cross-account dynamic roles and chained STS credentials.

The broker IRSA assumes each account's `agent-token-broker-base` role (ExternalId),
creates the dynamic policy and role (trusting the broker IRSA, with the permission
boundary that is the AWS-enforced ceiling), and assumes the dynamic role from those
credentials for ephemeral STS creds. A class so the boto3 clients inject cleanly
and a fake can be substituted in tests.
"""

from __future__ import annotations

import json
import logging
import time

from .models import StsCredentials
from scooter_lib.logging_config import format_error

logger = logging.getLogger(__name__)

_CHAINED_MAX = 3600  # role chaining caps the session at 1h


class IamProvisioner:
    def __init__(
        self,
        *,
        region: str,
        external_id: str,
        account_registry: dict[str, dict],
        sts_client_factory=None,   # () -> boto3 sts client
        iam_client_factory=None,   # (creds) -> boto3 iam client
        propagation_delay: float = 10.0,  # 0 in tests
    ) -> None:
        self._region = region
        self._external_id = external_id
        self._registry = account_registry
        self._propagation_delay = propagation_delay
        if sts_client_factory is None:
            import boto3

            sts_client_factory = lambda: boto3.client("sts", region_name=region)  # noqa: E731
        self._sts_factory = sts_client_factory
        self._iam_factory = iam_client_factory

    # --- internal: cross-account clients -----------------------------------
    def _account(self, alias: str) -> dict:
        acct = self._registry.get(alias)
        if not acct:
            raise ValueError(f"Account '{alias}' not found in registry")
        return acct

    def _assume_base(self, alias: str, *, session: str, duration: int = 900):
        """Assume the account's base role and return its STS credentials dict."""
        acct = self._account(alias)
        sts = self._sts_factory()
        assumed = sts.assume_role(
            RoleArn=acct["broker_role_arn"],
            RoleSessionName=session,
            ExternalId=self._external_id,
            DurationSeconds=duration,
        )
        return assumed["Credentials"]

    def _iam_for(self, alias: str):
        """An IAM client scoped to the target account via the base role."""
        creds = self._assume_base(alias, session="agent-broker-mgmt")
        if self._iam_factory is not None:
            return self._iam_factory(creds)
        import boto3

        return boto3.client(
            "iam",
            aws_access_key_id=creds["AccessKeyId"],
            aws_secret_access_key=creds["SecretAccessKey"],
            aws_session_token=creds["SessionToken"],
            region_name=self._region,
        )

    @staticmethod
    def _safe_id(request_id: str) -> str:
        return request_id.replace("-", "")[:32]

    # --- create ------------------------------------------------------------
    def create_dynamic_policy(self, *, target_account: str, request_id: str, policy_document: dict) -> str:
        iam = self._iam_for(target_account)
        name = f"agent-broker-{self._safe_id(request_id)}"
        resp = iam.create_policy(
            PolicyName=name,
            PolicyDocument=json.dumps(policy_document),
            Description=f"agent permissions broker dynamic policy for request {request_id}",
            Tags=[
                {"Key": "agent-permissions-broker", "Value": "true"},
                {"Key": "request-id", "Value": request_id},
            ],
        )
        arn = resp["Policy"]["Arn"]
        logger.info(
            "created dynamic policy",
            extra={
                "request_id": request_id,
                "target_account": target_account,
                "policy_arn": arn,
            },
        )
        return arn

    def update_dynamic_policy(self, *, target_account: str, policy_arn: str, policy_document: dict) -> None:
        """Make `policy_document` the default version, pruning past IAM's five."""
        iam = self._iam_for(target_account)
        versions = iam.list_policy_versions(PolicyArn=policy_arn).get("Versions", [])
        old = sorted((v for v in versions if not v.get("IsDefaultVersion")), key=lambda v: v["CreateDate"])
        if len(versions) >= 5 and old:
            iam.delete_policy_version(PolicyArn=policy_arn, VersionId=old[0]["VersionId"])
        iam.create_policy_version(PolicyArn=policy_arn, PolicyDocument=json.dumps(policy_document), SetAsDefault=True)
        logger.info("updated dynamic policy", extra={"target_account": target_account, "policy_arn": policy_arn})

    def attach_managed_policy(self, *, target_account: str, role_arn: str, policy_arn: str) -> None:
        # Attaching one already attached is a no-op in IAM.
        self._iam_for(target_account).attach_role_policy(RoleName=role_arn.rsplit("/", 1)[-1], PolicyArn=policy_arn)

    def detach_managed_policy(self, *, target_account: str, role_arn: str, policy_arn: str) -> None:
        from botocore.exceptions import ClientError

        try:
            self._iam_for(target_account).detach_role_policy(RoleName=role_arn.rsplit("/", 1)[-1], PolicyArn=policy_arn)
        except ClientError as e:
            if e.response["Error"]["Code"] != "NoSuchEntity":
                raise

    def create_dynamic_role(
        self, *, target_account, request_id, policy_arn, managed_policy_arns, duration_seconds,
    ) -> tuple[str, StsCredentials]:
        from botocore.exceptions import ClientError

        acct = self._account(target_account)
        account_id = acct["account_id"]
        safe = self._safe_id(request_id)
        role_name = f"agent-broker-{safe}"
        iam = self._iam_for(target_account)

        trust = trust_policy_for(acct["broker_role_arn"])
        boundary_arn = f"arn:aws:iam::{account_id}:policy/agent-broker-permission-boundary"
        iam.create_role(
            RoleName=role_name,
            AssumeRolePolicyDocument=json.dumps(trust),
            Description=f"agent permissions broker dynamic role for request {request_id}",
            MaxSessionDuration=43200,
            PermissionsBoundary=boundary_arn,
        )
        # Tagged separately because iam:TagRole does not support the boundary condition key.
        try:
            iam.tag_role(
                RoleName=role_name,
                Tags=[{"Key": "agent-permissions-broker", "Value": "true"}, {"Key": "request-id", "Value": request_id}],
            )
        except ClientError:
            logger.warning(
                "could not tag role (non-fatal)",
                extra={
                    "request_id": request_id,
                    "target_account": target_account,
                    "role_name": role_name,
                },
            )

        role_arn = f"arn:aws:iam::{account_id}:role/{role_name}"
        if policy_arn:
            iam.attach_role_policy(RoleName=role_name, PolicyArn=policy_arn)
        for arn in managed_policy_arns or []:
            iam.attach_role_policy(RoleName=role_name, PolicyArn=arn)

        # IAM is eventually consistent.
        if self._propagation_delay:
            time.sleep(self._propagation_delay)
        creds = self._chained_assume(
            target_account, role_arn, session=f"agent-{safe}", duration=duration_seconds, retry=True,
        )
        return role_arn, creds

    # --- assume / refresh --------------------------------------------------
    def assume_dynamic_role(self, *, target_account, role_arn, request_id, duration_seconds) -> StsCredentials:
        safe = self._safe_id(role_arn.rsplit("/", 1)[-1])
        return self._chained_assume(
            target_account, role_arn, session=f"refresh-{safe}", duration=duration_seconds, retry=False,
        )

    def _chained_assume(self, alias: str, role_arn: str, *, session: str, duration: int, retry: bool) -> StsCredentials:
        """Assume the base role, then the dynamic role from those creds (chained, so capped at 1h), retrying AccessDenied for trust propagation."""
        import boto3
        from botocore.exceptions import ClientError

        capped = min(duration, _CHAINED_MAX)
        base = self._assume_base(alias, session="agent-broker-assume", duration=capped)
        sts = boto3.client(
            "sts",
            aws_access_key_id=base["AccessKeyId"],
            aws_secret_access_key=base["SecretAccessKey"],
            aws_session_token=base["SessionToken"],
            region_name=self._region,
        )
        assumed = None
        attempts = 6 if retry else 1
        for i in range(attempts):
            try:
                assumed = sts.assume_role(RoleArn=role_arn, RoleSessionName=session, DurationSeconds=capped)
                break
            except ClientError as e:
                if retry and "AccessDenied" in str(e) and i < attempts - 1:
                    logger.info(
                        "assume_role failed on propagation; retrying",
                        extra={
                            "role_arn": role_arn,
                            "attempt": i + 1,
                            "attempts": attempts,
                            "retry_in_ms": 5000,
                            "error": format_error(e),
                        },
                    )
                    time.sleep(5)
                else:
                    raise
        assert assumed is not None
        c = assumed["Credentials"]
        return StsCredentials(
            access_key_id=c["AccessKeyId"],
            secret_access_key=c["SecretAccessKey"],
            session_token=c["SessionToken"],
            region=self._region,
            expires_at=c["Expiration"].isoformat(),
        )

    # --- teardown ----------------------------------------------------------
    def delete_dynamic_policy(self, *, target_account: str, policy_arn: str) -> bool:
        from botocore.exceptions import ClientError

        try:
            self._iam_for(target_account).delete_policy(PolicyArn=policy_arn)
            return True
        except ClientError as e:
            if e.response["Error"]["Code"] == "NoSuchEntity":
                return True
            logger.exception(
                "failed to delete policy",
                extra={"target_account": target_account, "policy_arn": policy_arn},
            )
            return False

    def delete_dynamic_role(self, *, target_account: str, role_arn: str, policy_arn: str | None) -> bool:
        from botocore.exceptions import ClientError

        role_name = role_arn.rsplit("/", 1)[-1]

        def _ignore_missing(fn):
            try:
                fn()
            except ClientError as e:
                if e.response["Error"]["Code"] != "NoSuchEntity":
                    raise

        try:
            iam = self._iam_for(target_account)
            try:
                attached = iam.list_attached_role_policies(RoleName=role_name).get("AttachedPolicies", [])
            except ClientError as e:
                if e.response["Error"]["Code"] == "NoSuchEntity":
                    attached = []
                else:
                    raise
            for ap in attached:
                _ignore_missing(lambda arn=ap["PolicyArn"]: iam.detach_role_policy(RoleName=role_name, PolicyArn=arn))
            _ignore_missing(lambda: iam.delete_role(RoleName=role_name))
            if policy_arn:
                _ignore_missing(lambda: iam.delete_policy(PolicyArn=policy_arn))
            return True
        except Exception:
            logger.exception(
                "failed to delete role",
                extra={
                    "target_account": target_account,
                    "role_arn": role_arn,
                    "role_name": role_name,
                    "policy_arn": policy_arn,
                },
            )
            return False


def trust_policy_for(broker_principal_arn: str) -> dict:
    """The dynamic role's trust policy, which only the broker IRSA principal may assume."""
    return {
        "Version": "2012-10-17",
        "Statement": [
            {"Effect": "Allow", "Principal": {"AWS": broker_principal_arn}, "Action": "sts:AssumeRole"}
        ],
    }


def safe_id(request_id: str) -> str:
    return request_id.replace("-", "")[:32]
