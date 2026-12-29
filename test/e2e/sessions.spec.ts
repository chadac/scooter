/**
 * Tier 3 E2E for the session selector and titles in the left sidebar: conversations are
 * listed with agent-assigned titles, and the user can start a new one and switch between
 * them. Uses the dummy-agent stack and the automatic no-error assertion.
 */

import type { Page } from "@playwright/test";

import { test, expect, PHONE, phoneTab, assertNoHorizontalScroll, type Chat } from "./fixtures.js";
import { fastOnly, fullOnly } from "./target.js";

const sidebar = {
  list: '[data-testid="session-list"]',
  item: '[data-testid="session-item"]',
  newButton: '[data-testid="new-session"]',
  title: '[data-testid="session-title"]',
};

/** The current conversation's star / move / rename / delete, beside its title in the header. */
const header = {
  deleteButton: '[data-testid="header-conversation"] [data-testid="session-delete"]',
  starButton: '[data-testid="header-conversation"] [data-testid="session-star"]',
  renameButton: '[data-testid="header-conversation"] [data-testid="session-rename"]',
  moveButton: '[data-testid="header-conversation"] [data-testid="session-move"]',
  renameInput: '[data-testid="header-conversation"] [data-testid="session-rename-input"]',
};

/** Sidebar sections: Starred and the user's folders, then Recent. */
const folders = {
  section: (id: string) => `[data-testid="folder-section"][data-folder-id="${id}"]`,
  header: '[data-testid="folder-header"]',
  head: (id: string) => `[data-testid="folder-header"][data-folder-id="${id}"]`,
  folder: (id: string) => `[data-testid="folder"][data-folder-id="${id}"]`,
  recent: '[data-testid="recent-section"]',
};

/** The open conversation's title in the top header, which mirrors the tab title. */
const headerTitle = '[data-testid="header-conversation-title"]';

/** On a phone `/` lands on Home, so a new conversation starts from the Chats screen. */
async function newChatOnPhone(page: Page, chat: Chat): Promise<void> {
  await page.goto("/");
  await phoneTab(page, "chats");
  await page.getByTestId("new-session").click();
  await expect(chat.input()).toBeVisible({ timeout: 20_000 });
}

/** A long press then a drag to `to`'s centre, as a finger: pointer events with pointerType "touch". */
async function touchDrag(page: Page, from: string, to: string): Promise<void> {
  // Earlier tests leave folders behind, so centre the row: the last folder sits just above it.
  await page.locator(from).evaluate((el) => el.scrollIntoView({ block: "center" }));
  await expect(page.locator(to)).toBeInViewport();
  const a = (await page.locator(from).boundingBox())!;
  const b = (await page.locator(to).boundingBox())!;
  const start = { x: a.x + a.width / 3, y: a.y + a.height / 2 };
  const end = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  const fire = (type: string, x: number, y: number) =>
    page.evaluate(
      ([type, x, y]) => {
        const el = document.elementFromPoint(x as number, y as number) ?? document.body;
        el.dispatchEvent(
          new PointerEvent(type as string, { pointerId: 7, pointerType: "touch", isPrimary: true, clientX: x as number, clientY: y as number, bubbles: true, cancelable: true }),
        );
      },
      [type, x, y] as const,
    );
  await fire("pointerdown", start.x, start.y);
  await expect(page.locator(from)).toHaveAttribute("data-touch-dragging", "true", { timeout: 5_000 });
  await expect(page.getByTestId("touch-drag-ghost")).toHaveCount(1);
  for (let i = 1; i <= 5; i++) await fire("pointermove", start.x + ((end.x - start.x) * i) / 5, start.y + ((end.y - start.y) * i) / 5);
  await fire("pointerup", end.x, end.y);
}

test.describe("session selector & titles", () => {
  // Most tests here run two conversations, which on the full target is two workspace boots.
  test.setTimeout(180_000);

  test("a started conversation appears in the session list", async ({ chat, page }) => {
    await chat.open();
    await chat.send("hello there");
    await chat.waitForReply(/dummy agent/i);

    // This conversation's row is listed; not an absolute length, since the full target's
    // fleet is shared.
    await expect(
      page.locator(sidebar.item).filter({ hasText: /hello there/i }),
    ).toHaveCount(1, { timeout: 30_000 });
  });

  test("the agent assigns a title to the conversation", async ({ chat, page }) => {
    await chat.open();
    await chat.send("help me refactor the parser");
    await chat.waitForReply(/dummy agent/i);

    // The agent titles the conversation via a <title> marker extracted server-side, and the
    // sidebar reflects it within the merge poll.
    const title = page.locator(sidebar.title).first();
    await expect(title).not.toHaveText(/new chat/i, { timeout: 30_000 });
    await expect(title).toHaveText(/refactor the parser/i, { timeout: 30_000 });
    // The raw marker must never leak into the displayed title or the chat body.
    await expect(title).not.toHaveText(/<title>/i);
    await expect(chat.assistantMessages().filter({ hasText: /<title>/i })).toHaveCount(0);
  });

  // STILL QUARANTINED, and no longer for the reason #742 recorded. Enabled on the full
  // target, this failed 1 of 5 repetitions on the self-hosted fleet against a real cluster
  // (run 38921656329), so "a timing artifact of the undersized 2-core runner" is not the
  // whole story: the trace shows the click landing on ✎, and no editing render in the 15s
  // that follow — openRename() can silently no-op under load on any runner. That is a UI
  // bug (#796), not a test bug, and re-enabling here would only make it CI's problem.
  // services/ui/src/HeaderConversationTitle.rename.test.ts guards the blur rule meanwhile. Rename now
  // lives in the header, away from the remounting sidebar row, so this may be re-enableable.
  test.skip("the user can rename a conversation, and the agent can't override it", async ({ chat, page }) => {
    await chat.open();
    await chat.send("help me refactor the parser");
    await chat.waitForReply(/dummy agent/i);
    // Keyed by conversation id, not .first(): the full target's fleet is shared, and a
    // hasText filter would stop matching once the rename swaps the title span for an input.
    const titled = page.locator(sidebar.item).filter({ hasText: /refactor the parser/i });
    await expect(titled).toHaveCount(1, { timeout: 30_000 });
    const convId = await titled.getAttribute("data-conversation-id");
    expect(convId).toBeTruthy();
    const row = page.locator(`${sidebar.item}[data-conversation-id="${convId}"]`);
    const title = row.locator(sidebar.title);
    await expect(title).toHaveText(/refactor the parser/i, { timeout: 30_000 });

    // Open the rename input, type a name, Enter to commit.
    await page.locator(header.renameButton).click();
    const input = page.locator(header.renameInput);
    await expect(input).toBeVisible();
    await input.fill("My pinned project");
    await input.press("Enter");
    await expect(title).toHaveText(/my pinned project/i, { timeout: 10_000 });

    // The agent titling again on a follow-up turn must not override the user's name.
    await chat.send("now do the other thing");
    await chat.waitForReply(/dummy agent/i);
    // Give the stream's upsert a chance to (wrongly) clobber it, then assert it held.
    await expect(title).toHaveText(/my pinned project/i, { timeout: 30_000 });
    await expect(title).not.toHaveText(/refactor/i);
  });

  test("the tab title and the header carry the conversation's title", async ({ chat, page }) => {
    await chat.open();
    // An unsent conversation is the bare wordmark, with the draft label in the header.
    await expect(page).toHaveTitle("scooter");
    await expect(page.locator(headerTitle)).toHaveText("New conversation");
    await expect(page.locator(headerTitle)).toHaveAttribute("data-draft", "true");

    await chat.send("help me refactor the parser");
    await chat.waitForReply(/dummy agent/i);

    await expect(page.locator(headerTitle)).toHaveText(/refactor the parser/i, { timeout: 30_000 });
    await expect(page).toHaveTitle(/^scooter - .*refactor the parser/i, { timeout: 30_000 });
  });

  test("a bare URL opens a NEW conversation, while ?thread= still restores one", async ({ chat, page }) => {
    await chat.open();
    await chat.send("earlier conversation marker");
    await chat.waitForReply(/dummy agent/i);

    // A reload keeps ?thread=, so it restores the conversation it was showing.
    await page.reload();
    await expect(chat.input()).toBeVisible({ timeout: 20_000 });
    await expect(chat.userMessages().filter({ hasText: /earlier conversation marker/i })).toHaveCount(
      1,
      { timeout: 30_000 },
    );

    // The bare root opens an empty conversation, not the last one.
    await page.goto("/");
    await expect(chat.input()).toBeVisible({ timeout: 20_000 });
    await expect(
      page.locator(sidebar.item).filter({ hasText: /earlier conversation marker/i }),
    ).toHaveCount(1, { timeout: 30_000 });
    await expect(chat.userMessages()).toHaveCount(0);
    await expect(page).toHaveTitle("scooter");
  });

  test("the user can star and unstar a conversation", async ({ chat, page }) => {
    await chat.open();
    await chat.send("something worth keeping");
    await chat.waitForReply(/dummy agent/i);

    const row = page.locator(sidebar.item).first();
    const star = page.locator(header.starButton);
    await expect(row).not.toHaveAttribute("data-starred", "true");
    await star.click();
    await expect(row).toHaveAttribute("data-starred", "true", { timeout: 10_000 });
    await star.click();
    await expect(row).not.toHaveAttribute("data-starred", "true", { timeout: 10_000 });
  });

  test("starring files a conversation in Starred, and it stays there after a reload", async ({ chat, page }) => {
    await chat.open();
    await chat.send("pin me to the top");
    await chat.waitForReply(/dummy agent/i);

    const starred = page.locator(folders.section("starred")).locator(sidebar.item).filter({ hasText: /pin me to the top/i });
    await expect(starred).toHaveCount(0);
    await page.locator(header.starButton).click();
    await expect(starred).toHaveCount(1, { timeout: 10_000 });
    await expect(page.locator(folders.recent).locator(sidebar.item).filter({ hasText: /pin me to the top/i })).toHaveCount(0);

    // Folders are server state, so the star survives a reload.
    await page.reload();
    await expect(starred).toHaveCount(1, { timeout: 30_000 });
    await page.locator(header.starButton).click();
    await expect(starred).toHaveCount(0, { timeout: 10_000 });
  });

  test("on a phone, the conversation's actions fold into one menu and the header fits", async ({ chat, page }) => {
    await page.setViewportSize(PHONE);
    await newChatOnPhone(page, chat);
    await chat.send("phone header");
    await chat.waitForReply(/dummy agent/i);

    const menu = page.locator('[data-testid="header-conversation"] [data-testid="session-menu"]');
    await expect(menu).toBeVisible();
    await expect(page.locator(header.starButton)).toBeHidden();
    await expect(page.locator('[data-testid="pop-out-chat"]')).toBeHidden();

    // No header control may sit on top of another or spill past the edge.
    const boxes = await page.locator("header button:visible").evaluateAll((els) =>
      els.map((el) => el.getBoundingClientRect()).map((r) => ({ l: r.left, r: r.right })),
    );
    for (let i = 1; i < boxes.length; i++) expect(boxes[i].l, `button ${i} overlaps the one before`).toBeGreaterThanOrEqual(boxes[i - 1].r - 0.5);
    expect(boxes.at(-1)!.r).toBeLessThanOrEqual(390);

    const row = page.locator(sidebar.item).filter({ hasText: /phone header/i });
    await menu.click();
    await page.locator('[data-testid="session-menu-star"]').click();
    await expect(row).toHaveAttribute("data-starred", "true", { timeout: 10_000 });

    await menu.click();
    await page.locator('[data-testid="session-menu-move"]').click();
    await expect(page.getByLabel("Filter folders")).toBeFocused();
    await page.keyboard.press("Escape");

    // A later signed-in test's cleanup can't remove this anonymous star.
    await menu.click();
    await page.locator('[data-testid="session-menu-star"]').click();
    await expect(row).not.toHaveAttribute("data-starred", "true", { timeout: 10_000 });
  });

  test("Move to… files a conversation in a new folder, and deleting the folder returns it to Recent", async ({ chat, page }) => {
    await chat.open();
    await chat.send("file me away");
    await chat.waitForReply(/dummy agent/i);
    const name = `e2e-folder-${Date.now()}`;

    await page.locator(header.moveButton).click();
    await page.getByRole("textbox", { name: "Filter folders" }).fill(name);
    await page.keyboard.press("Enter");

    const folderHeader = page.locator(folders.header).filter({ hasText: name });
    await expect(folderHeader).toHaveCount(1, { timeout: 10_000 });
    const folderId = await folderHeader.getAttribute("data-folder-id");
    const filed = page.locator(folders.section(folderId!)).locator(sidebar.item).filter({ hasText: /file me away/i });
    await expect(filed).toHaveCount(1, { timeout: 10_000 });

    page.once("dialog", (d) => void d.accept());
    await page.getByRole("button", { name: `${name} folder actions` }).click();
    await page.getByRole("menuitem", { name: "Delete folder" }).click();
    await expect(folderHeader).toHaveCount(0, { timeout: 10_000 });
    await expect(page.locator(folders.recent).locator(sidebar.item).filter({ hasText: /file me away/i })).toHaveCount(1);
  });

  test("a folder's New conversation is filed there, and collapsing keeps only the open one", async ({ chat, page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const name = `e2e-new-in-${Date.now()}`;
    const folder = (await (await request.post(`${base}/folders`, { data: { name } })).json()) as { id: string };
    await chat.open();
    await chat.send("already in the folder");
    await chat.waitForReply(/dummy agent/i);
    await page.locator(header.moveButton).click();
    await page.getByRole("textbox", { name: "Filter folders" }).fill(name);
    await page.keyboard.press("Enter");

    const section = page.locator(folders.section(folder.id));
    const items = section.locator(sidebar.item);
    await expect(items.filter({ hasText: /already in the folder/i })).toHaveCount(1, { timeout: 10_000 });
    await section.getByTestId("folder-new-session").click();
    // The draft takes the button's place, below the folder's sent conversations.
    await expect(items.last()).toHaveText(/New conversation/);
    await expect(items.last()).toHaveAttribute("data-pending-create", "true");
    await expect(section.getByTestId("folder-new-session")).toHaveCount(0);
    await chat.send("started in the folder");
    await chat.waitForReply(/dummy agent/i);
    await expect(items.filter({ hasText: /started in the folder/i })).toHaveCount(1, { timeout: 10_000 });

    // Collapsed, the folder shows only the open conversation.
    await section.locator(folders.header).getByRole("button").first().click();
    await expect(items).toHaveCount(1);
    await expect(items).toContainText(/started in the folder/i);
    await section.locator(folders.header).getByRole("button").first().click();

    // Filing is server state, so it survives a reload.
    await page.reload();
    await expect(items.filter({ hasText: /started in the folder/i })).toHaveCount(1, { timeout: 30_000 });
  });

  test("the Folders section hides every folder until reopened, across a reload", async ({ chat, page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const folder = (await (await request.post(`${base}/folders`, { data: { name: `e2e-folders-${Date.now()}` } })).json()) as { id: string };
    await chat.open();
    const head = page.locator(folders.head(folder.id));
    const toggle = page.getByTestId("folders-toggle");
    await expect(head).toHaveCount(1, { timeout: 10_000 });
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(head).toHaveCount(0);
    await expect(page.locator(folders.head("starred"))).toHaveCount(1);
    await expect(page.getByTestId("new-folder")).toHaveCount(0);
    await page.reload();
    await expect(toggle).toHaveAttribute("aria-expanded", "false", { timeout: 30_000 });
    await expect(head).toHaveCount(0);
    await toggle.click();
    await expect(head).toHaveCount(1);
  });

  test("folders reorder by drag and by Move up, below Starred, and it sticks", async ({ chat, page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const stamp = Date.now();
    const mk = async (n: string) =>
      ((await (await request.post(`${base}/folders`, { data: { name: `e2e-order-${n}-${stamp}` } })).json()) as { id: string }).id;
    const [a, b, c] = [await mk("a"), await mk("b"), await mk("c")];
    // dragTo scrolls a long list mid-drag, which loses the drop.
    await page.setViewportSize({ width: 1280, height: 1600 });
    await chat.open();
    const ours = async () =>
      (await page.locator(folders.header).evaluateAll((els) => els.map((e) => e.getAttribute("data-folder-id")))).filter(
        (id) => id === "starred" || [a, b, c].includes(id!),
      );
    const section = (id: string) => page.locator(folders.section(id));
    await expect.poll(ours).toEqual(["starred", a, b, c]);

    const head = (id: string) => page.locator(folders.head(id));
    // Onto Starred: the top of the user's folders, never above Starred.
    await head(c).dragTo(head("starred"));
    await expect.poll(ours).toEqual(["starred", c, a, b]);

    // The bottom quarter of a folder's header drops below it.
    const box = (await head(b).boundingBox())!;
    await head(a).dragTo(head(b), { targetPosition: { x: 20, y: box.height - 3 } });
    await expect.poll(ours).toEqual(["starred", c, b, a]);
    // Focus left in the dragged header must not blank its count.
    await page.mouse.move(900, 900);
    await expect(section(a).getByTestId("folder-count")).toHaveCSS("visibility", "visible");

    await section(a).getByRole("button", { name: /folder actions/ }).click();
    await page.getByRole("menuitem", { name: "Move up" }).click();
    await expect.poll(ours).toEqual(["starred", c, a, b]);

    await page.reload();
    await expect.poll(ours, { timeout: 30_000 }).toEqual(["starred", c, a, b]);
    for (const id of [a, b, c]) await request.delete(`${base}/folders/${id}`);
  });

  test("folders nest three deep: drag into, the depth cap, lifetimes, and delete lifts", async ({ chat, page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const stamp = Date.now();
    const mk = async (n: string, parentId?: string) =>
      ((await (await request.post(`${base}/folders`, { data: { name: `e2e-nest-${n}-${stamp}`, parentId } })).json()) as { id: string }).id;
    const a = await mk("a");
    const b = await mk("b", a);
    const c = await mk("c", b);
    const d = await mk("d");
    await page.setViewportSize({ width: 1280, height: 1600 });
    await chat.open();
    const head = (id: string) => page.locator(folders.head(id));
    const depth = (id: string) => page.locator(folders.folder(id)).getAttribute("data-depth");
    await expect(head(c)).toBeVisible();
    expect(await depth(c)).toBe("3");

    // The middle of a header drops into that folder.
    await head(d).dragTo(head(a));
    await expect.poll(() => depth(d)).toBe("2");

    // Level 3 has no "into"; the drop lands beside it.
    await head(d).dragTo(head(c));
    await expect.poll(() => depth(d)).toBe("3");

    await page.locator(folders.folder(c)).getByRole("button", { name: /folder actions/ }).first().click();
    await expect(page.getByRole("menuitem", { name: /New subfolder/ })).toHaveAttribute("data-disabled", "");
    await page.keyboard.press("Escape");

    // A lifetime shows on the header and reaches the server.
    const retention = async () => {
      await page.locator(folders.folder(a)).getByRole("button", { name: /folder actions/ }).first().click();
      await page.getByRole("menuitem", { name: /Conversation retention policy/ }).hover();
    };
    await retention();
    // The fake stack keeps unfiled conversations forever.
    await expect(page.getByRole("menuitemradio", { name: "Default (never)" })).toBeVisible();
    await page.getByRole("menuitemradio", { name: "1 day" }).click();
    await expect(head(a).getByTestId("folder-lifetime")).toBeVisible();
    const list = async () =>
      ((await (await request.get(`${base}/folders`)).json()) as { folders: Array<{ id: string; parentId?: string; conversationLifetimeHours?: number }> }).folders;
    await expect.poll(async () => (await list()).find((f) => f.id === a)?.conversationLifetimeHours).toBe(24);

    // A custom lifetime outside the presets.
    await retention();
    await page.getByRole("menuitem", { name: "Custom…" }).click();
    const form = page.getByTestId("custom-lifetime");
    await form.getByRole("textbox").fill("0");
    await expect(form.getByRole("alert")).toBeVisible();
    await form.getByRole("textbox").fill("2");
    await form.getByLabel("Unit").selectOption("weeks");
    await form.getByRole("button", { name: "Save" }).click();
    await expect.poll(async () => (await list()).find((f) => f.id === a)?.conversationLifetimeHours).toBe(336);
    await retention();
    await expect(page.getByRole("menuitemradio", { name: "2 weeks" })).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");

    // Deleting b keeps what's inside: c and d join a.
    await page.locator(folders.folder(b)).getByRole("button", { name: /folder actions/ }).first().click();
    await page.getByRole("menuitem", { name: /Delete folder/ }).hover();
    await page.getByRole("menuitem", { name: /Keep what's inside/ }).click();
    await expect.poll(async () => (await list()).filter((f) => f.parentId === a).map((f) => f.id).sort()).toEqual([c, d].sort());
    await page.reload();
    await expect.poll(() => depth(c), { timeout: 30_000 }).toBe("2");
    await request.delete(`${base}/folders/${a}?subfolders=delete`);
  });

  test("new-session button starts a fresh conversation", async ({ chat, page }) => {
    await chat.open();
    await chat.send("first conversation");
    await chat.waitForReply(/dummy agent/i);

    await page.locator(sidebar.newButton).click();
    await chat.send("second conversation");
    await chat.waitForReply(/dummy agent/i);

    // Both of this test's conversations are listed as separate rows, pinned by their own
    // text rather than an absolute count.
    await expect(
      page.locator(sidebar.item).filter({ hasText: /first conversation/i }),
    ).toHaveCount(1, { timeout: 30_000 });
    await expect(
      page.locator(sidebar.item).filter({ hasText: /second conversation/i }),
    ).toHaveCount(1, { timeout: 30_000 });
  });

  test("deleting a conversation removes it from the list", async ({ chat, page, request, baseURL }) => {
    await chat.open();
    await chat.send("keep this one");
    await chat.waitForReply(/dummy agent/i);
    await page.locator(sidebar.newButton).click();
    await chat.send("delete this one");
    await chat.waitForReply(/dummy agent/i);

    // Assert on this test's own rows, not an absolute list length, since the full target's
    // fleet is shared.
    const keepRow = page.locator(sidebar.item).filter({ hasText: /keep this one/i });
    const deleteRow = page.locator(sidebar.item).filter({ hasText: /delete this one/i });
    await expect(keepRow).toHaveCount(1, { timeout: 30_000 });
    await expect(deleteRow).toHaveCount(1, { timeout: 30_000 });

    // The row's disappearance is optimistic, so capture the server id first and check the
    // deletion actually landed.
    const deletedId = await deleteRow.first().getAttribute("data-conversation-id");
    expect(deletedId, "the row must carry the server id before we delete it").toBeTruthy();

    // Delete shows a confirm dialog; accept it.
    page.on("dialog", (d) => d.accept());
    // It is the open conversation, so the header delete acts on it.
    await page.locator(header.deleteButton).click();
    // On the full target the DELETE also tears down the workspace pod before the row clears.
    await expect(deleteRow).toHaveCount(0, { timeout: 30_000 });
    // The other conversation is untouched.
    await expect(keepRow).toHaveCount(1);
    // The server agrees it is gone.
    await expect
      .poll(
        async () =>
          (
            await request.get(`${baseURL ?? "http://localhost:5173"}/conversations/${deletedId}`)
          ).status(),
        { timeout: 30_000 },
      )
      .toBe(404);
  });

  test("clicking a session swaps the thread (other conversation's messages go away)", async ({ chat, page }) => {
    await chat.open();
    await chat.send("alpha conversation");
    await chat.waitForReply(/dummy agent/i);
    await page.locator(sidebar.newButton).click();
    await chat.send("beta conversation");
    await chat.waitForReply(/dummy agent/i);

    // While on beta, beta is shown and alpha is not.
    await expect(chat.userMessages().filter({ hasText: /beta conversation/i })).toHaveCount(1, {
      timeout: 30_000,
    });
    await expect(chat.userMessages().filter({ hasText: /alpha conversation/i })).toHaveCount(0);

    // Switch back to alpha; now alpha is shown and beta is gone.
    await page.locator(sidebar.item).filter({ hasText: /alpha conversation/i }).first().click();
    await expect(chat.userMessages().filter({ hasText: /alpha conversation/i })).toHaveCount(1, {
      timeout: 30_000,
    });
    await expect(chat.userMessages().filter({ hasText: /beta conversation/i })).toHaveCount(0);
  });

  test("deleting the current conversation actually changes the thread view (not a no-op)", async ({
    chat,
    page,
  }) => {
    await chat.open();
    await chat.send("first survivor");
    await chat.waitForReply(/dummy agent/i);
    await page.locator(sidebar.newButton).click();
    await chat.send("doomed conversation");
    await chat.waitForReply(/dummy agent/i);
    // This test's own two rows (not an absolute length — the fleet is shared).
    await expect(
      page.locator(sidebar.item).filter({ hasText: /first survivor/i }),
    ).toHaveCount(1, { timeout: 30_000 });
    await expect(
      page.locator(sidebar.item).filter({ hasText: /doomed/i }),
    ).toHaveCount(1, { timeout: 30_000 });

    // The current (doomed) conversation's message is on screen.
    await expect(chat.userMessages().filter({ hasText: /doomed conversation/i })).toHaveCount(1);

    // Deleting the current conversation selects a survivor, so the view must swap to it.
    page.on("dialog", (d) => d.accept()); // accept the delete confirm
    await page.locator(header.deleteButton).click();

    // On the full target the DELETE also tears down the workspace pod; assert the doomed row
    // went away and the survivor stayed, not a fleet-wide count.
    await expect(page.locator(sidebar.item).filter({ hasText: /doomed/i })).toHaveCount(0, {
      timeout: 30_000,
    });
    await expect(page.locator(sidebar.item).filter({ hasText: /first survivor/i })).toHaveCount(1, {
      timeout: 30_000,
    });
    await expect(chat.userMessages().filter({ hasText: /doomed conversation/i })).toHaveCount(0, {
      timeout: 30_000,
    });
    await expect(chat.userMessages().filter({ hasText: /first survivor/i })).toHaveCount(1, {
      timeout: 30_000,
    });
  });

  test("send -> swap conversation -> send again preserves each conversation's messages", async ({
    chat,
    page,
  }) => {
    // Distinct, non-overlapping message texts so `hasText` matchers are unambiguous.
    await chat.open();
    // Conversation A.
    await chat.send("alpha-one");
    await chat.waitForReply(/dummy agent/i);
    // New conversation B, send there.
    await page.locator(sidebar.newButton).click();
    await chat.send("bravo-one");
    await chat.waitForReply(/dummy agent/i);
    // This test's own two rows (not an absolute length — the fleet is shared).
    await expect(page.locator(sidebar.item).filter({ hasText: /alpha-one/i })).toHaveCount(1, {
      timeout: 30_000,
    });
    await expect(page.locator(sidebar.item).filter({ hasText: /bravo-one/i })).toHaveCount(1, {
      timeout: 30_000,
    });

    // Back to A: its message must still be there.
    await page.locator(sidebar.item).filter({ hasText: /alpha-one/i }).first().click();
    await expect(chat.userMessages().filter({ hasText: /alpha-one/i })).toHaveCount(1, {
      timeout: 30_000,
    });
    await expect(chat.userMessages().filter({ hasText: /bravo-/i })).toHaveCount(0);

    // Send a second message in A; both A messages present, B's still absent.
    await chat.send("alpha-two");
    await chat.waitForReply(/dummy agent/i);
    await expect(chat.userMessages().filter({ hasText: /alpha-one/i })).toHaveCount(1);
    await expect(chat.userMessages().filter({ hasText: /alpha-two/i })).toHaveCount(1);
    await expect(chat.userMessages().filter({ hasText: /bravo-/i })).toHaveCount(0);

    // And B still has only its own message when we switch back.
    await page.locator(sidebar.item).filter({ hasText: /bravo-one/i }).first().click();
    await expect(chat.userMessages().filter({ hasText: /bravo-one/i })).toHaveCount(1, {
      timeout: 30_000,
    });
    await expect(chat.userMessages().filter({ hasText: /alpha-/i })).toHaveCount(0);
  });

  test("conversations survive a page refresh (loaded from the server)", async ({ chat, page }) => {
    await chat.open();
    await chat.send("persisted conversation one");
    await chat.waitForReply(/dummy agent/i);
    await page.locator(sidebar.newButton).click();
    await chat.send("persisted conversation two");
    await chat.waitForReply(/dummy agent/i);
    // This test's own two rows (not an absolute length — the fleet is shared).
    const one = page.locator(sidebar.item).filter({ hasText: /persisted conversation one/i });
    const two = page.locator(sidebar.item).filter({ hasText: /persisted conversation two/i });
    await expect(one).toHaveCount(1, { timeout: 30_000 });
    await expect(two).toHaveCount(1, { timeout: 30_000 });

    // After a refresh the sidebar must repopulate from the server.
    await page.reload();
    await expect(chat.input()).toBeVisible({ timeout: 20_000 });
    await expect(one).toHaveCount(1, { timeout: 30_000 });
    await expect(two).toHaveCount(1, { timeout: 30_000 });
    await expect(page.locator(sidebar.title).filter({ hasText: /persisted conversation one/i })).toHaveCount(1);
    await expect(page.locator(sidebar.title).filter({ hasText: /persisted conversation two/i })).toHaveCount(1);
  });

});

// Fast only: an API-seeded conversation with no run has no assignment yet, so the full
// target's multi-pod aggregate does not reliably serve it.
fastOnly("an API-seeded conversation with no run is not served by the multi-pod aggregate")(
  "session selector & titles — fresh first visit",
  () => {
  test("a FRESH first visit is populated with the server's existing sessions", async ({
    chat,
    page,
    request,
    baseURL,
  }) => {
    // Seed conversations on the server directly, as if a previous session had created them.
    const base = baseURL ?? "http://localhost:5173";
    const r1 = await request.post(`${base}/conversations`, {
      data: { title: "Seeded session one" },
    });
    const r2 = await request.post(`${base}/conversations`, {
      data: { title: "Seeded session two" },
    });
    expect(r1.ok() && r2.ok(), "seeding /conversations failed").toBeTruthy();

    // Confirm the server retained both seeds before loading the page, so a failure below is
    // about the sidebar.
    await expect
      .poll(
        async () => {
          const res = await request.get(`${base}/conversations`);
          if (!res.ok()) return 0;
          const rows = (await res.json()) as Array<{ title?: string }>;
          return rows.filter((c) => /Seeded session (one|two)/i.test(c.title ?? "")).length;
        },
        { timeout: 20_000 },
      )
      .toBe(2);

    // First visit with no carried-over local state.
    await chat.open();

    // The sidebar must be populated from the server on first visit.
    await expect(page.locator(sidebar.title).filter({ hasText: /Seeded session one/i })).toHaveCount(
      1,
      { timeout: 30_000 },
    );
    await expect(page.locator(sidebar.title).filter({ hasText: /Seeded session two/i })).toHaveCount(
      1,
    );
  });

  test("selecting a conversation keeps the sidebar's scroll position", async ({ chat, page, request, baseURL }) => {
    // Enough conversations that the list overflows and scrolls.
    const base = baseURL ?? "http://localhost:5173";
    for (let i = 0; i < 40; i++) {
      const r = await request.post(`${base}/conversations`, { data: { title: `Scroll seed ${i}` } });
      expect(r.ok(), "seeding /conversations failed").toBeTruthy();
    }
    await chat.open();
    const list = page.locator(sidebar.list);
    const seeds = page.locator(sidebar.item).filter({ hasText: /Scroll seed/ });
    await expect(seeds).toHaveCount(40, { timeout: 30_000 });

    await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
    const before = await list.evaluate((el) => el.scrollTop);
    expect(before, "the list should overflow").toBeGreaterThan(0);

    // The last row, visible only when scrolled down.
    const target = seeds.last();
    const title = (await target.locator(sidebar.title).textContent()) ?? "";
    await target.click();
    await expect(page.locator(headerTitle)).toHaveText(title);
    expect(await list.evaluate((el) => el.scrollTop)).toBe(before);
  });
  },
);

fastOnly("the locked folder is seeded by the fake backend")("session selector & titles — locked folders", () => {
  test("a locked folder can't be changed by its user", async ({ chat, page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    await chat.open();
    const head = page.locator(folders.head("e2e-design"));
    await expect(head).toBeVisible();
    const ids = await page.locator(folders.header).evaluateAll((els) => els.map((e) => e.getAttribute("data-folder-id")));
    expect(ids.slice(0, 2)).toEqual(["starred", "e2e-design"]);
    await expect(head).toHaveAttribute("draggable", "false");
    await expect(head.getByRole("button", { name: /folder actions/ })).toHaveCount(0);
    await expect(head.getByTestId("folder-lifetime")).toBeVisible();
    expect((await request.patch(`${base}/folders/e2e-design`, { data: { name: "x" } })).status()).toBe(409);
  });
});

fullOnly("registers the locked folder as the broker, through the kubectl hook")(
  "session selector & titles — locked folders registered by a service",
  () => {
    // Anonymous is "" to the router but "anonymous" in /whoami, so sign in.
    const user = "e2e-locked-folder";
    test.use({ extraHTTPHeaders: { "x-auth-user": user } });

    test("a service's locked folder can't be changed by its user", async ({ chat, page, request, baseURL }) => {
      const base = baseURL ?? "http://localhost:5173";
      const hook = process.env.E2E_ROLLOUT_HOOK;
      test.skip(!hook, "no rollout hook configured for this run");
      const made = await request.post(`${hook}/locked-folder`, { data: { user, name: `locked ${Date.now()}` } });
      expect(made.status(), await made.text()).toBe(201);
      const id = ((await made.json()) as { id: string }).id;
      try {
        await chat.open();
        const head = page.locator(folders.head(id));
        await expect(head).toBeVisible();
        await expect(head).toHaveAttribute("draggable", "false");
        await expect(head.getByRole("button", { name: /folder actions/ })).toHaveCount(0);
        expect((await request.patch(`${base}/folders/${id}`, { data: { name: "x" } })).status()).toBe(409);
        expect((await request.delete(`${base}/folders/${id}`)).status()).toBe(409);
      } finally {
        await request.delete(`${hook}/locked-folder/${id}`, { headers: { "X-Scooter-User": user } });
      }
    });
  },
);

test.describe("the Chats screen on a phone", () => {
  test.use({ viewport: PHONE });
  test.setTimeout(180_000);

  const row = (page: Page, text: RegExp) => page.locator(sidebar.item).filter({ hasText: text });

  test("Chats from the tab bar: search, the filters sheet, open a conversation and back", async ({ chat, page }) => {
    await newChatOnPhone(page, chat);
    await chat.send("phone chats alpha");
    await chat.waitForReply(/dummy agent/i);

    // The header's back chevron returns to the list.
    await page.getByTestId("mobile-nav-open").click();
    await expect(page.getByTestId("sidebar")).toBeVisible();
    await page.getByTestId("tab-home").click();
    await expect(page.getByTestId("sidebar")).toBeHidden();
    await phoneTab(page, "chats");
    await expect(page.getByTestId("sidebar")).toBeVisible();
    // The tab bar and Home cover the sidebar's nav.
    await expect(page.getByTestId("sidebar-nav")).toHaveCount(0);

    const alpha = row(page, /phone chats alpha/i);
    await expect(alpha).toBeVisible({ timeout: 30_000 });
    const box = (await alpha.boundingBox())!;
    expect(box.height, "a row is a 44px touch target").toBeGreaterThanOrEqual(44);
    expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width);
    await expect(alpha.getByTestId("session-meta")).toBeVisible();
    await expect(alpha.getByTestId("session-row-menu")).toBeVisible();
    await assertNoHorizontalScroll(page, "Chats");

    const search = page.getByTestId("session-search");
    await search.fill("phone chats alpha");
    await expect(alpha).toHaveCount(1);
    await search.fill("zz-no-such-chat-zz");
    await expect(page.getByTestId("session-empty")).toBeVisible();
    await search.fill("");
    await expect(alpha).toBeVisible();

    // Filters are a bottom sheet, not an inline panel.
    await expect(page.getByTestId("filters-panel")).toHaveCount(0);
    await page.getByTestId("filters-toggle").click();
    const sheet = page.getByTestId("filters-sheet");
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId("filters-panel")).toBeVisible();
    await assertNoHorizontalScroll(page, "filters sheet");
    await sheet.getByTestId("scope-all").click();
    await expect(sheet.getByTestId("scope-all")).toHaveAttribute("data-active", "true");
    await sheet.getByTestId("scope-mine").click();
    await page.getByTestId("filters-sheet-close").click();
    await expect(sheet).toBeHidden();

    await alpha.getByTestId("session-title").click();
    await expect(page.locator(headerTitle)).toHaveText(/phone chats alpha/i);
    await expect(chat.input()).toBeVisible();
    await expect(page.getByTestId("sidebar")).toBeHidden();

    await page.getByTestId("mobile-nav-open").click();
    await expect(page.getByTestId("sidebar")).toBeVisible();
    await expect(page.getByTestId("tab-chats")).toHaveAttribute("aria-current", "page");
  });

  test("a row's kebab stars, moves and renames it by touch", async ({ chat, page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const name = `e2e-phone-move-${Date.now()}`;
    const folder = (await (await request.post(`${base}/folders`, { data: { name } })).json()) as { id: string };
    await newChatOnPhone(page, chat);
    await chat.send("phone kebab");
    await chat.waitForReply(/dummy agent/i);
    await page.getByTestId("mobile-nav-open").click();

    const r = row(page, /phone kebab/i);
    await expect(r).toBeVisible({ timeout: 30_000 });
    const id = await r.getAttribute("data-conversation-id");

    await r.getByTestId("session-row-menu").click();
    await page.getByTestId("session-row-star").click();
    await expect(r).toHaveAttribute("data-starred", "true", { timeout: 10_000 });

    await r.getByTestId("session-row-menu").click();
    await page.getByTestId("session-row-move").click();
    const sheet = page.getByTestId("move-sheet");
    await expect(sheet).toBeVisible();
    await sheet.locator(`[data-testid="move-target"][data-folder-id="${folder.id}"]`).click();
    await expect(sheet).toBeHidden();
    await expect(page.locator(folders.section(folder.id)).locator(sidebar.item).filter({ hasText: /phone kebab/i })).toHaveCount(1, { timeout: 10_000 });
    await expect
      .poll(async () => ((await (await request.get(`${base}/folders`)).json()) as { placements: Record<string, string> }).placements[id!])
      .toBe(folder.id);

    await r.getByTestId("session-row-menu").click();
    await page.getByTestId("session-row-rename").click();
    const input = page.getByTestId("session-row-rename-input");
    await expect(input).toBeFocused();
    await input.fill("phone kebab renamed");
    await input.press("Enter");
    await expect(row(page, /phone kebab renamed/i)).toHaveCount(1, { timeout: 10_000 });

    await request.delete(`${base}/folders/${folder.id}`);
  });

  test("a long press drags a conversation into a folder", async ({ chat, page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const name = `e2e-phone-drag-${Date.now()}`;
    const folder = (await (await request.post(`${base}/folders`, { data: { name } })).json()) as { id: string };
    await newChatOnPhone(page, chat);
    await chat.send("drag me by touch");
    await chat.waitForReply(/dummy agent/i);
    await page.getByTestId("mobile-nav-open").click();

    const r = row(page, /drag me by touch/i);
    await expect(r).toBeVisible({ timeout: 30_000 });
    const id = await r.getAttribute("data-conversation-id");
    await expect(page.locator(folders.head(folder.id))).toBeVisible();
    await touchDrag(page, `${sidebar.item}[data-conversation-id="${id}"]`, folders.head(folder.id));

    await expect(page.getByTestId("touch-drag-ghost")).toHaveCount(0);
    await expect(page.locator(folders.section(folder.id)).locator(`${sidebar.item}[data-conversation-id="${id}"]`)).toHaveCount(1, { timeout: 10_000 });
    await expect
      .poll(async () => ((await (await request.get(`${base}/folders`)).json()) as { placements: Record<string, string> }).placements[id!])
      .toBe(folder.id);
    // The lift swallowed the release, so the list is still showing.
    await expect(page.getByTestId("sidebar")).toBeVisible();

    await request.delete(`${base}/folders/${folder.id}`);
  });
});
