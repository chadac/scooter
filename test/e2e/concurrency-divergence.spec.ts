/**
 * Tier 3 E2E for concurrency: two viewers of the same conversation. The integrity stream is
 * supposed to make every viewer converge on the same log, which a single-page spec cannot
 * reach; both pages are snapshotted and cross-compared so a divergence names which surface
 * disagreed.
 */

import { test, expect, Chat, snapshot, assertConsistent, type UiSnapshot } from "./fixtures.js";
import type { Page } from "@playwright/test";

/** Fields both viewers of the same conversation must agree on once things settle. */
function sharedView(s: UiSnapshot) {
  return {
    userMessages: s.userMessages,
    assistantMessages: s.assistantMessages,
    toolCards: s.toolCards,
    interruptOpen: s.interruptOpen,
  };
}

async function bothSettled(a: Page, b: Page, when: string): Promise<[UiSnapshot, UiSnapshot]> {
  // Settle before snapshotting: no run in flight on either tab, then the compared counts
  // have stopped changing and match.
  for (const p of [a, b]) {
    await expect(p.locator('[data-testid="run-status-bar"]'), `${when}: a run is still in flight`)
      .toHaveCount(0, { timeout: 45_000 });
  }
  await expect
    .poll(async () => {
      const [x, y] = [await snapshot(a), await snapshot(b)];
      return JSON.stringify(sharedView(x)) === JSON.stringify(sharedView(y));
    }, { timeout: 45_000, message: `${when}: the two tabs never converged on the same view` })
    .toBe(true);
  const sa = await snapshot(a);
  const sb = await snapshot(b);
  assertConsistent(sa, `${when} (page A)`);
  assertConsistent(sb, `${when} (page B)`);
  return [sa, sb];
}

test.describe("two tabs on the same conversation", () => {
  // Every test here chains several completeTurns across two tabs, each of which can wait
  // for a ready pod on the full target.
  test.setTimeout(300_000);

  test("a turn sent in tab A appears in tab B without any refresh", async ({ chat, page, context, baseURL }) => {
    await chat.open();
    await chat.completeTurn("first turn from tab A");
    const url = page.url();

    // Tab B opens the same conversation.
    const pageB = await context.newPage();
    await pageB.goto(url);
    const chatB = new Chat(pageB);
    await expect(chatB.input()).toBeVisible({ timeout: 20_000 });
    await expect
      .poll(async () => (await snapshot(pageB)).userMessages, { timeout: 30_000 })
      .toBe(1);

    // A new turn in A must reach B live, with no reload in B.
    await chat.completeTurn("second turn from tab A");
    await expect
      .poll(async () => (await snapshot(pageB)).userMessages, { timeout: 45_000 })
      .toBe(2);
    const [sa, sb] = await bothSettled(page, pageB, "after a turn in A");
    expect(sharedView(sb), "tab B must converge on tab A's view").toEqual(sharedView(sa));
    await pageB.close();
  });

  test("turns sent ALTERNATELY from both tabs converge to one consistent transcript", async ({ chat, page, context, baseURL }) => {
    await chat.open();
    await chat.completeTurn("opening turn");
    const url = page.url();
    const pageB = await context.newPage();
    await pageB.goto(url);
    const chatB = new Chat(pageB);
    await expect(chatB.input()).toBeVisible({ timeout: 20_000 });
    await expect.poll(async () => (await snapshot(pageB)).userMessages, { timeout: 30_000 }).toBe(1);

    // Alternate senders; each tab must see both its own and the other's turns.
    await chat.completeTurn("turn from A");
    await expect.poll(async () => (await snapshot(pageB)).userMessages, { timeout: 45_000 }).toBe(2);
    await chatB.completeTurn("turn from B");
    await expect.poll(async () => (await snapshot(page)).userMessages, { timeout: 45_000 }).toBe(3);

    const [sa, sb] = await bothSettled(page, pageB, "after alternating turns");
    expect(sharedView(sb), "both tabs must show the same transcript").toEqual(sharedView(sa));
    await pageB.close();
  });

  test("a message QUEUED in tab A is visible in tab B (the queue is server-side, not client-only)", async ({ chat, page, context }) => {
    await chat.open();
    await chat.completeTurn("baseline before the shared queue");
    const url = page.url();
    const pageB = await context.newPage();
    await pageB.goto(url);
    const chatB = new Chat(pageB);
    await expect(chatB.input()).toBeVisible({ timeout: 20_000 });

    // A queues a message behind a long run; B must see it inline in its thread.
    await chat.send("!sleep 6");
    await expect(page.locator('[data-testid="run-status-bar"]')).toBeVisible({ timeout: 30_000 });
    await chat.sendWhileRunning("queued in A, visible in B");
    await expect
      .poll(async () => (await snapshot(pageB)).queued.join("|"), { timeout: 45_000 })
      .toContain("queued in A, visible in B");

    assertConsistent(await snapshot(pageB), "queue visible in B");
    await pageB.close();
  });

  test("an INTERRUPT raised in one tab is answerable and settles in BOTH", async ({ chat, page, context }) => {
    await chat.open();
    await chat.completeTurn("baseline before the shared interrupt");
    const url = page.url();
    const pageB = await context.newPage();
    await pageB.goto(url);
    const chatB = new Chat(pageB);
    await expect(chatB.input()).toBeVisible({ timeout: 20_000 });

    await chat.send("?pick a color");
    // Both tabs must show the pending approval, since it is conversation state.
    await expect(page.locator('[data-testid="interrupt-panel"]')).toBeVisible({ timeout: 30_000 });
    await expect(pageB.locator('[data-testid="interrupt-panel"]')).toBeVisible({ timeout: 45_000 });

    // Answer in B; A must also clear (no phantom approval left behind).
    await pageB.locator('[data-testid="interrupt-option"]').filter({ hasText: /green/i }).click();
    await expect(pageB.locator('[data-testid="interrupt-panel"]')).toHaveCount(0, { timeout: 30_000 });
    await expect
      .poll(async () => (await snapshot(page)).interruptOpen, { timeout: 45_000 })
      .toBe(false);

    const [sa, sb] = await bothSettled(page, pageB, "after answering in B");
    expect(sa.interruptOpen, "tab A must not keep a phantom approval").toBe(false);
    expect(sharedView(sb), "both tabs converge after the answer").toEqual(sharedView(sa));
    await pageB.close();
  });

  test("SIMULTANEOUS sends from both tabs lose neither message", async ({ chat, page, context }) => {
    // The baseline turn funds a workspace boot on the full target before the four 90s polls start.
    test.setTimeout(300_000);
    await chat.open();
    await chat.completeTurn("baseline before simultaneous sends");
    const url = page.url();
    const pageB = await context.newPage();
    await pageB.goto(url);
    const chatB = new Chat(pageB);
    await expect(chatB.input()).toBeVisible({ timeout: 20_000 });
    await expect.poll(async () => (await snapshot(pageB)).userMessages, { timeout: 30_000 }).toBe(1);

    // Fire both at once: one runs, the other must queue, and neither may vanish.
    await Promise.all([
      chat.sendWhileRunning("simultaneous from A"),
      chatB.sendWhileRunning("simultaneous from B"),
    ]);

    // Both messages must eventually appear as real turns in both tabs.
    for (const p of [page, pageB]) {
      await expect
        .poll(async () => p.locator(".aui-user-message-content").filter({ hasText: "simultaneous from A" }).count(), { timeout: 90_000 })
        .toBe(1);
      await expect
        .poll(async () => p.locator(".aui-user-message-content").filter({ hasText: "simultaneous from B" }).count(), { timeout: 90_000 })
        .toBe(1);
    }
    const [sa, sb] = await bothSettled(page, pageB, "after simultaneous sends");
    expect(sharedView(sb), "both tabs agree after a concurrent send race").toEqual(sharedView(sa));
    await pageB.close();
  });
});
