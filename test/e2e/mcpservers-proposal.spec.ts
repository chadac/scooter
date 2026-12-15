/** E2E: the mcpservers proposal card shows summary, command and diff. */

import { type APIRequestContext, type Page } from "@playwright/test";
import { test, expect, shot } from "./fixtures.js";

const sel = {
  card: '[data-testid="mcpservers-proposal-card"]',
  summary: '[data-testid="mcpservers-proposal-summary"]',
  command: '[data-testid="mcpservers-proposal-command"]',
  diff: '[data-testid="mcpservers-proposal-diff"]',
  option: '[data-testid="interrupt-option"]',
};

async function serveRenderer(page: Page) {
  await page.route("**/contrib/manifest.json", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        sources: {}, toolCards: {}, toolTitles: {}, linkProviders: [], approvals: { mcpservers: {} }, settingsTabs: {},
        interruptRenderers: { "mcpservers.server": { contrib: "mcpservers", entry: "mcpservers/ui/ProposalCard.tsx" } },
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

const SUMMARY = "Let me search and read GitHub issues directly. You asked me to triage the open bugs.";

/** Raise a card exactly as scooter_contrib_mcpservers.approvals.card shapes a change. */
function propose(request: APIRequestContext, base: string, conv: string, requestId: string) {
  return request.post(`${base}/conversations/${encodeURIComponent(conv)}/approvals/mcpservers`, {
    headers: { "Content-Type": "application/json" },
    data: {
      request_id: requestId,
      message: `The agent proposes to change your MCP server github: ${SUMMARY}`,
      kind: "mcpservers.server",
      data: {
        action: "change",
        name: "github",
        summary: SUMMARY,
        command: "npx -y @modelcontextprotocol/server-github@2.1.0 --read-only",
        installed_command: "npx -y @modelcontextprotocol/server-github@1.0.0",
        changes: [
          { field: "spec", before: "@modelcontextprotocol/server-github@1.0.0", after: "@modelcontextprotocol/server-github@2.1.0" },
          { field: "args", before: [], after: ["--read-only"] },
        ],
      },
    },
  });
}

test.describe("MCP server proposal", () => {
  test.beforeEach(({ page }) => serveRenderer(page));

  test("the card shows the agent's summary, the command and the diff", async ({ chat, page, baseURL, request }) => {
    const base = (baseURL ?? "").replace(/\/$/, "");
    await chat.open();
    await chat.send("set up the repo");
    await chat.waitForReply(/dummy agent/i);
    const conv = await conversationId(page);
    const requestId = `mcpservers-${Date.now()}`;

    expect((await propose(request, base, conv, requestId)).status()).toBe(202);
    await expect(page.locator(sel.card)).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(sel.summary)).toContainText("The agent says:");
    await expect(page.locator(sel.summary)).toContainText(SUMMARY);
    await expect(page.locator(sel.command)).toHaveText("npx -y @modelcontextprotocol/server-github@2.1.0 --read-only");
    await expect(page.locator(sel.diff)).toContainText("+ args: --read-only");
    await expect(page.locator(sel.option).filter({ hasText: /approve/i })).toHaveCount(1);
    await shot(page, "mcpservers proposal card");
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(1_000);
    await shot(page, "mcpservers proposal card dark");
    await page.emulateMedia({ colorScheme: "light" });
    await page.getByRole("button", { name: /^Details/ }).click();
    await expect(page.locator(sel.card)).toHaveCount(2);
    await shot(page, "mcpservers proposal detail");
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(1_000);
    await shot(page, "mcpservers proposal detail dark");
    await page.emulateMedia({ colorScheme: "light" });

    const res = await request.delete(`${base}/conversations/${encodeURIComponent(conv)}/approvals/mcpservers/${requestId}`);
    expect(await res.json()).toEqual({ withdrawn: true });
    await expect(page.locator(sel.card)).toHaveCount(0, { timeout: 15_000 });
  });
});
