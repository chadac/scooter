/**
 * E2E for the Needs attention page: a conversation whose agent asked a question is counted on
 * the nav link and listed on the page, and its row opens the conversation.
 */

import { test, expect, PHONE, assertNoHorizontalScroll, phoneTab } from "./fixtures.js";
import { fastOnly } from "./target.js";

test.beforeEach(() => test.setTimeout(180_000));

test("Needs attention lists a conversation waiting on the user", async ({ chat, page }) => {
  await chat.open();
  await expect(page.getByTestId("nav-attention").getByTestId("nav-badge")).toHaveCount(0);
  await page.getByTestId("nav-attention").click();
  await expect(page).toHaveURL(/\/attention$/);
  await expect(page.getByTestId("attention-page")).toContainText("Nothing waiting on you");

  await page.goto("/");
  await chat.send("??Which database should we use?");
  await expect(page.getByTestId("nav-attention").getByTestId("nav-badge")).toHaveText("1", { timeout: 30_000 });

  await page.getByTestId("nav-attention").click();
  const row = page.getByTestId("attention-row");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Waiting");
  if (process.env.ATTENTION_SHOTS) await page.screenshot({ path: `${process.env.ATTENTION_SHOTS}/attention.png` });

  await row.click();
  await expect(page).not.toHaveURL(/\/attention/);
  await expect(page.locator('[data-testid="interrupt-request"], [data-testid="question-request"]')).toBeVisible();
});

test("Needs attention shows approvals inline and answers them", async ({ chat, page }) => {
  const now = Date.now();
  let rows: Array<Record<string, unknown>> = [
    {
      contrib: "k8s", requestId: "r-k8s", message: "rollout restart on prod/checkout",
      owner: "marcus", ownerName: "Marcus Lee", createdAt: now - 3 * 60_000, expiresAt: now + 3600_000,
      summary: "Pods are stuck on the old ConfigMap.", mine: false, canDecide: true,
      conversation: { id: "c-marcus", title: "Checkout 502s after cert rotation", visibility: "shared" },
    },
  ];
  await page.route("**/approval-inbox", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ requests: rows, unavailable: [] }) }),
  );
  await page.route("**/approval-inbox/*/*", async (route) => {
    rows = rows.filter((r) => !route.request().url().endsWith(`/${String(r.requestId)}`));
    await route.fulfill({ status: 200, contentType: "application/json", body: '{"answered":true}' });
  });

  await chat.open();
  await chat.send("??Which database should we use?");
  await expect(page.getByTestId("nav-attention").getByTestId("nav-badge")).toHaveText("2", { timeout: 30_000 });
  await page.getByTestId("nav-attention").click();
  const convId = await page.getByTestId("attention-row").getAttribute("data-conversation-id");
  rows.push({
    contrib: "permissions", requestId: "r-mine", message: "Write to the nixpkgs-pin branch",
    owner: "me", createdAt: now - 60_000, expiresAt: null, summary: "Bumping the nixpkgs pin.", mine: true, canDecide: true,
    conversation: { id: convId, title: "mine", visibility: "shared" },
  });
  await page.reload();

  const needs = page.getByTestId("attention-needs-you");
  await expect(needs.getByTestId("approval-row")).toContainText("Marcus Lee");
  const row = page.getByTestId("attention-yours").getByTestId("attention-row");
  await expect(row).toHaveCount(1);
  const inline = row.getByTestId("approval-row");
  await expect(inline).toContainText("Write to the nixpkgs-pin branch");
  await inline.getByRole("button", { name: "Details" }).click();
  await expect(inline).toContainText("Bumping the nixpkgs pin.");
  const shots = process.env.ATTENTION_SHOTS;
  if (shots) {
    await page.screenshot({ path: `${shots}/attention-approvals.png` });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.screenshot({ path: `${shots}/attention-approvals-dark.png` });
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize(PHONE);
    await page.reload();
    await expect(needs.getByTestId("approval-row")).toBeInViewport();
    await page.screenshot({ path: `${shots}/attention-approvals-phone.png`, fullPage: true });
    await page.setViewportSize({ width: 1280, height: 720 });
  }

  await needs.getByRole("button", { name: "Approve" }).click();
  await expect(needs).toHaveCount(0);
  await expect(row.getByTestId("approval-row")).toHaveCount(1);
});

test("Needs attention answers others' requests and keeps private ones closed", async ({ chat, page }) => {
  const now = Date.now();
  const answered: Array<{ url: string; body: unknown }> = [];
  let rows: Array<Record<string, unknown>> = [
    {
      contrib: "permissions", requestId: "r-aws", message: "Read s3://billing-exports/* in prod-billing for 4h",
      owner: "priya", ownerName: "Priya Patel", createdAt: now - 12 * 60_000, expiresAt: now + 8 * 60_000,
      summary: "Investigating why EC2 spend in prod-billing rose ~30% in November.", mine: false, canDecide: true,
      options: [
        { optionId: "approve", name: "Allow for 4h", kind: "allow_always" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
      conversation: { id: "c-priya", title: "Q4 cost spike investigation", visibility: "private" },
    },
    {
      contrib: "k8s", requestId: "r-k8s", message: "rollout restart on prod/checkout",
      owner: "marcus", ownerName: "Marcus Lee", createdAt: now - 3 * 60_000, expiresAt: now + 3600_000,
      summary: "Pods are stuck on the old ConfigMap.", mine: false, canDecide: true,
      conversation: { id: "c-marcus", title: "Checkout 502s after cert rotation", visibility: "shared" },
    },
  ];
  await page.route("**/approval-inbox", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ requests: rows, unavailable: ["databricks"] }) }),
  );
  await page.route("**/approval-inbox/*/*", async (route) => {
    answered.push({ url: route.request().url(), body: route.request().postDataJSON() });
    rows = rows.filter((r) => !route.request().url().endsWith(`/${String(r.requestId)}`));
    await route.fulfill({ status: 200, contentType: "application/json", body: '{"answered":true}' });
  });

  await chat.open();
  await expect(page.getByTestId("nav-approvals")).toHaveCount(0);
  await expect(page.getByTestId("nav-attention").getByTestId("nav-badge")).toHaveText("2");
  // Old /approvals links still land here.
  await page.goto("/approvals");
  await expect(page.getByTestId("attention-page")).toBeVisible();
  await expect(page.getByTestId("attention-unavailable")).toContainText("databricks");

  const needs = page.getByTestId("attention-needs-you");
  await expect(needs.getByTestId("approval-row")).toHaveCount(2);
  const aws = needs.locator('[data-request-id="r-aws"]');
  await expect(aws).toContainText("Priya Patel");
  await expect(aws).toContainText("Private");
  await aws.getByRole("button", { name: "Details" }).click();
  await expect(aws).toContainText("Investigating why EC2 spend");
  await expect(aws).toContainText("only Priya Patel can open this conversation");

  await aws.getByRole("button", { name: "Deny" }).click();
  await expect(needs.getByTestId("approval-row")).toHaveCount(1);
  expect(answered).toEqual([{ url: expect.stringMatching(/\/approval-inbox\/permissions\/r-aws$/), body: { optionId: "deny" } }]);
  await expect(page.getByTestId("nav-attention").getByTestId("nav-badge")).toHaveText("1");
});

test("Needs attention on a phone: the tab's badge, thumb-sized answers, and nothing scrolls sideways", async ({ page }) => {
  const now = Date.now();
  let rows: Array<Record<string, unknown>> = [
    {
      contrib: "k8s", requestId: "r-phone", message: "rollout restart on prod/checkout-service-with-a-long-name",
      owner: "marcus", ownerName: "Marcus Lee", createdAt: now - 3 * 60_000, expiresAt: now + 3600_000,
      summary: "Pods are stuck on the old ConfigMap.", mine: false, canDecide: true,
      conversation: { id: "c-marcus", title: "Checkout 502s after cert rotation", visibility: "shared" },
    },
  ];
  const answered: string[] = [];
  await page.route("**/approval-inbox", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ requests: rows, unavailable: [] }) }),
  );
  await page.route("**/approval-inbox/*/*", async (route) => {
    answered.push(route.request().url());
    rows = rows.filter((r) => !route.request().url().endsWith(`/${String(r.requestId)}`));
    await route.fulfill({ status: 200, contentType: "application/json", body: '{"answered":true}' });
  });

  await page.setViewportSize(PHONE);
  await page.goto("/");
  await expect(page).toHaveURL(/\/home$/);
  // The header bell gives way to the tab bar on a phone.
  await expect(page.getByTestId("header-attention")).toHaveCount(0);
  // Earlier tests leave their own conversations waiting on the shared server, so only its presence is certain.
  await expect(page.getByTestId("tab-attention-count")).toBeVisible({ timeout: 30_000 });
  const before = Number(await page.getByTestId("tab-attention-count").textContent());
  await phoneTab(page, "attention");

  const row = page.getByTestId("attention-needs-you").getByTestId("approval-row");
  await expect(row).toContainText("Marcus Lee");
  await assertNoHorizontalScroll(page, "needs attention");
  for (const name of ["Approve", "Deny"]) {
    const box = await row.getByRole("button", { name }).boundingBox();
    expect(box!.height, `${name} height`).toBeGreaterThanOrEqual(44);
    expect(box!.width, `${name} width`).toBeGreaterThanOrEqual(44);
  }
  await row.getByRole("button", { name: "Details" }).click();
  await expect(row).toContainText("Pods are stuck on the old ConfigMap.");
  await assertNoHorizontalScroll(page, "needs attention, details open");
  if (process.env.ATTENTION_SHOTS) await page.screenshot({ path: `${process.env.ATTENTION_SHOTS}/attention-phone-tabbar.png`, fullPage: true });

  await row.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByTestId("attention-needs-you")).toHaveCount(0);
  await expect
    .poll(async () => Number((await page.getByTestId("tab-attention-count").textContent({ timeout: 1_000 }).catch(() => "0")) ?? 0))
    .toBe(before - 1);
  expect(answered).toEqual([expect.stringMatching(/\/approval-inbox\/k8s\/r-phone$/)]);
});

fastOnly("the fake stack signs in with identity headers")("the approval inbox", () => {
  test("is served by the conversation-controller through the router", async ({ request, baseURL }) => {
    const res = await request.get(`${baseURL!.replace(/\/$/, "")}/approval-inbox`, { headers: { "x-auth-user": "e2e-inbox" } });
    expect(res.status()).toBe(200);
    // No broker in the fake stack, so nothing is pending.
    expect(await res.json()).toEqual({ requests: [], unavailable: [] });
  });
});
