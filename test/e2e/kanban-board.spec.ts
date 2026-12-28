// contribs: kanban
/**
 * Tier 3 E2E for contrib views, through kanban's /boards: a board made on /boards shows
 * its conversations as cards in its stages, a move files the conversation in the stage's
 * folder and is told to that conversation, a card opens its chat beside the board, and the
 * user edits the board's stages. The manifest and kanban's broker routes are stubbed, since
 * the fast stack has no broker; the stub makes the board and stage folders through the
 * router as the user, so they aren't locked here. The view is the kanban contrib's real module.
 */

import { type APIRequestContext, type Page } from "@playwright/test";
import { assertNoHorizontalScroll, expect, fillStable, PHONE, shot, test } from "./fixtures.js";
import { fastOnly } from "./target.js";

const STAGES = ["Design", "In progress", "Review", "Done"];

interface Stage {
  id: string;
  label: string;
  position: number;
}

interface Tag {
  id: string;
  name: string;
  color: string;
  position: number;
}

interface Skill {
  id: string;
  name: string;
  body: string;
  position: number;
}

interface Gate {
  id: string;
  stage: string;
  direction: "leave" | "enter";
  kind: "approval" | "prompt";
  name: string;
  position: number;
  prompt: string;
  skill: string;
  added_by?: string;
}

// Board folders this file made, deleted after each test so the sidebar stays short.
const madeBoards: string[] = [];

/** Kanban's broker half, in memory: the boards and stages (as router folders), card state, every PUT. */
async function serveKanban(page: Page, request: APIRequestContext, base: string) {
  const boards: Array<{ folder: string; stages: Stage[]; tags: Tag[]; skills: Skill[]; gates: Gate[] }> = [];
  const cardTags: Record<string, string[]> = {};
  const cards: Record<string, { column: string; position: number; note: string; updated_by: string; updated_at: string }> = {};
  const puts: Array<{ id: string; body: { column: string } }> = [];
  const blockers: Record<string, string[]> = {};
  const details: Record<string, { description: string; priority: string }> = {};
  // Approval gates each card's agent asked the user for.
  const awaiting: Record<string, string[]> = {};
  // Every board save and card-tag PUT, to count the requests.
  const saves: unknown[] = [];
  const tagPuts: Array<{ tags: string[]; create?: string[] }> = [];
  const related = (ids: string[]) => ids.map((b) => ({ id: b, title: b, stage: "Design", done: false }));
  // One card as the board reads it.
  const cardView = (id: string) => ({
    card: cards[id] ? { conversation_id: id, ...cards[id] } : null,
    blockers: related(blockers[id] ?? []),
    tags: cardTags[id] ?? [],
    priority: details[id]?.priority ?? "none",
    awaiting: awaiting[id] ?? [],
  });
  // The conversation ids of each board read.
  const reads: string[][] = [];
  // Conversations whose card was read on its own.
  const cardReads: string[] = [];
  const folder = async (name: string, parentId?: string) =>
    ((await (await request.post(`${base}/folders`, { data: { name, parentId } })).json()) as { id: string }).id;
  const board = async (name: string, labels: readonly string[] = STAGES) => {
    const made = { folder: await folder(name), stages: [] as Stage[], tags: [] as Tag[], skills: [] as Skill[], gates: [] as Gate[] };
    for (const [i, label] of labels.entries()) made.stages.push({ id: await folder(label, made.folder), label, position: i + 1 });
    boards.push(made);
    madeBoards.push(made.folder);
    return made;
  };
  await page.route("**/contrib/manifest.json", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        views: { boards: { contrib: "kanban", label: "Boards", order: 100, entry: "kanban/ui/Boards.tsx" } },
      }),
    }),
  );
  await page.route(/\/contrib-api\/kanban\/boards(\/[^/?]+)?$/, async (route) => {
    const id = /\/boards(?:\/([^/?]+))?$/.exec(route.request().url())![1];
    const method = route.request().method();
    const body = (route.request().postDataJSON() as { name?: string } | null) ?? {};
    const row = boards.find((b) => b.folder === id);
    let made: string | undefined;
    if (!id && method === "POST") made = (await board(body.name ?? "")).folder;
    if (row && method === "PATCH") await request.patch(`${base}/folders/${id}`, { data: { name: body.name } });
    if (row && method === "DELETE") {
      await request.delete(`${base}/folders/${id}?subfolders=delete`);
      boards.splice(boards.indexOf(row), 1);
    }
    if (row && method === "PUT") {
      // One save: the board's stages, tags and skills, as wanted.
      const want = route.request().postDataJSON() as {
        stages: Array<{ id?: string; name: string }>;
        tags: Array<{ id?: string; name: string; color: string }>;
        skills?: Array<{ id?: string; name: string; body: string }>;
        gates?: Array<Partial<Gate> & { stage: string; direction: Gate["direction"]; kind: Gate["kind"]; name: string }>;
      };
      saves.push(want);
      const keep = new Set(want.stages.map((x) => x.id));
      for (const old of row.stages.filter((x) => !keep.has(x.id))) await request.delete(`${base}/folders/${old.id}`);
      const stages: Stage[] = [];
      for (const [i, x] of want.stages.entries()) {
        const sid = x.id ?? (await folder(x.name, row.folder));
        await request.patch(`${base}/folders/${sid}`, { data: { name: x.name, position: i + 1 } });
        stages.push({ id: sid, label: x.name, position: i + 1 });
      }
      const tags = want.tags.map((t, i) => ({ id: t.id ?? `tag-${Date.now()}-${i}`, name: t.name, color: t.color, position: i + 1 }));
      const ids = new Set(tags.map((t) => t.id));
      for (const k of Object.keys(cardTags)) cardTags[k] = cardTags[k].filter((x) => ids.has(x));
      const skills = want.skills
        ? want.skills.map((k, i) => ({ id: k.id ?? `skill-${Date.now()}-${i}`, name: k.name, body: k.body, position: i + 1 }))
        : row.skills;
      const gates = want.gates
        ? want.gates.map((g, i) => ({
            prompt: "", skill: "", ...g, id: g.id ?? `gate-${Date.now()}-${i}`, position: i + 1,
          }))
        : row.gates;
      Object.assign(row, { stages, tags, skills, gates });
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ board: row }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ boards, folder: made }) });
  });
  await page.route(/\/conversations\/([^/]+)\/contrib-api\/kanban\/card\/tags$/, async (route) => {
    const id = /\/conversations\/([^/]+)\//.exec(route.request().url())![1];
    const body = route.request().postDataJSON() as { tags: string[]; board: string; create?: string[] };
    tagPuts.push(body);
    const row = boards.find((b) => b.folder === body.board)!;
    const created = (body.create ?? []).map((name, i) => ({ id: `tag-${Date.now()}-${i}`, name, color: "gray", position: row.tags.length + i + 1 }));
    row.tags.push(...created);
    cardTags[id] = [...body.tags, ...created.map((t) => t.id)];
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ tags: cardTags[id], created }) });
  });
  await page.route(/\/conversations\/([^/]+)\/contrib-api\/kanban\/card$/, async (route) => {
    const id = /\/conversations\/([^/]+)\//.exec(route.request().url())![1];
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as { column: string; position: number };
      puts.push({ id, body });
      cards[id] = { note: cards[id]?.note ?? "", ...body, updated_by: "user", updated_at: new Date().toISOString() };
    } else {
      cardReads.push(id);
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(cardView(id)) });
  });
  await page.route(/\/contrib-api\/kanban\/boards\/([^/?]+)\/cards$/, async (route) => {
    const row = boards.find((b) => b.folder === /\/boards\/([^/?]+)\/cards$/.exec(route.request().url())![1]);
    const on = new Set([row?.folder, ...(row?.stages ?? []).map((s) => s.id)]);
    const { placements } = (await (await request.get(`${base}/folders`)).json()) as { placements: Record<string, string> };
    const asked = (route.request().postDataJSON() as { conversations: string[] }).conversations;
    const ids = asked.filter((id) => on.has(placements[id]));
    reads.push(ids);
    const body = { cards: Object.fromEntries(ids.map((id) => [id, cardView(id)])) };
    await route.fulfill({ status: row ? 200 : 404, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.route(/\/conversations\/([^/]+)\/contrib-api\/kanban\/card\/blockers$/, async (route) => {
    const id = /\/conversations\/([^/]+)\//.exec(route.request().url())![1];
    blockers[id] = (route.request().postDataJSON() as { blocked_by: string[] }).blocked_by;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ blockers: related(blockers[id]) }) });
  });
  await page.route(/\/conversations\/([^/]+)\/contrib-api\/kanban\/details$/, async (route) => {
    const id = /\/conversations\/([^/]+)\//.exec(route.request().url())![1];
    const row = (details[id] ??= { description: "", priority: "none" });
    if (route.request().method() === "PATCH") Object.assign(row, route.request().postDataJSON());
    const blocking = Object.keys(blockers).filter((k) => blockers[k].includes(id));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ...row, updated_by: "user", updated_at: "", blocked_by: related(blockers[id] ?? []), blocking: related(blocking) }),
    });
  });
  return { boards, cards, cardTags, puts, board, blockers, details, awaiting, saves, tagPuts, reads, cardReads };
}

const threadId = (page: Page) => new URL(page.url()).searchParams.get("thread");

/** The folder a conversation is filed in, as the router has it. */
async function filedIn(request: APIRequestContext, base: string, id: string) {
  return ((await (await request.get(`${base}/folders`)).json()) as { placements: Record<string, string> }).placements[id];
}

/** Real touch input through CDP, so the browser's own pan handling is in play. */
async function touchInput(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  return (type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", x = 0, y = 0) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" || type === "touchCancel" ? [] : [{ x, y, id: 1 }] });
}

const lane = (page: Page, id: string) => page.locator(`[data-testid="kanban-lane"][data-column="${id}"]`);

fastOnly("the kanban broker routes are stubbed in the browser")("kanban /boards view", () => {
  test.afterEach(async ({ request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    for (const id of madeBoards.splice(0)) await request.delete(`${base}/folders/${id}?subfolders=delete`);
  });

  test("a board made on /boards shows its cards, a move files the conversation in the stage and is told to the agent, and a card opens its chat beside it", async ({
    chat,
    page,
    request,
    baseURL,
  }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const name = `e2e-board-${Date.now()}`;

    await chat.open();
    await chat.send("build the kanban board");
    await chat.waitForReply(/dummy agent/i);
    await expect.poll(() => threadId(page)).not.toBeNull();
    const id = threadId(page)!;

    // The sidebar's link opens /boards, where a new board is made.
    await page.getByTestId("nav-view-boards").click();
    await page.waitForURL((u) => u.pathname === "/boards");
    await page.getByTestId("kanban-new-board-name").fill(name);
    await page.getByTestId("kanban-new-board").click();
    await expect.poll(() => kanban.boards.length).toBe(1);
    const [board] = kanban.boards;
    const [design, inProgress] = board.stages;
    kanban.cards[id] = { column: design.id, position: 0, note: "Drafting the design doc", updated_by: "agent", updated_at: new Date().toISOString() };
    await page.waitForURL((u) => u.pathname === `/boards/${board.folder}`);
    await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 20_000 });
    expect((await request.put(`${base}/conversations/${id}/folder`, { data: { folderId: design.id } })).ok()).toBeTruthy();

    const card = page.locator(`[data-testid="kanban-card"][data-conversation-id="${id}"]`);
    await expect(lane(page, design.id).locator(card)).toHaveCount(1, { timeout: 20_000 });
    await expect(card.getByTestId("kanban-card-note")).toHaveText("Drafting the design doc");

    // A drag files the conversation and messages it.
    await card.dragTo(lane(page, inProgress.id));
    await expect(lane(page, inProgress.id).locator(card)).toHaveCount(1);
    await expect.poll(() => kanban.puts.map((p) => [p.id, p.body.column])).toEqual([[id, inProgress.id]]);
    await expect.poll(() => filedIn(request, base, id)).toBe(inProgress.id);

    // Opening the card shows its chat beside the board, with the move as a message.
    await card.getByRole("button").first().click();
    const side = page.getByTestId("kanban-chat");
    await expect(side).toBeVisible();
    await expect(page).toHaveURL((u) => u.pathname === `/boards/${board.folder}`);
    await expect(side.getByText(/I moved this card from \*?\*?Design\*?\*? to \*?\*?In progress/i).first()).toBeVisible({
      timeout: 30_000,
    });

    // The URL names the open card, so a reload shows its chat beside the board again.
    await expect.poll(() => threadId(page)).toBe(id);
    await page.reload();
    await expect(side).toBeVisible({ timeout: 20_000 });
    await expect(card).toHaveAttribute("data-open", "true");
    await expect(side.getByText(/I moved this card from/i).first()).toBeVisible({ timeout: 30_000 });

    // Closing the chat drops it from the URL, so a reload leaves it closed.
    await page.getByTestId("kanban-close-chat").click();
    await expect.poll(() => threadId(page)).toBeNull();

    // The card box opens the chat, no Close needed.
    await card.click({ position: { x: 4, y: 4 } });
    await expect(side).toBeVisible();
    await expect(card).toHaveAttribute("data-open", "true");

    // Switching conversations keeps the board's state: the chat stays beside it.
    await page.getByTestId("kanban-new").click();
    await expect(side).toBeVisible();
    await expect(card).not.toHaveAttribute("data-open");
  });

  test("the first stage's New conversation tile starts a conversation filed in it", async ({ chat, page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-tile-${Date.now()}`);
    const design = board.stages[0].id;
    const filedInDesign = async () => {
      const { placements } = (await (await request.get(`${base}/folders`)).json()) as { placements: Record<string, string> };
      return Object.values(placements).filter((f) => f === design).length;
    };

    // An empty board still shows its stages, the first with the tile.
    await page.goto(`/boards/${board.folder}`);
    await expect(page.getByTestId("kanban-lane")).toHaveCount(STAGES.length, { timeout: 20_000 });
    await expect(page.getByTestId("kanban-stage-new")).toHaveCount(1);

    await lane(page, design).getByTestId("kanban-stage-new").click();
    await expect(page.getByTestId("kanban-chat")).toBeVisible();
    await chat.send("started from the tile");
    await chat.waitForReply(/dummy agent/i);
    await expect.poll(filedInDesign, { timeout: 20_000 }).toBe(1);
    await expect(lane(page, design).getByTestId("kanban-card")).toHaveCount(1, { timeout: 20_000 });

    // Editing stages hides the tile.
    await page.getByTestId("kanban-edit-stages").click();
    await expect(page.getByTestId("kanban-stage-new")).toHaveCount(0);
  });

  test("filing a conversation in a stage's folder from outside moves its card", async ({ chat, page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-filed-${Date.now()}`);
    await chat.open();
    await chat.send("filed elsewhere");
    await chat.waitForReply(/dummy agent/i);
    await expect.poll(() => threadId(page)).not.toBeNull();
    const id = threadId(page)!;
    const card = page.locator(`[data-testid="kanban-card"][data-conversation-id="${id}"]`);

    // The board folder itself shows as the first stage.
    await request.put(`${base}/conversations/${id}/folder`, { data: { folderId: board.folder } });
    await page.goto(`/boards/${board.folder}`);
    await expect(lane(page, board.stages[0].id).locator(card)).toHaveCount(1, { timeout: 20_000 });
    await request.put(`${base}/conversations/${id}/folder`, { data: { folderId: board.stages[2].id } });
    await expect(lane(page, board.stages[2].id).locator(card)).toHaveCount(1, { timeout: 20_000 });
  });

  test("the sidebar search narrows the board's cards, and clearing it shows them all", async ({ chat, page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-search-${Date.now()}`);
    const nonce = `n${Date.now().toString(36)}`;
    const ids: string[] = [];
    for (const text of [`apples ${nonce}`, `pears ${nonce}`]) {
      await chat.open();
      await chat.send(text);
      await chat.waitForReply(/dummy agent/i);
      await expect.poll(() => threadId(page)).not.toBeNull();
      ids.push(threadId(page)!);
      await request.put(`${base}/conversations/${threadId(page)}/folder`, { data: { folderId: board.stages[0].id } });
    }
    const [apples, pears] = ids.map((id) => page.locator(`[data-testid="kanban-card"][data-conversation-id="${id}"]`));
    // Light and dark screenshots for the PR, under KANBAN_SHOTS.
    const searchShot = async (name: string) => {
      if (!process.env.KANBAN_SHOTS) return;
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await page.screenshot({ path: `${process.env.KANBAN_SHOTS}/search-${name}-${colorScheme}.png` });
      }
      await page.emulateMedia({ colorScheme: "light" });
    };

    await page.goto(`/boards/${board.folder}`);
    await expect(apples).toHaveCount(1, { timeout: 20_000 });
    await expect(pears).toHaveCount(1);
    await searchShot("none");

    const search = page.getByTestId("session-search");
    await fillStable(search, `apples ${nonce}`);
    await expect(pears).toHaveCount(0);
    await expect(apples).toHaveCount(1);
    await searchShot("match");

    await fillStable(search, `no-such-card-${nonce}`);
    await expect(page.getByTestId("kanban-card")).toHaveCount(0);
    await expect(page.getByTestId("kanban-search-empty")).toBeVisible();
    await searchShot("empty");

    // Edit board shows every card, whatever the search.
    await page.getByTestId("kanban-edit-stages").click();
    await expect(apples).toHaveCount(1);
    await page.getByTestId("kanban-edit-stages").click();

    await fillStable(search, "");
    await expect(apples).toHaveCount(1);
    await expect(pears).toHaveCount(1);
    await expect(page.getByTestId("kanban-search-empty")).toHaveCount(0);
  });

  test("a drop lands where it was dropped, and the lane keeps that order", async ({ chat, page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-order-${Date.now()}`);
    const design = board.stages[0].id;
    const ids: string[] = [];
    for (const text of ["first", "second", "third"]) {
      await chat.open();
      await page.locator('[data-testid="new-session"]').click();
      await chat.send(text);
      await chat.waitForReply(/dummy agent/i);
      await expect.poll(() => threadId(page)).not.toBe(ids.at(-1) ?? null);
      ids.push(threadId(page)!);
      await request.put(`${base}/conversations/${ids.at(-1)}/folder`, { data: { folderId: design } });
    }
    const order = () =>
      lane(page, design)
        .locator('[data-testid="kanban-card"]')
        .evaluateAll((els) => els.map((e) => e.getAttribute("data-conversation-id")));
    const card = (id: string) => page.locator(`[data-testid="kanban-card"][data-conversation-id="${id}"]`);

    // No card has a position yet, so the newest shows first.
    await page.goto(`/boards/${board.folder}`);
    await expect.poll(order, { timeout: 20_000 }).toEqual([ids[2], ids[1], ids[0]]);

    // Dropping the bottom card on the top one puts it above, and a reload keeps that order.
    await card(ids[0]).dragTo(card(ids[2]));
    await expect.poll(order).toEqual([ids[0], ids[2], ids[1]]);
    await expect.poll(() => kanban.puts.length).toBe(3);
    await page.reload();
    await expect.poll(order, { timeout: 20_000 }).toEqual([ids[0], ids[2], ids[1]]);
  });

  test("dragging the card panel's edge resizes it, the width is kept, and a double-click resets it", async ({ page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-resize-${Date.now()}`);
    await page.setViewportSize({ width: 1920, height: 900 });
    await page.goto(`/boards/${board.folder}`);
    await lane(page, board.stages[0].id).getByTestId("kanban-stage-new").click();
    const side = page.getByTestId("kanban-chat");
    await expect(side).toBeVisible();
    const width = async () => (await side.boundingBox())!.width;
    const before = await width();
    if (process.env.KANBAN_SHOTS) await page.screenshot({ path: `${process.env.KANBAN_SHOTS}/resize-before.png` });

    const handle = page.getByTestId("kanban-chat-resize");
    const box = (await handle.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x - 500, box.y + box.height / 2, { steps: 5 });
    await page.mouse.up();
    await expect.poll(width).toBeGreaterThan(before + 450);
    if (process.env.KANBAN_SHOTS) await page.screenshot({ path: `${process.env.KANBAN_SHOTS}/resize-after.png` });

    // It never squeezes the board below a lane's room.
    await page.mouse.move(box.x - 500, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(0, box.y + box.height / 2, { steps: 5 });
    await page.mouse.up();
    await expect.poll(width).toBeLessThanOrEqual(1920 - 280);

    // The arrow keys resize it too, and the width outlives a reload.
    await handle.focus();
    await page.keyboard.press("ArrowRight");
    const kept = await width();
    expect(kept).toBeLessThan(1920 - 280);
    await page.reload();
    await lane(page, board.stages[0].id).getByTestId("kanban-stage-new").click();
    await expect(side).toBeVisible({ timeout: 20_000 });
    await expect.poll(width).toBe(kept);

    await page.getByTestId("kanban-chat-resize").dblclick();
    await expect.poll(width).toBe(before);
  });

  test("the user adds, renames, reorders and deletes a board's stages", async ({ page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-stages-${Date.now()}`);
    const labels = () => page.getByTestId("kanban-lane").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
    const childNames = async () => {
      const { folders } = (await (await request.get(`${base}/folders`)).json()) as {
        folders: Array<{ name: string; parentId?: string; position: number }>;
      };
      return folders.filter((f) => f.parentId === board.folder).sort((a, b) => a.position - b.position).map((f) => f.name);
    };

    await page.goto(`/boards/${board.folder}`);
    await page.getByTestId("kanban-edit-stages").click();
    await expect.poll(labels, { timeout: 20_000 }).toEqual(STAGES);

    await page.getByTestId("kanban-new-stage-name").fill("Backlog");
    await page.getByTestId("kanban-add-stage").getByRole("button", { name: /add stage/i }).click();
    await expect.poll(labels).toEqual([...STAGES, "Backlog"]);

    for (let i = 0; i < STAGES.length; i++) await page.getByRole("button", { name: "Move Backlog left" }).click();
    await expect.poll(labels).toEqual(["Backlog", ...STAGES]);

    page.once("dialog", (d) => void d.accept("QA"));
    await page.getByRole("button", { name: "Rename Review" }).click();
    await expect.poll(labels).toEqual(["Backlog", "Design", "In progress", "QA", "Done"]);

    page.once("dialog", (d) => void d.accept());
    await page.getByRole("button", { name: "Delete Done" }).click();
    await expect.poll(labels).toEqual(["Backlog", "Design", "In progress", "QA"]);

    // Nothing is sent until Save, and then it is one request.
    await expect(page.getByTestId("kanban-unsaved")).toBeVisible();
    expect(kanban.saves).toHaveLength(0);
    expect(await childNames()).toEqual(STAGES);
    await expect(page.getByTestId("kanban-edit-stages")).toHaveText("Save");
    await page.getByTestId("kanban-edit-stages").click();
    await expect(page.getByTestId("kanban-edit-stages")).toHaveText("Edit board");
    expect(kanban.saves).toHaveLength(1);
    await expect.poll(labels).toEqual(["Backlog", "Design", "In progress", "QA"]);

    // Each stage is a folder inside the board's.
    await expect.poll(childNames).toEqual(["Backlog", "Design", "In progress", "QA"]);
  });

  test("Discard drops unsaved board edits, and leaving with some asks first", async ({ page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-unsaved-${Date.now()}`);
    const labels = () => page.getByTestId("kanban-lane").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
    const rename = async (from: string, to: string) => {
      page.once("dialog", (d) => void d.accept(to));
      await page.getByRole("button", { name: `Rename ${from}` }).click();
    };

    await page.goto(`/boards/${board.folder}`);
    await page.getByTestId("kanban-edit-stages").click();
    await expect.poll(labels, { timeout: 20_000 }).toEqual(STAGES);
    await rename("Review", "QA");
    // Discard drops the edit and closes Edit board.
    await page.getByTestId("kanban-discard").click();
    await expect.poll(labels).toEqual(STAGES);
    await expect(page.getByTestId("kanban-unsaved")).toHaveCount(0);
    await expect(page.getByTestId("kanban-edit-stages")).toHaveText("Edit board");

    // Cancel stays on the board with the edit.
    await page.getByTestId("kanban-edit-stages").click();
    await rename("Review", "QA");
    const ask = page.getByTestId("kanban-save-changes");
    await page.getByTestId("kanban-all-boards").click();
    await expect(ask).toBeVisible();
    await ask.getByRole("button", { name: "Cancel" }).click();
    await expect(ask).toHaveCount(0);
    await expect(page.getByTestId("kanban-board")).toBeVisible();
    await expect.poll(labels).toEqual(["Design", "In progress", "QA", "Done"]);

    // Save saves it, then leaves.
    await page.getByTestId("kanban-all-boards").click();
    await ask.getByRole("button", { name: "Save" }).click();
    await expect(page.getByTestId("kanban-board")).toHaveCount(0);
    expect(kanban.saves).toHaveLength(1);
    expect(kanban.boards[0].stages.map((s) => s.label)).toEqual(["Design", "In progress", "QA", "Done"]);
  });

  test("the user makes a board's tags, tags a card by typing, and deleting a tag takes it off", async ({
    chat,
    page,
    request,
    baseURL,
  }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-tags-${Date.now()}`);
    await chat.open();
    await chat.send("tag me");
    await chat.waitForReply(/dummy agent/i);
    await expect.poll(() => threadId(page)).not.toBeNull();
    const id = threadId(page)!;
    await request.put(`${base}/conversations/${id}/folder`, { data: { folderId: board.stages[0].id } });
    const card = page.locator(`[data-testid="kanban-card"][data-conversation-id="${id}"]`);
    const chips = () => card.getByTestId("kanban-card-tags").getByTestId("kanban-tag").allTextContents();

    await page.goto(`/boards/${board.folder}`);
    await expect(card).toHaveCount(1, { timeout: 20_000 });

    await page.getByTestId("kanban-edit-stages").click();
    for (const [i, name] of ["bug", "infra"].entries()) {
      await page.getByTestId("kanban-new-tag-name").fill(name);
      await page.getByTestId("kanban-tags").getByRole("button", { name: /add tag/i }).click();
      await expect(page.getByTestId("kanban-tag-tools")).toHaveCount(i + 1);
    }
    await page.getByTestId("kanban-edit-stages").click();
    await expect.poll(() => kanban.boards[0].tags.map((t) => t.name)).toEqual(["bug", "infra"]);

    const field = card.getByRole("combobox", { name: "Add a tag" });
    const options = () => card.getByRole("option").allTextContents();
    const editing = () => card.getByTestId("kanban-tag-input").getByTestId("kanban-tag").allTextContents();
    await card.hover();
    await card.getByTestId("kanban-edit-card-tags").click();
    await expect(field).toBeFocused();

    // Typing filters; Enter adds, Backspace on empty removes the last.
    await field.fill("inf");
    await expect.poll(options).toEqual(["infra", "Create “inf”"]);
    await field.press("Enter");
    await expect.poll(editing).toEqual(["infra"]);
    await field.press("Backspace");
    await expect.poll(editing).toEqual([]);
    await field.fill("b");
    await card.getByRole("option", { name: "bug" }).click();
    await expect.poll(editing).toEqual(["bug"]);

    // An unknown name offers to create it, shown at once.
    await field.fill("ui");
    await card.getByRole("option", { name: "Create “ui”" }).click();
    await field.fill("inf");
    await field.press("Enter");
    await expect.poll(editing).toEqual(["bug", "ui", "infra"]);
    // × removes a tag.
    await card.getByRole("button", { name: "Remove infra" }).click();
    await expect.poll(editing).toEqual(["bug", "ui"]);

    // Closing sends one request, which also makes "ui".
    expect(kanban.tagPuts).toHaveLength(0);
    await field.press("Escape");
    await expect.poll(chips).toEqual(["bug", "ui"]);
    expect(kanban.tagPuts).toHaveLength(1);
    expect(kanban.tagPuts[0].create).toEqual(["ui"]);
    expect(kanban.boards[0].tags.map((t) => t.name)).toEqual(["bug", "infra", "ui"]);
    await expect.poll(() => kanban.cardTags[id]?.length).toBe(2);

    // The tags survive a reload, from the card route.
    await page.reload();
    await expect.poll(chips, { timeout: 20_000 }).toEqual(["bug", "ui"]);

    await page.getByTestId("kanban-edit-stages").click();
    page.once("dialog", (d) => {
      expect(d.message()).toContain("from 1 card");
      void d.accept();
    });
    await page.getByRole("button", { name: "Delete bug" }).click();
    await expect.poll(chips).toEqual(["ui"]);
    await page.getByTestId("kanban-edit-stages").click();
    await expect.poll(() => kanban.cardTags[id]?.length).toBe(1);
  });

  test("the user writes a board's skills in Edit board, and saves them with the board", async ({ page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-skills-${Date.now()}`);

    await page.goto(`/boards/${board.folder}`);
    await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("kanban-skills")).toHaveCount(0);
    await page.getByTestId("kanban-edit-stages").click();
    const skills = page.getByTestId("kanban-skills");
    for (const [i, [name, body]] of [["Release steps", "Tag, then deploy."], ["Style", "Small PRs."]].entries()) {
      await page.getByTestId("kanban-add-skill").click();
      await skills.getByTestId("kanban-skill-name").nth(i).fill(name);
      await skills.getByTestId("kanban-skill-body").nth(i).fill(body);
    }
    // The name the agent will see it by.
    await expect(skills.getByTestId("kanban-skill").first()).toContainText("board-release-steps");
    await page.getByTestId("kanban-edit-stages").click();
    await expect.poll(() => kanban.boards[0].skills.map((k) => [k.name, k.body])).toEqual([
      ["Release steps", "Tag, then deploy."],
      ["Style", "Small PRs."],
    ]);
    expect(kanban.saves).toHaveLength(1);

    // Deleting one and editing the other is one more save.
    await page.getByTestId("kanban-edit-stages").click();
    await skills.getByRole("button", { name: "Delete Release steps" }).click();
    await skills.getByTestId("kanban-skill-body").first().fill("Small PRs, one change each.");
    await page.getByTestId("kanban-edit-stages").click();
    await expect.poll(() => kanban.boards[0].skills.map((k) => [k.name, k.body])).toEqual([["Style", "Small PRs, one change each."]]);
    expect(kanban.saves).toHaveLength(2);
  });

  test("the user adds a board's gates in Edit board: Add gate, then pick the stage, direction and kind", async ({ page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-gates-${Date.now()}`);
    const [design, inProgress] = board.stages;
    board.skills.push({ id: "sk-release", name: "Release steps", body: "Tag, then deploy.", position: 1 });

    await page.goto(`/boards/${board.folder}`);
    await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("kanban-gates")).toHaveCount(0);
    await page.getByTestId("kanban-edit-stages").click();
    const gates = page.getByTestId("kanban-gates").getByTestId("kanban-gate-edit");
    await page.getByTestId("kanban-add-gate").click();
    // A new gate asks the user's approval to leave the first stage, and is named for it.
    const first = gates.first();
    await expect(first.getByTestId("kanban-gate-name")).toHaveValue("Your approval");
    await expect(first.getByTestId("kanban-gate-stage")).toHaveValue(design.id);
    await first.getByTestId("kanban-gate-stage").selectOption(inProgress.id);
    await first.getByTestId("kanban-gate-direction").selectOption("enter");
    await first.getByTestId("kanban-gate-name").fill("Plan approved");
    await page.getByTestId("kanban-add-gate").click();
    const second = gates.nth(1);
    await second.getByTestId("kanban-gate-kind").selectOption("prompt");
    // The kind took the placeholder name with it.
    await expect(second.getByTestId("kanban-gate-name")).toHaveValue("");
    await second.getByTestId("kanban-gate-name").fill("Unit tests");
    await second.getByTestId("kanban-gate-prompt").fill("Run just test; pass if it exits 0.");
    // A gate can follow one of the board's skills instead.
    await page.getByTestId("kanban-add-gate").click();
    const third = gates.nth(2);
    await third.getByTestId("kanban-gate-kind").selectOption("skill:sk-release");
    await third.getByTestId("kanban-gate-name").fill("Released");
    await page.getByTestId("kanban-edit-stages").click();
    await expect
      .poll(() => kanban.boards[0].gates.map((g) => [g.stage, g.direction, g.kind, g.name, g.prompt, g.skill]))
      .toEqual([
        [inProgress.id, "enter", "approval", "Plan approved", "", ""],
        [design.id, "leave", "prompt", "Unit tests", "Run just test; pass if it exits 0.", ""],
        [design.id, "leave", "prompt", "Released", "", "sk-release"],
      ]);
    expect(kanban.saves).toHaveLength(1);
  });

  test("Edit board marks the gates an agent set with kanban_set_gate", async ({ page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-agent-gates-${Date.now()}`);
    const [design, , review] = board.stages;
    board.skills.push({ id: "sk-dedupe", name: "Upstream dedupe check", body: "Search issues and PRs.", position: 1 });
    board.gates.push(
      { id: "g-user", stage: review.id, direction: "enter", kind: "prompt", name: "Unit tests", position: 1, prompt: "Run just test.", skill: "", added_by: "user" },
      {
        id: "g-agent", stage: design.id, direction: "leave", kind: "prompt", name: "Upstream check", position: 2,
        prompt: "Pass with a note on what you found.", skill: "sk-dedupe", added_by: "agent:conv-1",
      },
    );

    await page.goto(`/boards/${board.folder}`);
    await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 20_000 });
    await page.getByTestId("kanban-edit-stages").click();
    const gates = page.getByTestId("kanban-gates").getByTestId("kanban-gate-edit");
    await expect(gates).toHaveCount(2);
    await expect(gates.nth(0).getByTestId("kanban-gate-by-agent")).toHaveCount(0);
    await expect(gates.nth(1).getByTestId("kanban-gate-by-agent")).toHaveText("set by an agent");
    if (process.env.KANBAN_SHOTS) await page.getByTestId("kanban-gates").screenshot({ path: `${process.env.KANBAN_SHOTS}/agent-gate.png` });
  });

  test("Rename and Delete board change the board's folder", async ({ page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const name = `e2e-board-off-${Date.now()}`;
    const board = await kanban.board(name);

    await page.goto(`/boards/${board.folder}`);
    await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 20_000 });
    page.once("dialog", (d) => void d.accept(`${name}-renamed`));
    await page.getByTestId("kanban-rename-board").click();
    await expect(page.getByTestId("kanban-switch-board").locator("option:checked")).toHaveText(`${name}-renamed`);
    page.once("dialog", (d) => void d.accept());
    await page.getByTestId("kanban-delete-board").click();
    await page.waitForURL((u) => u.pathname === "/boards");
    expect(kanban.boards).toEqual([]);
    const left = (await (await request.get(`${base}/folders`)).json()) as { folders: Array<{ id: string }> };
    const gone = [board.folder, ...board.stages.map((s) => s.id)];
    expect(left.folders.map((f) => f.id).filter((f) => gone.includes(f))).toEqual([]);
  });

  test("on a phone the board header is one row, with its actions in a menu", async ({ page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const name = `e2e-board-phone-${Date.now()}`;
    const board = await kanban.board(name);
    await page.setViewportSize({ width: 390, height: 844 });

    await page.goto(`/boards/${board.folder}`);
    await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 20_000 });
    for (const id of ["kanban-edit-stages", "kanban-rename-board", "kanban-delete-board"]) {
      await expect(page.getByTestId(id)).toBeHidden();
    }
    const rowTop = async (id: string) => (await page.getByTestId(id).boundingBox())?.y;
    const top = await rowTop("kanban-switch-board");
    expect(await rowTop("kanban-new")).toBeCloseTo(top ?? -1, -1);
    expect(await rowTop("kanban-board-menu")).toBeCloseTo(top ?? -1, -1);

    page.once("dialog", (d) => void d.accept(`${name}-renamed`));
    await page.getByTestId("kanban-board-menu").click();
    await page.getByRole("menuitem", { name: "Rename" }).click();
    await expect(page.getByTestId("kanban-switch-board").locator("option:checked")).toHaveText(`${name}-renamed`);

    await page.getByTestId("kanban-board-menu").click();
    await page.getByRole("menuitem", { name: "Edit board" }).click();
    await expect(page.getByTestId("kanban-edit-stages")).toBeVisible();
    await expect(page.getByTestId("kanban-tags")).toBeVisible();
  });

  test("on a phone Home's My work links to Boards, and the board fits the screen", async ({ page, request, baseURL }) => {
    const kanban = await serveKanban(page, request, baseURL ?? "http://localhost:5173");
    const name = `e2e-board-home-${Date.now()}`;
    await kanban.board(name);
    await page.setViewportSize(PHONE);

    await page.goto("/");
    const boards = page.getByTestId("home-work-boards");
    await expect(boards).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("nav-view-boards")).not.toBeInViewport();
    await boards.click();
    await page.waitForURL((u) => u.pathname === "/boards");
    await expect(page.getByTestId("tab-view-boards")).toHaveAttribute("aria-current", "page");
    await expect(page.getByTestId("kanban-board-link").filter({ hasText: name })).toBeVisible({ timeout: 20_000 });
    await shot(page, "kanban boards phone");
    await assertNoHorizontalScroll(page, "boards");

    // The board sits between the header and the tab bar; its lanes scroll inside their strip.
    await page.getByTestId("kanban-board-link").filter({ hasText: name }).click();
    await expect(page.getByTestId("kanban-lane")).toHaveCount(STAGES.length, { timeout: 20_000 });
    await assertNoHorizontalScroll(page, "board");
    const view = await page.getByTestId("contrib-view").boundingBox();
    const bar = await page.getByTestId("tab-bar").boundingBox();
    expect((view?.y ?? 0) + (view?.height ?? 0)).toBeLessThanOrEqual((bar?.y ?? 0) + 1);
    await shot(page, "kanban board phone");
  });

  test("on a phone a card opens as a page that goes back to the board, and so does its chat", async ({
    chat,
    page,
    request,
    baseURL,
  }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const name = `e2e-board-back-${Date.now()}`;
    const board = await kanban.board(name);
    await chat.open();
    await chat.send("open me on a phone");
    await chat.waitForReply(/dummy agent/i);
    await expect.poll(() => threadId(page)).not.toBeNull();
    const id = threadId(page)!;
    await request.put(`${base}/conversations/${id}/folder`, { data: { folderId: board.stages[0].id } });

    await page.setViewportSize(PHONE);
    await page.goto("/");
    await page.getByTestId("tab-view-boards").click();
    await page.getByTestId("kanban-board-link").filter({ hasText: name }).click();
    const card = page.locator(`[data-testid="kanban-card"][data-conversation-id="${id}"]`);
    await card.click();
    await expect(page.getByTestId("kanban-chat")).toBeVisible();
    await expect(page.getByTestId("kanban-lane").first()).toBeHidden();
    await expect(page.getByTestId("kanban-close-chat")).toBeHidden();
    await shot(page, "kanban card page phone");
    await page.getByTestId("kanban-back-to-board").click();
    await expect(page.getByTestId("kanban-lane")).toHaveCount(board.stages.length);

    // Open in chat, then Back, lands on the board again.
    await card.click();
    await page.getByTestId("kanban-open-in-chat").click();
    await expect(chat.input()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("header-home")).toBeVisible();
    await page.getByTestId("mobile-nav-open").click();
    await page.waitForURL((u) => u.pathname === `/boards/${board.folder}`);
    await expect(page.getByTestId("contrib-view")).toHaveAttribute("data-view", "boards");
  });

  test("on a phone a long press opens the stage overlay; dropping on a stage moves the card, Undo and cancel put it back", async ({
    chat,
    page,
    request,
    baseURL,
  }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-touch-${Date.now()}`);
    const [design, , review] = board.stages;
    await chat.open();
    await chat.send("drag me with a finger");
    await chat.waitForReply(/dummy agent/i);
    await expect.poll(() => threadId(page)).not.toBeNull();
    const id = threadId(page)!;
    await request.put(`${base}/conversations/${id}/folder`, { data: { folderId: design.id } });

    await page.setViewportSize(PHONE);
    await page.goto(`/boards/${board.folder}`);
    const card = page.locator(`[data-testid="kanban-card"][data-conversation-id="${id}"]`);
    await expect(lane(page, design.id).locator(card)).toHaveCount(1, { timeout: 20_000 });

    const touch = await touchInput(page);
    const overlay = page.getByTestId("kanban-stage-overlay");
    const box = (await card.boundingBox())!;
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    await touch("touchStart", x, y);
    await expect(page.getByTestId("touch-drag-ghost")).toBeVisible();
    await expect(overlay).toBeVisible();
    const drops = overlay.getByTestId("kanban-stage-drop");
    await expect(drops).toHaveText(board.stages.map((s) => new RegExp(`^${s.label}`)));
    await expect(drops.first()).toContainText("here now");
    await shot(page, "kanban touch drag overlay");

    const target = drops.nth(2);
    const t = (await target.boundingBox())!;
    for (let ty = y; ty < t.y + t.height / 2; ty += 20) await touch("touchMove", x, ty);
    await touch("touchMove", x, t.y + t.height / 2);
    await expect(target).toHaveAttribute("data-drop-hover", "true");
    await expect(target).toContainText("release to move");
    await shot(page, "kanban touch drag over a stage box");
    await touch("touchEnd", x, t.y + t.height / 2);

    await expect(overlay).toHaveCount(0);
    await expect(page.getByTestId("touch-drag-ghost")).toHaveCount(0);
    await expect(lane(page, review.id).locator(card)).toHaveCount(1);
    await expect.poll(() => kanban.puts.map((p) => [p.id, p.body.column])).toEqual([[id, review.id]]);
    await expect.poll(() => filedIn(request, base, id)).toBe(review.id);
    await expect(page.getByTestId("kanban-chat")).toBeHidden();
    const toast = page.getByTestId("kanban-moved-toast");
    await expect(toast).toContainText(`Moved to ${review.label}`);
    await expect(lane(page, review.id)).toBeInViewport({ ratio: 0.9 });
    await shot(page, "kanban moved toast");

    await toast.getByTestId("kanban-moved-undo").click();
    await expect(toast).toHaveCount(0);
    await expect(lane(page, design.id).locator(card)).toHaveCount(1);
    await expect.poll(() => filedIn(request, base, id)).toBe(design.id);

    // Dropping on "cancel" leaves the card where it is.
    await lane(page, design.id).scrollIntoViewIfNeeded();
    await expect(lane(page, design.id)).toBeInViewport({ ratio: 0.9 });
    const again = (await card.boundingBox())!;
    await touch("touchStart", again.x + again.width / 2, again.y + again.height / 2);
    await expect(overlay).toBeVisible();
    const cancel = (await page.getByTestId("kanban-stage-cancel").boundingBox())!;
    await touch("touchMove", cancel.x + cancel.width / 2, cancel.y + cancel.height / 2);
    await expect(page.getByTestId("kanban-stage-cancel")).toHaveAttribute("data-drop-hover", "true");
    await touch("touchEnd", cancel.x + cancel.width / 2, cancel.y + cancel.height / 2);
    await expect(overlay).toHaveCount(0);
    await expect(page.getByTestId("kanban-moved-toast")).toHaveCount(0);
    expect(kanban.puts).toHaveLength(2);
    await expect(lane(page, design.id).locator(card)).toHaveCount(1);
  });

  test("on a phone the stage overlay scrolls when the finger holds near its bottom, so a far stage is one drag away", async ({
    chat,
    page,
    request,
    baseURL,
  }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const labels = Array.from({ length: 12 }, (_, i) => `Stage ${i + 1}`);
    const board = await kanban.board(`e2e-board-many-${Date.now()}`, labels);
    const last = board.stages.at(-1)!;
    await chat.open();
    await chat.send("go all the way");
    await chat.waitForReply(/dummy agent/i);
    await expect.poll(() => threadId(page)).not.toBeNull();
    const id = threadId(page)!;
    await request.put(`${base}/conversations/${id}/folder`, { data: { folderId: board.stages[0].id } });

    await page.setViewportSize(PHONE);
    await page.goto(`/boards/${board.folder}`);
    const card = page.locator(`[data-testid="kanban-card"][data-conversation-id="${id}"]`);
    await expect(card).toBeVisible({ timeout: 20_000 });
    const touch = await touchInput(page);
    const box = (await card.boundingBox())!;
    const x = box.x + box.width / 2;
    await touch("touchStart", x, box.y + box.height / 2);
    const overlay = page.getByTestId("kanban-stage-overlay");
    await expect(overlay).toBeVisible();
    const lastDrop = overlay.locator(`[data-testid="kanban-stage-drop"][data-column="${last.id}"]`);
    await expect(lastDrop).not.toBeInViewport();

    // Hold just above the list's bottom edge: it scrolls until the last stage is in reach.
    const list = (await overlay.locator("ul").boundingBox())!;
    const edge = list.y + list.height - 6;
    for (let ty = box.y + box.height / 2; ty < edge; ty += 25) await touch("touchMove", x, ty);
    await touch("touchMove", x, edge);
    await expect(lastDrop).toBeInViewport({ timeout: 10_000 });
    await shot(page, "kanban stage overlay scrolled");
    // Still at the edge, the list scrolls on to its end; measure the box once it has stopped.
    await expect
      .poll(() => overlay.locator("ul").evaluate((u) => u.scrollHeight - u.clientHeight - u.scrollTop), { timeout: 10_000 })
      .toBeLessThan(1);
    const t = (await lastDrop.boundingBox())!;
    await touch("touchMove", x, t.y + t.height / 2);
    await expect(lastDrop).toHaveAttribute("data-drop-hover", "true");
    await touch("touchEnd", x, t.y + t.height / 2);
    await expect.poll(() => kanban.puts.map((p) => [p.id, p.body.column])).toEqual([[id, last.id]]);
  });

  test("on a phone a held card stays in hand after a long wait, even if the browser cancels the pointer", async ({ chat, page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-hold-${Date.now()}`);
    const [design, , review] = board.stages;
    await chat.open();
    await chat.send("hold me");
    await chat.waitForReply(/dummy agent/i);
    await expect.poll(() => threadId(page)).not.toBeNull();
    const id = threadId(page)!;
    await request.put(`${base}/conversations/${id}/folder`, { data: { folderId: design.id } });

    await page.setViewportSize(PHONE);
    await page.goto(`/boards/${board.folder}`);
    const card = page.locator(`[data-testid="kanban-card"][data-conversation-id="${id}"]`);
    await expect(lane(page, design.id).locator(card)).toHaveCount(1, { timeout: 20_000 });
    await page.evaluate(() => window.addEventListener("pointerdown", (e) => ((window as any).__pid = e.pointerId), true));

    const touch = await touchInput(page);
    const box = (await card.boundingBox())!;
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    await touch("touchStart", x, y);
    await expect(page.getByTestId("kanban-stage-overlay")).toBeVisible();
    // A held draggable would start the browser's own touch drag, which cancels the pointer.
    await expect(card).toHaveJSProperty("draggable", false);
    await page.waitForTimeout(1200);
    await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointercancel", { pointerId: (window as any).__pid })));
    await expect(page.getByTestId("touch-drag-ghost")).toBeVisible();

    const target = page.getByTestId("kanban-stage-overlay").getByTestId("kanban-stage-drop").nth(2);
    const t = (await target.boundingBox())!;
    for (let ty = y; ty < t.y + t.height / 2; ty += 20) await touch("touchMove", x, ty);
    await touch("touchMove", x, t.y + t.height / 2);
    await expect(target).toHaveAttribute("data-drop-hover", "true");
    await touch("touchEnd", x, t.y + t.height / 2);
    await expect(page.getByTestId("kanban-stage-overlay")).toHaveCount(0);
    await expect(lane(page, review.id).locator(card)).toHaveCount(1);
    await expect(card).toHaveJSProperty("draggable", true);
  });

  test("on a phone a card held still keeps the stage list open when the browser's long press cancels the touch", async ({ chat, page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-still-${Date.now()}`);
    const [design, , review] = board.stages;
    await chat.open();
    await chat.send("hold me still");
    await chat.waitForReply(/dummy agent/i);
    await expect.poll(() => threadId(page)).not.toBeNull();
    const id = threadId(page)!;
    await request.put(`${base}/conversations/${id}/folder`, { data: { folderId: design.id } });

    await page.setViewportSize(PHONE);
    await page.goto(`/boards/${board.folder}`);
    const card = page.locator(`[data-testid="kanban-card"][data-conversation-id="${id}"]`);
    await expect(lane(page, design.id).locator(card)).toHaveCount(1, { timeout: 20_000 });
    const overlay = page.getByTestId("kanban-stage-overlay");

    const touch = await touchInput(page);
    const box = (await card.boundingBox())!;
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    await touch("touchStart", x, y);
    await expect(overlay).toBeVisible();
    // The finger stays put; the phone's own long press (~500 ms) now sees the list under it.
    await page.waitForTimeout(700);
    // It would select the text under the finger or open its menu; the drag refuses both.
    const blocked = await page.evaluate(([px, py]) => {
      const under = document.elementFromPoint(px, py)!;
      return ["selectstart", "contextmenu"].map((t) => !under.dispatchEvent(new Event(t, { bubbles: true, cancelable: true })));
    }, [x, y]);
    expect(blocked).toEqual([true, true]);
    // Where it wins anyway the browser cancels the touch: the list stays up rather than flashing away.
    await touch("touchCancel");
    await page.waitForTimeout(300);
    await expect(overlay).toBeVisible();
    await shot(page, "kanban held still after the browser cancels the touch");

    // Then a tap on a stage moves the card there.
    const target = overlay.getByTestId("kanban-stage-drop").nth(2);
    const t = (await target.boundingBox())!;
    await touch("touchStart", t.x + t.width / 2, t.y + t.height / 2);
    await touch("touchEnd", t.x + t.width / 2, t.y + t.height / 2);
    await expect(overlay).toHaveCount(0);
    await expect(lane(page, review.id).locator(card)).toHaveCount(1);
    await expect(page.getByTestId("kanban-moved-toast")).toBeVisible();

    // The same with a tap outside the stages: the card stays where it is. The strip pages to
    // the card's new stage with a smooth scroll; a touch while it moves stops the scroll instead.
    await expect(async () => {
      const before = (await card.boundingBox())!.x;
      await page.waitForTimeout(150);
      expect((await card.boundingBox())!.x).toBe(before);
    }).toPass({ timeout: 10_000 });
    const box2 = (await card.boundingBox())!;
    await touch("touchStart", box2.x + box2.width / 2, box2.y + box2.height / 2);
    await expect(overlay).toBeVisible();
    await page.waitForTimeout(700);
    await touch("touchCancel");
    await expect(overlay).toBeVisible();
    const c = (await overlay.getByTestId("kanban-stage-cancel").boundingBox())!;
    await touch("touchStart", c.x + c.width / 2, c.y + c.height / 2);
    await touch("touchEnd", c.x + c.width / 2, c.y + c.height / 2);
    await expect(overlay).toHaveCount(0);
    await expect(lane(page, review.id).locator(card)).toHaveCount(1);
  });

  test("on a phone a touch that moves before the long press scrolls instead of lifting the card", async ({ chat, page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-scroll-${Date.now()}`);
    await chat.open();
    await chat.send("only scroll past me");
    await chat.waitForReply(/dummy agent/i);
    await expect.poll(() => threadId(page)).not.toBeNull();
    const id = threadId(page)!;
    await request.put(`${base}/conversations/${id}/folder`, { data: { folderId: board.stages[0].id } });

    await page.setViewportSize(PHONE);
    await page.goto(`/boards/${board.folder}`);
    const card = page.locator(`[data-testid="kanban-card"][data-conversation-id="${id}"]`);
    await expect(card).toBeVisible({ timeout: 20_000 });
    const cdp = await page.context().newCDPSession(page);
    const box = (await card.boundingBox())!;
    const y = box.y + box.height / 2;
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 300, y, id: 1 }] });
    for (const x of [280, 240, 200, 160]) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y, id: 1 }] });
    await page.waitForTimeout(500);
    await expect(page.getByTestId("touch-drag-ghost")).toHaveCount(0);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    expect(kanban.puts).toEqual([]);
  });

  test("a blocked card shows how many cards it waits on", async ({ chat, page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-blockers-${Date.now()}`);
    const design = board.stages[0].id;
    const ids: string[] = [];
    for (const text of ["schema", "api"]) {
      await chat.open();
      await page.locator('[data-testid="new-session"]').click();
      await chat.send(text);
      await chat.waitForReply(/dummy agent/i);
      await expect.poll(() => threadId(page)).not.toBe(ids.at(-1) ?? null);
      ids.push(threadId(page)!);
      await request.put(`${base}/conversations/${ids.at(-1)}/folder`, { data: { folderId: design } });
    }
    const [schema, api] = ids;
    const card = (id: string) => page.locator(`[data-testid="kanban-card"][data-conversation-id="${id}"]`);

    await page.goto(`/boards/${board.folder}`);
    await expect(card(api)).toBeVisible({ timeout: 20_000 });
    await expect(card(api)).not.toHaveAttribute("data-blocked");
    await expect(card(api).getByTestId("kanban-blocked-by")).toHaveCount(0);

    kanban.blockers[api] = [schema];
    await page.reload();
    await expect(card(api)).toHaveAttribute("data-blocked", "true", { timeout: 20_000 });
    await expect(card(api).getByTestId("kanban-blocked-by")).toHaveText("Blocked by 1");
    await expect(card(schema).getByTestId("kanban-blocked-by")).toHaveCount(0);
    // The board reads all its cards at once, never one by one.
    expect(kanban.reads.flat()).toEqual(expect.arrayContaining([schema, api]));
    expect(kanban.cardReads).toEqual([]);
  });

  test("the For you filter shows only the cards waiting on the user, and an approval opens on Details", async ({ chat, page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-todos-${Date.now()}`);
    const review = board.stages[2].id;
    const done = board.stages[3].id;
    board.gates = [approvalGate(review)];
    const ids: string[] = [];
    for (const text of ["needs review", "already shipped"]) {
      await chat.open();
      await page.locator('[data-testid="new-session"]').click();
      await chat.send(text);
      await chat.waitForReply(/dummy agent/i);
      await expect.poll(() => threadId(page)).not.toBe(ids.at(-1) ?? null);
      ids.push(threadId(page)!);
    }
    const [open, shipped] = ids;
    for (const [id, stage, n] of [[open, review, 1], [shipped, done, 2]] as const) {
      await request.put(`${base}/conversations/${id}/folder`, { data: { folderId: stage } });
      const url = `https://github.com/example-org/example-app/pull/${n}`;
      const r = await request.post(`${base}/conversations/${id}/links`, {
        data: { source: "github", resourceType: "pull_request", url, title: `example-app #${n}` },
      });
      expect(r.ok()).toBeTruthy();
    }
    kanban.awaiting[open] = [approvalGate(review).id];

    await page.goto(`/boards/${board.folder}`);
    const card = (id: string) => page.locator(`[data-testid="kanban-card"][data-conversation-id="${id}"]`);
    const filter = page.getByTestId("kanban-for-you");
    // One card waits on an approval and a PR; the shipped card's PR is done, so it doesn't count.
    await expect(filter.getByTestId("kanban-for-you-count")).toHaveText("1", { timeout: 30_000 });
    await expect(filter).toHaveAttribute("aria-pressed", "false");
    await expect(card(shipped)).toBeVisible();

    await filter.click();
    await expect(filter).toHaveAttribute("aria-pressed", "true");
    await expect(card(open)).toBeVisible();
    await expect(card(shipped)).toHaveCount(0);
    await expect(page.getByTestId("kanban-card")).toHaveCount(1);
    await expect(card(open).getByTestId("kanban-card-awaiting")).toBeVisible();
    await expect(card(open).getByTestId("kanban-card-review")).toHaveAttribute("href", "https://github.com/example-org/example-app/pull/1");

    // A card waiting on an approval opens on its Details, where it is answered.
    await card(open).locator("button").first().click();
    await expect(page.getByTestId("kanban-chat")).toBeVisible();
    await expect(page.getByTestId("kanban-tab-details")).toHaveAttribute("aria-selected", "true");
    await expect.poll(() => threadId(page)).toBe(open);

    // The filter is kept for the board, and turns off again.
    await page.reload();
    await expect(page.getByTestId("kanban-for-you")).toHaveAttribute("aria-pressed", "true", { timeout: 30_000 });
    await expect(card(open)).toBeVisible();
    await expect(card(shipped)).toHaveCount(0);
    await page.getByTestId("kanban-for-you").click();
    await expect(card(shipped)).toBeVisible();
  });

  test("the Details tab edits a card's priority, description and blockers, and keeps the chat", async ({ chat, page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-details-${Date.now()}`);
    const design = board.stages[0].id;
    const ids: string[] = [];
    for (const text of ["schema work", "api work"]) {
      await chat.open();
      await page.locator('[data-testid="new-session"]').click();
      await chat.send(text);
      await chat.waitForReply(/dummy agent/i);
      await expect.poll(() => threadId(page)).not.toBe(ids.at(-1) ?? null);
      ids.push(threadId(page)!);
      await request.put(`${base}/conversations/${ids.at(-1)}/folder`, { data: { folderId: design } });
    }
    const [schema, api] = ids;
    const card = (id: string) => page.locator(`[data-testid="kanban-card"][data-conversation-id="${id}"]`);

    await page.goto(`/boards/${board.folder}`);
    await card(api).getByRole("button").first().click();
    const side = page.getByTestId("kanban-chat");
    await expect(side.getByTestId("kanban-tab-chat")).toHaveAttribute("aria-selected", "true");
    await side.getByTestId("kanban-tab-details").click();
    const details = side.getByTestId("kanban-details");
    await expect(details).toBeVisible();

    // High priority marks the card on the board.
    await expect(card(api).getByTestId("kanban-card-priority")).toHaveCount(0);
    await details.getByTestId("kanban-details-priority").selectOption("high");
    await expect.poll(() => kanban.details[api]?.priority).toBe("high");
    await expect(card(api).getByTestId("kanban-card-priority")).toHaveText("High");

    // The description saves on blur and renders as markdown.
    await details.getByTestId("kanban-description-add").click();
    await details.getByTestId("kanban-description-edit").fill("Add the **details** route");
    await details.getByText("Priority").click();
    await expect.poll(() => kanban.details[api]?.description).toBe("Add the **details** route");
    await expect(details.getByTestId("kanban-description").locator("strong")).toHaveText("details");

    // A blocker found by title blocks the card; removing it frees it.
    await details.getByTestId("kanban-add-blocker").click();
    await details.getByTestId("kanban-blocker-search").fill("schema");
    await details.getByTestId("kanban-blocker-choice").first().click();
    await expect.poll(() => kanban.blockers[api]).toEqual([schema]);
    await expect(details.getByTestId("kanban-related")).toHaveCount(1);
    await expect(card(api)).toHaveAttribute("data-blocked", "true");
    await details.getByTestId("kanban-remove-blocker").click();
    await expect.poll(() => kanban.blockers[api]).toEqual([]);
    await expect(card(api)).not.toHaveAttribute("data-blocked");

    // The blocked card lists what it blocks, read-only.
    kanban.blockers[api] = [schema];
    await card(schema).getByRole("button").first().click();
    await expect(details.getByTestId("kanban-details-blocking").getByTestId("kanban-related")).toHaveCount(1);
    await expect(details.getByTestId("kanban-remove-blocker")).toHaveCount(0);

    // Back on Chat, the open card's thread is there.
    await side.getByTestId("kanban-tab-chat").click();
    await expect(side.getByText(/schema work/).first()).toBeVisible();
  });

  test("the Details tab moves a card to another board's first stage", async ({ chat, page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-from-${Date.now()}`);
    const other = await kanban.board(`e2e-board-to-${Date.now()}`);
    await chat.open();
    await page.locator('[data-testid="new-session"]').click();
    await chat.send("move me");
    await chat.waitForReply(/dummy agent/i);
    const id = threadId(page)!;
    await request.put(`${base}/conversations/${id}/folder`, { data: { folderId: board.stages[1].id } });
    const card = page.locator(`[data-testid="kanban-card"][data-conversation-id="${id}"]`);

    await page.goto(`/boards/${board.folder}`);
    await card.getByRole("button").first().click();
    const side = page.getByTestId("kanban-chat");
    await side.getByTestId("kanban-tab-details").click();
    const picker = side.getByTestId("kanban-details-board");
    await expect(picker).toHaveValue(board.folder);
    await picker.selectOption(other.folder);

    // Filed in the other board's first stage, recorded there, and gone from this board.
    await expect.poll(() => filedIn(request, base, id)).toBe(other.stages[0].id);
    await expect.poll(() => kanban.puts.at(-1)).toEqual({ id, body: { column: other.stages[0].id } });
    await expect(card).toHaveCount(0);
    await page.goto(`/boards/${other.folder}`);
    await expect(lane(page, other.stages[0].id).locator(`[data-conversation-id="${id}"]`)).toBeVisible();
  });

  // A user's move past prompt gates asks whether the card's agent should make it, so the
  // agent carries them out: Ask the agent messages it (here stubbed) and leaves the card be.
  const promptGate = (stage: string, direction: Gate["direction"] = "leave"): Gate => ({
    id: "g-tests", stage, direction, kind: "prompt", name: "Unit tests", position: 1,
    prompt: "Run just test in /workspace/scooter; pass if it exits 0.", skill: "",
  });
  const approvalGate = (stage: string): Gate => ({
    id: "g-ok", stage, direction: "leave", kind: "approval", name: "Design OK", position: 2, prompt: "", skill: "",
  });

  /** Kanban's POST /conversation/{key}/card/request, answering each with the next reply. */
  async function serveMoveRequests(page: Page, replies: Array<{ status: number; json: unknown }>) {
    const asked: Array<{ conversation: string; body: unknown }> = [];
    await page.route(/\/conversations\/[^/]+\/contrib-api\/kanban\/card\/request$/, async (route) => {
      const [, conversation] = /\/conversations\/([^/]+)\/contrib-api/.exec(route.request().url())!;
      asked.push({ conversation, body: route.request().postDataJSON() });
      return route.fulfill(replies[asked.length - 1] ?? { status: 500, json: {} });
    });
    return asked;
  }

  test("the card panel's Session and Approvals tabs show the chat's, and answer an approval there", async ({ chat, page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-session-${Date.now()}`);
    await chat.open();
    await page.locator('[data-testid="new-session"]').click();
    await chat.send("?pick a color");
    await expect(page.getByTestId("interrupt-panel")).toBeVisible({ timeout: 90_000 });
    const id = threadId(page)!;
    await request.put(`${base}/conversations/${id}/folder`, { data: { folderId: board.stages[0].id } });

    await page.goto(`/boards/${board.folder}`);
    await page.locator(`[data-testid="kanban-card"][data-conversation-id="${id}"]`).getByRole("button").first().click();
    const side = page.getByTestId("kanban-chat");
    await expect(side.getByTestId("kanban-approvals-count")).toHaveText("1", { timeout: 30_000 });

    await side.getByTestId("kanban-tab-session").click();
    await expect(side.getByTestId("kanban-tab-session")).toHaveAttribute("aria-selected", "true");
    await expect(side.getByTestId("kanban-session").getByTestId("sandbox-panel")).toBeVisible();
    if (process.env.KANBAN_SHOTS) await page.screenshot({ path: `${process.env.KANBAN_SHOTS}/session-tab.png` });

    await side.getByTestId("kanban-tab-approvals").click();
    const approvals = side.getByTestId("kanban-approvals");
    const green = approvals.getByTestId("interrupt-option").filter({ hasText: /green/i });
    await expect(green).toBeEnabled({ timeout: 30_000 });
    if (process.env.KANBAN_SHOTS) await page.screenshot({ path: `${process.env.KANBAN_SHOTS}/approvals-tab.png` });
    // A click made before the interrupt is wired never reaches the agent, so retry it.
    await expect(async () => {
      if (await green.isVisible().catch(() => false)) await green.click({ timeout: 5_000 }).catch(() => {});
      await expect(approvals.getByTestId("interrupt-panel")).toHaveCount(0, { timeout: 10_000 });
    }).toPass({ timeout: 90_000 });
    await expect(approvals.getByTestId("approvals-empty")).toBeVisible();
    await expect(side.getByTestId("kanban-approvals-count")).toHaveCount(0);

    // The chat behind the tabs is the same run, and carries on.
    await side.getByTestId("kanban-tab-chat").click();
    await expect(side.getByText(/you picked: green/i).first()).toBeVisible({ timeout: 30_000 });
  });

  test("moving past a prompt gate offers to ask the agent, which leaves the card until it moves it", async ({ chat, page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-checks-${Date.now()}`);
    const [design, inProgress] = board.stages;
    board.gates = [promptGate(design.id), approvalGate(design.id)];
    const asked = await serveMoveRequests(page, [
      { status: 502, json: { detail: "couldn't reach this conversation's agent" } },
      { status: 200, json: { requested: inProgress.id } },
    ]);
    await chat.open();
    await chat.send("checks before moving");
    await chat.waitForReply(/dummy agent/i);
    await expect.poll(() => threadId(page)).not.toBeNull();
    const id = threadId(page)!;
    await request.put(`${base}/conversations/${id}/folder`, { data: { folderId: design.id } });
    await page.goto(`/boards/${board.folder}`);
    const card = page.locator(`[data-testid="kanban-card"][data-conversation-id="${id}"]`);
    await expect(lane(page, design.id).locator(card)).toHaveCount(1, { timeout: 20_000 });

    await card.dragTo(lane(page, inProgress.id));
    const ask = page.getByTestId("kanban-run-checks");
    await expect(ask).toBeVisible();
    await expect(ask).toContainText("Run checks before moving to In progress?");
    await expect(ask.getByTestId("kanban-run-checks-gates")).toContainText("Run just test in /workspace/scooter");
    await expect(ask).toContainText('Moving it anyway counts as the approval for "Design OK"');
    await expect(lane(page, design.id).locator(card)).toHaveCount(1);

    // Why the agent couldn't be asked shows, and it can be asked again.
    await ask.getByRole("button", { name: "Ask the agent" }).click();
    await expect(ask.getByTestId("kanban-run-checks-output")).toContainText("couldn't reach this conversation's agent");
    await ask.getByRole("button", { name: "Ask the agent" }).click();
    await expect(ask.getByTestId("kanban-run-checks-asked")).toBeVisible();
    expect(asked).toEqual([
      { conversation: id, body: { column: inProgress.id } },
      { conversation: id, body: { column: inProgress.id } },
    ]);
    // The card waits for the agent's own move; the user's move isn't made.
    await ask.getByRole("button", { name: "Done" }).click();
    await expect(ask).toBeHidden();
    await expect(lane(page, design.id).locator(card)).toHaveCount(1);
    expect(kanban.puts).toEqual([]);
  });

  test("Cancel leaves a gated card where it was, Move anyway skips the checks, and a move back doesn't ask", async ({ chat, page, request, baseURL }) => {
    const base = baseURL ?? "http://localhost:5173";
    const kanban = await serveKanban(page, request, base);
    const board = await kanban.board(`e2e-board-skip-${Date.now()}`);
    const [design, inProgress] = board.stages;
    // A gate on entering In progress is owed by the move in, like one on leaving Design.
    board.gates = [promptGate(inProgress.id, "enter")];
    const asked = await serveMoveRequests(page, []);
    await chat.open();
    await chat.send("skip the checks");
    await chat.waitForReply(/dummy agent/i);
    await expect.poll(() => threadId(page)).not.toBeNull();
    const id = threadId(page)!;
    await request.put(`${base}/conversations/${id}/folder`, { data: { folderId: design.id } });
    await page.goto(`/boards/${board.folder}`);
    const card = page.locator(`[data-testid="kanban-card"][data-conversation-id="${id}"]`);
    await expect(lane(page, design.id).locator(card)).toHaveCount(1, { timeout: 20_000 });
    const ask = page.getByTestId("kanban-run-checks");

    await card.dragTo(lane(page, inProgress.id));
    await ask.getByRole("button", { name: "Cancel" }).click();
    await expect(ask).toBeHidden();
    await expect(lane(page, design.id).locator(card)).toHaveCount(1);

    await card.dragTo(lane(page, inProgress.id));
    await ask.getByRole("button", { name: "Move anyway" }).click();
    await expect(lane(page, inProgress.id).locator(card)).toHaveCount(1);
    await expect.poll(() => kanban.puts.map((p) => p.body.column)).toEqual([inProgress.id]);
    expect(asked).toEqual([]);

    // Back to Design passes no gate, so it just moves.
    await card.dragTo(lane(page, design.id));
    await expect(lane(page, design.id).locator(card)).toHaveCount(1);
    await expect(ask).toBeHidden();
  });
});
