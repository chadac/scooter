/**
 * E2E for a conversation on a phone (390×844): opened from Chats, its header fits, a turn
 * round-trips, the session sheet opens from the header and closes by backdrop, Escape and a
 * drag on its handle, and Back returns to Chats. Nothing scrolls sideways, long code included.
 */

import type { Page } from "@playwright/test";

import { test, expect, PHONE, assertNoHorizontalScroll, phoneTab, seedConversation, shot } from "./fixtures.js";

test.beforeEach(() => test.setTimeout(180_000));
test.use({ viewport: PHONE });

const sheet = (page: Page) => page.getByTestId("right-panel");

async function openFromChats(page: Page, id: string) {
  await page.goto("/");
  await phoneTab(page, "chats");
  await page.locator(`[data-testid="session-item"][data-conversation-id="${id}"]`).click();
  await expect(page.getByTestId("app-header").getByTestId("header-conversation-title")).toBeVisible();
}

test("a phone conversation: Chats → turn → session sheet → Approvals → backdrop → Chats", async ({ chat, page, baseURL, request }) => {
  const id = await seedConversation(request, (baseURL ?? "").replace(/\/$/, ""), null, "Phone chat");
  await openFromChats(page, id);
  await expect(chat.input()).toBeVisible({ timeout: 20_000 });

  await chat.send("hello from a phone");
  await chat.waitForReply(/dummy agent/i);
  await assertNoHorizontalScroll(page, "after a turn");

  // Back, title, Home, Session: in order, none overlapping, all on screen, each a usable target.
  const header = page.getByTestId("app-header");
  const back = header.getByTestId("mobile-nav-open");
  const title = header.getByTestId("header-conversation-title");
  const session = header.getByTestId("mobile-panel-open");
  await expect(session).toHaveText(/Session/);
  const boxes = await Promise.all([back, title, header.getByTestId("session-menu"), header.getByTestId("header-home"), session].map((l) => l.boundingBox()));
  for (let i = 1; i < boxes.length; i++) expect(boxes[i]!.x, `header item ${i} overlaps the one before`).toBeGreaterThanOrEqual(boxes[i - 1]!.x + boxes[i - 1]!.width - 0.5);
  expect(boxes.at(-1)!.x + boxes.at(-1)!.width).toBeLessThanOrEqual(PHONE.width);
  for (const b of [boxes[0]!, boxes[3]!, boxes[4]!]) expect(b.height).toBeGreaterThanOrEqual(36);
  await expect(header.getByTestId("about-trigger")).toHaveCount(0);
  await shot(page, "phone conversation");

  // Tapping the title opens the conversation's actions.
  await title.click();
  await expect(page.getByTestId("session-menu-rename")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("session-menu-rename")).toHaveCount(0);

  // The sheet rises from the bottom, under 85% of the screen.
  await expect(sheet(page)).toBeHidden();
  await session.click();
  await expect(sheet(page)).toHaveAttribute("data-sheet", "open");
  await expect(sheet(page)).toBeInViewport({ ratio: 1 });
  const box = (await sheet(page).boundingBox())!;
  expect(box.y + box.height).toBeCloseTo(PHONE.height, 0);
  expect(box.height).toBeLessThanOrEqual(PHONE.height * 0.85 + 1);
  expect(box.width).toBe(PHONE.width);
  await expect(page.getByTestId("sandbox-panel")).toBeVisible();
  await shot(page, "session sheet");

  await page.getByTestId("right-panel-tab-approvals").click();
  await expect(page.getByTestId("approvals-empty")).toBeVisible();
  await assertNoHorizontalScroll(page, "sheet open");
  await shot(page, "session sheet approvals");

  // The backdrop above the sheet closes it.
  await page.getByTestId("right-panel-backdrop").click({ position: { x: PHONE.width / 2, y: 40 } });
  await expect(sheet(page)).toBeHidden();
  await expect(page.getByTestId("right-panel-backdrop")).toHaveCount(0);

  // Escape closes it too.
  await session.click();
  await expect(sheet(page)).toHaveAttribute("data-sheet", "open");
  await page.keyboard.press("Escape");
  await expect(sheet(page)).toBeHidden();

  // So does dragging the handle down.
  await session.click();
  await expect(sheet(page)).toBeInViewport({ ratio: 1 });
  const handle = (await page.getByTestId("right-panel-handle").boundingBox())!;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 60, { steps: 4 });
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 200, { steps: 4 });
  await page.mouse.up();
  await expect(sheet(page)).toBeHidden();

  // Back lands on Chats, with the tab bar.
  await back.click();
  await expect(page).toHaveURL(/\/chats(\?|$)/);
  await expect(page.getByTestId("tab-chats")).toHaveAttribute("aria-current", "page");
});

test("on a phone, long code and tool output scroll inside themselves and the composer fits", async ({ chat, page, baseURL, request }) => {
  const id = await seedConversation(request, (baseURL ?? "").replace(/\/$/, ""), null, "Wide output");
  await openFromChats(page, id);
  await expect(chat.input()).toBeVisible({ timeout: 20_000 });

  const long = "x".repeat(400);
  // The reply quotes the output in a fenced block, and the tool card carries it too.
  await chat.send(`!printf '\`\`\`\\n%s\\n\`\`\`\\n' ${long}`);
  await chat.waitForReply(/dummy agent/i);
  const block = page.locator("pre").filter({ hasText: long }).last();
  await expect(block).toBeVisible();
  expect(await block.evaluate((el) => el.scrollWidth > el.clientWidth), "the block scrolls sideways itself").toBe(true);
  await assertNoHorizontalScroll(page, "long code block");
  // The thread itself must not scroll sideways either; only the block does.
  const viewport = page.locator('[data-slot="aui_thread-viewport"]');
  expect(await viewport.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  await shot(page, "long code on a phone");

  // Attach and the model picker sit inside the composer, on screen.
  const composer = page.locator(".aui-composer-root");
  const cbox = (await composer.boundingBox())!;
  expect(cbox.x).toBeGreaterThanOrEqual(0);
  expect(cbox.x + cbox.width).toBeLessThanOrEqual(PHONE.width);
  expect(cbox.y + cbox.height).toBeLessThanOrEqual(PHONE.height);
  for (const l of [composer.locator(".aui-composer-add-attachment"), composer.getByRole("button", { name: /send/i })]) {
    const b = (await l.boundingBox())!;
    expect(b.x + b.width).toBeLessThanOrEqual(cbox.x + cbox.width);
  }
});

test("on a phone, an approval is counted on Session and answered from the sheet with full-size buttons", async ({ chat, page, baseURL, request }) => {
  const id = await seedConversation(request, (baseURL ?? "").replace(/\/$/, ""), null, "Phone approval");
  await openFromChats(page, id);
  await expect(chat.input()).toBeVisible({ timeout: 20_000 });

  await chat.send("?Pick a colour");
  const session = page.getByTestId("mobile-panel-open");
  await expect(session.getByTestId("mobile-panel-open-count")).toHaveText("1", { timeout: 30_000 });
  await session.click();
  await expect(page.getByTestId("right-panel-tab-approvals")).toHaveAttribute("aria-selected", "true");
  const options = sheet(page).getByTestId("interrupt-option");
  await expect(options).toHaveCount(3);
  for (const l of [...(await options.all()), sheet(page).getByTestId("interrupt-cancel"), sheet(page).getByTestId("interrupt-open-detail")]) {
    const b = (await l.boundingBox())!;
    expect(b.height, "a touch target").toBeGreaterThanOrEqual(44);
    expect(b.x + b.width).toBeLessThanOrEqual(PHONE.width);
  }
  await assertNoHorizontalScroll(page, "approval in the sheet");
  await shot(page, "approval in the phone sheet");

  await options.filter({ hasText: "Green" }).click();
  await expect(session.getByTestId("mobile-panel-open-count")).toHaveCount(0, { timeout: 30_000 });
  await page.getByTestId("right-panel-backdrop").click({ position: { x: 10, y: 10 } });
  await chat.waitForReply(/you picked: green/i);
});

test("on a phone, opening a conversation leaves the keyboard down until the composer is tapped", async ({ chat, page, baseURL, request }) => {
  const base = (baseURL ?? "").replace(/\/$/, "");
  const id = await seedConversation(request, base, null, "No keyboard");
  const other = await seedConversation(request, base, null, "No keyboard either");
  await openFromChats(page, id);
  await expect(chat.input()).toBeVisible({ timeout: 20_000 });
  // Give a late mount or scroll-to-bottom focus time to land.
  await page.waitForTimeout(500);
  await expect(chat.input()).not.toBeFocused();

  // Switching to another conversation doesn't focus it either.
  await page.getByTestId("app-header").getByTestId("mobile-nav-open").click();
  await page.locator(`[data-testid="session-item"][data-conversation-id="${other}"]`).click();
  await expect(chat.input()).toBeVisible();
  await page.waitForTimeout(500);
  await expect(chat.input()).not.toBeFocused();

  await chat.input().click();
  await expect(chat.input()).toBeFocused();
});
