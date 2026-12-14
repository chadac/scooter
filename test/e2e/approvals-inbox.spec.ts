/**
 * E2E for the Approvals page: the header badge counts requests the user can answer, the
 * page groups them, and answering one removes it. The broker's lists are intercepted
 * because the fast stack has no broker; the agent-host half is covered by its contract tests.
 */

import { test, expect } from "./fixtures.js";

const HOUR = 3600_000;

function inbox(now: number) {
  return [
    {
      contrib: "permissions", requestId: "r-aws", message: "Read s3://billing-exports/* in prod-billing for 4h",
      owner: "priya", ownerName: "Priya Patel", createdAt: now - 12 * 60_000, expiresAt: now + 8 * 60_000,
      summary: "Investigating why EC2 spend in prod-billing rose ~30% in November.", mine: false, canDecide: true,
      options: [
        { optionId: "approve", name: "Allow for 4h", kind: "allow_always" },
        { optionId: "approve_once", name: "Allow once", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
      conversation: { id: "c-priya", title: "Q4 cost spike investigation", visibility: "private" },
    },
    {
      contrib: "k8s", requestId: "r-k8s", message: "rollout restart on prod/checkout",
      owner: "marcus", ownerName: "Marcus Lee", createdAt: now - 3 * 60_000, expiresAt: now + HOUR,
      summary: "Pods are stuck on the old ConfigMap after the TLS cert rotation.", mine: false, canDecide: true,
      conversation: { id: "c-marcus", title: "Checkout 502s after cert rotation", visibility: "shared" },
    },
    {
      contrib: "permissions", requestId: "r-mine", message: "Write to the nixpkgs-pin branch",
      owner: "me", createdAt: now - 2 * HOUR, expiresAt: now + 20 * HOUR,
      summary: "Bumping the nixpkgs pin and fixing what breaks.", mine: true, canDecide: false,
      conversation: { id: "c-me", title: "Bump nixpkgs pin", visibility: "private" },
    },
  ];
}

test("the Approvals page lists, groups and answers requests", async ({ chat, page }) => {
  const answered: Array<{ url: string; body: unknown }> = [];
  let rows = inbox(Date.now());
  await page.route("**/approval-inbox", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ requests: rows, unavailable: [] }) }),
  );
  await page.route("**/approval-inbox/*/*", async (route) => {
    answered.push({ url: route.request().url(), body: route.request().postDataJSON() });
    rows = rows.filter((r) => !route.request().url().endsWith(`/${r.requestId}`));
    await route.fulfill({ status: 200, contentType: "application/json", body: '{"answered":true}' });
  });

  await chat.open();
  // Two of the three are the user's to answer; their own waits on an approver.
  await expect(page.getByTestId("nav-approvals").getByTestId("nav-badge")).toHaveText("2");
  await page.getByTestId("nav-approvals").click();
  await expect(page).toHaveURL(/\/approvals$/);

  const needs = page.getByTestId("approvals-needs-you");
  await expect(needs.getByTestId("approval-row")).toHaveCount(2);
  await expect(page.getByTestId("approvals-yours").getByTestId("approval-row")).toHaveCount(1);
  await expect(page.getByTestId("approvals-yours")).toContainText("Waiting on an approver");

  const aws = needs.locator('[data-request-id="r-aws"]');
  await expect(aws).toContainText("Priya Patel");
  await expect(aws).toContainText("Private");
  await aws.getByRole("button", { name: "Details" }).click();
  await expect(aws).toContainText("Investigating why EC2 spend");
  await expect(aws).toContainText("only Priya Patel can open this conversation");

  await aws.getByRole("button", { name: "Deny" }).click();
  await expect(needs.getByTestId("approval-row")).toHaveCount(1);
  expect(answered).toEqual([{ url: expect.stringMatching(/\/approval-inbox\/permissions\/r-aws$/), body: { optionId: "deny" } }]);
  await expect(page.getByTestId("nav-approvals").getByTestId("nav-badge")).toHaveText("1");
});

test("the Approvals page says when nothing is waiting", async ({ chat, page }) => {
  await page.route("**/approval-inbox", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: '{"requests":[],"unavailable":[]}' }),
  );
  await chat.open();
  await expect(page.getByTestId("nav-approvals").getByTestId("nav-badge")).toHaveCount(0);
  await page.getByTestId("nav-approvals").click();
  await expect(page.getByTestId("approvals-page")).toContainText("Nothing waiting on you");
});
