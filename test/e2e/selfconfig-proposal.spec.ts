/**
 * Tier 3 E2E for the cards an agent raises to change the user's own settings: a personal
 * skill (selfconfig.change, contrib/selfconfig/ui/ChangeCard.tsx) and a skill source
 * (skills.source, contrib/skills/ui/SourceCard.tsx). Each is raised as the broker raises it.
 */

import { type APIRequestContext, type Page } from "@playwright/test";
import { test, expect, shot } from "./fixtures.js";

async function serveRenderers(page: Page) {
  await page.route("**/contrib/manifest.json", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        sources: {}, toolCards: {}, toolTitles: {}, linkProviders: [], settingsTabs: {},
        approvals: { selfconfig: {}, skills: {} },
        interruptRenderers: {
          "selfconfig.change": { contrib: "selfconfig", entry: "selfconfig/ui/ChangeCard.tsx" },
          "skills.source": { contrib: "skills", entry: "skills/ui/SourceCard.tsx" },
        },
      }),
    }),
  );
}

async function conversationId(page: Page): Promise<string> {
  let id = "";
  await expect(async () => {
    id = await page.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("kubenix-agent.sessions.v1") ?? "{}") as {
        currentId?: string;
        sessions?: Array<{ id: string; serverId?: string }>;
      };
      return st.sessions?.find((s) => s.id === st.currentId)?.serverId ?? "";
    });
    expect(id).toBeTruthy();
  }).toPass({ timeout: 30_000 });
  return id;
}

function raise(request: APIRequestContext, base: string, conv: string, contrib: string, body: object) {
  return request.post(`${base}/conversations/${encodeURIComponent(conv)}/approvals/${contrib}`, {
    headers: { "Content-Type": "application/json" },
    data: body,
  });
}

async function shoot(page: Page, name: string) {
  await shot(page, name);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(1_000);
  await shot(page, `${name} dark`);
  await page.emulateMedia({ colorScheme: "light" });
}

test.describe("self-config proposals", () => {
  test.beforeEach(({ page }) => serveRenderers(page));

  test("a personal-skill update shows the summary and a diff", async ({ chat, page, baseURL, request }) => {
    const base = (baseURL ?? "").replace(/\/$/, "");
    await chat.open();
    await chat.send("save what you learned about the repo");
    await chat.waitForReply(/dummy agent/i);
    const conv = await conversationId(page);

    const res = await raise(request, base, conv, "selfconfig", {
      request_id: `selfconfig-${Date.now()}`,
      message: "The agent proposes to update your personal skill repo-tests: run tests via just",
      kind: "selfconfig.change",
      data: {
        op: "put",
        name: "repo-tests",
        summary: "Run the tests through `just`, which the last run had to discover.",
        before: { description: "How to test the repo", body: "# Tests\n\nRun `npm test`.\n" },
        after: { description: "How to test the repo", body: "# Tests\n\nRun `just test-quick`.\nNever pass --workers.\n" },
      },
    });
    expect(res.status()).toBe(202);
    await expect(page.locator('[data-testid="selfconfig-change-card"]')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-testid="selfconfig-summary"]')).toContainText("just");
    await expect(page.locator('[data-testid="selfconfig-diff"]')).toContainText("just test-quick");
    await expect(page.locator('[data-testid="interrupt-option"]').filter({ hasText: /approve/i })).toHaveCount(1);
    await shoot(page, "selfconfig skill update");
  });

  test("a skill-source proposal shows the source and its skills", async ({ chat, page, baseURL, request }) => {
    const base = (baseURL ?? "").replace(/\/$/, "");
    await chat.open();
    await chat.send("add the anthropic skills");
    await chat.waitForReply(/dummy agent/i);
    const conv = await conversationId(page);

    const res = await raise(request, base, conv, "skills", {
      request_id: `skills-${Date.now()}`,
      message: "The agent proposes to add the personal github skill source anthropics/skills: for PDFs",
      kind: "skills.source",
      data: {
        op: "put",
        kind: "github",
        spec: "anthropics/skills",
        summary: "Adds the pdf and docx skills you asked for.",
        skills: ["pdf", "docx"],
        before: null,
      },
    });
    expect(res.status()).toBe(202);
    await expect(page.locator('[data-testid="skills-source-card"]')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-testid="skills-source-spec"]')).toContainText("anthropics/skills");
    await expect(page.locator('[data-testid="interrupt-option"]').filter({ hasText: /approve/i })).toHaveCount(1);
    await shoot(page, "skills source proposal");
  });
});
