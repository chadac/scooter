/**
 * Tier 3 E2E for user roles against the real role and identity stores. The fake stack's
 * SCOOTER_ROLES makes admin@e2e.test an admin and lists role:admin in slack-admins; callers
 * sign in with the ingress identity headers. An admin sees the Users and Roles tabs and
 * edits role members there; anyone else sees neither tab and the admin APIs refuse them.
 */

import type { APIRequestContext, Browser, Page } from "@playwright/test";
import { test, expect } from "./fixtures.js";
import { fastOnly } from "./target.js";

type Headers = Record<string, string>;

const ADMIN: Headers = { "x-auth-user": "e2e-admin", "x-auth-email": "admin@e2e.test" };
const CAROL: Headers = { "x-auth-user": "e2e-carol", "x-auth-email": "carol@e2e.test" };
const ANON: Headers = {};

async function pageAs(browser: Browser, headers: Headers): Promise<Page> {
  const context = await browser.newContext({ extraHTTPHeaders: headers });
  return context.newPage();
}

// Below the `desk` breakpoint the tab list is an accordion; open it before clicking.
async function openTabs(page: Page) {
  const toggle = page.locator('[data-testid="settings-tabs-toggle"]');
  if ((await toggle.isVisible()) && (await toggle.getAttribute("aria-expanded")) !== "true") {
    await toggle.click();
  }
}

async function rolesOf(request: APIRequestContext, base: string, headers: Headers): Promise<string[]> {
  const res = await request.get(`${base}/whoami`, { headers });
  expect(res.ok()).toBeTruthy();
  return ((await res.json()) as { roles: string[] }).roles;
}

fastOnly("SCOOTER_ROLES is the fake stack's")("user roles and Users and Roles", () => {
  test("whoami reports config roles, with role:admin expanded into slack-admins", async ({ request, baseURL }) => {
    const base = baseURL!.replace(/\/$/, "");
    expect(await rolesOf(request, base, ADMIN)).toEqual(["admin", "slack-admins"]);
    expect(await rolesOf(request, base, CAROL)).toEqual([]);
    expect(await rolesOf(request, base, ANON)).toEqual([]);
  });

  for (const [who, headers] of [["anonymous", ANON], ["a signed-in non-admin", CAROL]] as const) {
    test(`${who} gets no Users and Roles and the admin APIs refuse them`, async ({ browser, request, baseURL }) => {
      const base = baseURL!.replace(/\/$/, "");
      const page = await pageAs(browser, headers);
      try {
        await page.goto("/settings/admin");
        await expect(page.locator('[data-testid="settings-page"]')).toBeVisible({ timeout: 20_000 });
        await openTabs(page);
        await expect(page.locator('[data-testid="settings-tab-tasks"]')).toBeVisible();
        await expect(page.locator('[data-testid="settings-tab-users"]')).toHaveCount(0);
        await expect(page.locator('[data-testid="settings-tab-roles"]')).toHaveCount(0);
        await expect(page.locator('[data-testid="roles-section"]')).toHaveCount(0);
      } finally {
        await page.context().close();
      }

      for (const path of ["/roles", "/users", "/users?q=admin"]) {
        expect((await request.get(`${base}${path}`, { headers })).status(), path).toBe(403);
      }
      const add = await request.post(`${base}/roles/slack-admins/members`, { headers, data: { member: "x@e2e.test" } });
      expect(add.status()).toBe(403);
      const del = await request.delete(`${base}/roles/admin/members/${encodeURIComponent("admin@e2e.test")}`, { headers });
      expect(del.status()).toBe(403);
    });
  }

  test("an admin sees Users and Roles with the roles from config", async ({ browser, request, baseURL }) => {
    const base = baseURL!.replace(/\/$/, "");
    const page = await pageAs(browser, ADMIN);
    try {
      await page.goto("/settings");
      await expect(page.locator('[data-testid="settings-page"]')).toBeVisible({ timeout: 20_000 });
      await openTabs(page);
      await page.locator('[data-testid="settings-tab-users"]').click();
      await page.waitForURL((u) => u.pathname === "/settings/users");
      await expect(page.locator('[data-testid="users-section"]')).toBeVisible({ timeout: 20_000 });
      await expect(page.locator('[data-testid="roles-section"]')).toHaveCount(0);
      await openTabs(page);
      await page.locator('[data-testid="settings-tab-roles"]').click();
      await page.waitForURL((u) => u.pathname === "/settings/roles");
      await expect(page.locator('[data-testid="roles-section"]')).toBeVisible({ timeout: 20_000 });
      await expect(page.locator('[data-testid="users-section"]')).toHaveCount(0);

      // Config members are locked: badged, with no Remove button.
      const admin = page.locator('[data-testid="role-item"][data-role="admin"]');
      await expect(admin.locator('[data-testid="role-member"][data-locked="true"]')).toHaveText(/admin@e2e\.test/);
      await expect(admin.locator('[data-testid="role-member-remove"]')).toHaveCount(0);
      const slack = page.locator('[data-testid="role-item"][data-role="slack-admins"]');
      await expect(slack.locator('[data-testid="role-member"][data-locked="true"]')).toHaveText(/role:admin/);
    } finally {
      await page.context().close();
    }

    // The API refuses to remove a config member.
    const del = await request.delete(`${base}/roles/admin/members/${encodeURIComponent("admin@e2e.test")}`, {
      headers: ADMIN,
    });
    expect(del.status()).toBe(409);
  });

  test("an admin finds a signed-in user by search, adds them, then removes them", async ({
    browser,
    request,
    baseURL,
  }) => {
    const base = baseURL!.replace(/\/$/, "");
    // Unique per run, since role members persist in the shared Postgres.
    const tag = `dave${Date.now().toString(36)}`;
    const email = `${tag}@e2e.test`;
    // Any signed-in request teaches the identity store this user.
    await rolesOf(request, base, { "x-auth-user": `e2e-${tag}`, "x-auth-email": email });

    const page = await pageAs(browser, ADMIN);
    try {
      await page.goto("/settings/users");
      await expect(page.locator('[data-testid="user-item"]').filter({ hasText: email })).toBeVisible({ timeout: 20_000 });

      // The old /settings/admin link opens Roles.
      await page.goto("/settings/admin");
      await page.waitForURL((u) => u.pathname === "/settings/roles");
      await expect(page.locator('[data-testid="roles-section"]')).toBeVisible({ timeout: 20_000 });

      const slack = page.locator('[data-testid="role-item"][data-role="slack-admins"]');
      const picker = slack.locator('[data-testid="role-member-picker"]');
      // The search runs in Postgres and matches part of the email.
      await picker.fill(tag);
      const options = slack.locator('[data-testid="role-member-options"] option');
      await expect
        .poll(() => options.evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value)), { timeout: 10_000 })
        .toEqual([email]);

      await picker.fill(email);
      await slack.locator('[data-testid="role-member-add"]').click();
      const added = slack.locator('[data-testid="role-member"][data-locked="false"]').filter({ hasText: email });
      await expect(added).toContainText("added by e2e-admin");

      // Stored, not just drawn: it survives a reload.
      await page.reload();
      await expect(added).toBeVisible({ timeout: 20_000 });

      await added.locator('[data-testid="role-member-remove"]').click();
      await expect(added).toHaveCount(0);
      await page.reload();
      await expect(slack).toBeVisible({ timeout: 20_000 });
      await expect(added).toHaveCount(0);
    } finally {
      await page.context().close();
    }
  });
});
