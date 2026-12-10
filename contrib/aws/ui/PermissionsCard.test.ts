/**
 * The aws.permissions card's data handling: the shape check that sends anything else
 * to the plain card, and IAM's string-or-list statement fields.
 */

import { describe, expect, it } from "vitest";

import { allowedActionCount, durationOf, grantOf, grantedOf, obligationsOf, statementsOf } from "./PermissionsCard.js";

const DATA = {
  account: "dev",
  risk: "medium",
  justification: "rotate the key",
  summary: "kms on one key",
  policy_document: {
    Version: "2012-10-17",
    Statement: [
      { Effect: "Allow", Action: ["kms:Describe*", "kms:ScheduleKeyDeletion"], Resource: "arn:aws:kms:k" },
      { Effect: "Deny", Action: "kms:Decrypt", Resource: ["*"] },
    ],
  },
  managed_policy_arns: ["arn:aws:iam::aws:policy/ReadOnlyAccess"],
  write_actions: ["kms:ScheduleKeyDeletion"],
  parent_request_id: null,
  obligations: [
    {
      id: "dev.secrets.read",
      rules: ["dev.secrets.read"],
      parts: ["secretsmanager:GetSecretValue on *"],
      approved_by: "sec@x",
      description: "Read secret values and parameters in dev.",
      ttl: 900,
      denied: false,
    },
    { id: "dev.write", rules: ["dev.write"], parts: [], approved_by: null, ttl: 3600, denied: true },
  ],
  granted: [{ part: "kms:Describe* on arn:aws:kms:k", capabilities: ["dev.read"], expires_at: "2026-12-10T20:00:00+00:00" }],
};

describe("grantOf", () => {
  it("reads the broker's approval_data", () => {
    expect(grantOf(DATA)).toMatchObject({
      account: "dev",
      risk: "medium",
      managedPolicyArns: ["arn:aws:iam::aws:policy/ReadOnlyAccess"],
      writeActions: ["kms:ScheduleKeyDeletion"],
      parentRequestId: null,
    });
  });

  it("rejects data without an account or risk", () => {
    expect(grantOf(null)).toBeNull();
    expect(grantOf({ questions: [] })).toBeNull();
    expect(grantOf({ account: "dev" })).toBeNull();
  });

  it("treats a missing policy as none", () => {
    expect(grantOf({ account: "dev", risk: "low" })?.policyDocument).toBeNull();
  });
});

describe("statementsOf", () => {
  it("lists string-or-list fields", () => {
    const s = statementsOf(DATA.policy_document);
    expect(s).toEqual([
      {
        effect: "Allow",
        actions: ["kms:Describe*", "kms:ScheduleKeyDeletion"],
        resources: ["arn:aws:kms:k"],
        condition: undefined,
      },
      { effect: "Deny", actions: ["kms:Decrypt"], resources: ["*"], condition: undefined },
    ]);
    expect(allowedActionCount(s)).toBe(2);
  });

  it("accepts a lone statement object", () => {
    expect(statementsOf({ Statement: { Action: "s3:GetObject", Resource: "*" } })).toHaveLength(1);
  });

  it("returns none for no policy", () => {
    expect(statementsOf(null)).toEqual([]);
  });
});

describe("grantedOf", () => {
  it("reads the live parts and when each ends", () => {
    expect(grantOf(DATA)?.granted).toEqual([
      { part: "kms:Describe* on arn:aws:kms:k", expiresAt: "2026-12-10T20:00:00+00:00" },
    ]);
    expect(grantedOf([{ part: "a", expires_at: null }, { nope: 1 }])).toEqual([{ part: "a", expiresAt: null }]);
    expect(grantedOf(undefined)).toEqual([]);
  });
});

describe("durationOf", () => {
  it("uses the largest whole unit", () => {
    expect(durationOf(900)).toBe("15m");
    expect(durationOf(28800)).toBe("8h");
    expect(durationOf(86400)).toBe("1d");
    expect(durationOf(90)).toBe("90s");
    expect(durationOf(null)).toBe("");
  });
});

describe("obligationsOf", () => {
  it("reads each approval and who gave it", () => {
    expect(grantOf(DATA)?.obligations).toEqual([
      {
        rules: ["dev.secrets.read"],
        parts: ["secretsmanager:GetSecretValue on *"],
        approvedBy: "sec@x",
        description: "Read secret values and parameters in dev.",
        ttl: 900,
        denied: false,
      },
      { rules: ["dev.write"], parts: [], approvedBy: null, description: "", ttl: 3600, denied: true },
    ]);
  });

  it("reads an older request's obligations, which have no ttl", () => {
    expect(obligationsOf([{ rules: ["account default"], parts: [], approved_by: null }])).toEqual([
      { rules: ["account default"], parts: [], approvedBy: null, description: "", ttl: null, denied: false },
    ]);
  });

  it("returns none for a missing or malformed list", () => {
    expect(obligationsOf(undefined)).toEqual([]);
    expect(obligationsOf([null, 3])).toEqual([]);
  });
});
