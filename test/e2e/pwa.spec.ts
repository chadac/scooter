/** Installable app: the manifest, its icons, theme-color and the service worker. */
import { test, expect } from "./fixtures.js";

test.describe("installable app", () => {
  test("links a complete manifest whose icons load", async ({ page, request }) => {
    await page.goto("/");
    const link = page.locator('link[rel="manifest"]');
    await expect(link).toHaveAttribute("crossorigin", "use-credentials");
    const res = await request.get((await link.getAttribute("href"))!);
    expect(res.ok()).toBe(true);
    const m = await res.json();
    expect(m).toMatchObject({ name: "Scooter", short_name: "Scooter", start_url: "/", display: "standalone" });
    const sizes = m.icons.map((i: { sizes: string; purpose: string }) => `${i.sizes} ${i.purpose}`);
    expect(sizes).toEqual(expect.arrayContaining(["192x192 any", "512x512 any", "512x512 maskable"]));
    for (const icon of [...m.icons, { src: "/icons/apple-touch-icon.png" }]) {
      const r = await request.get(icon.src);
      expect(r.ok(), icon.src).toBe(true);
      expect(r.headers()["content-type"], icon.src).toContain("image/png");
    }
  });

  test("keeps theme-color on the header colour across light and dark", async ({ page }) => {
    await page.goto("/");
    const meta = page.locator('meta[name="theme-color"]');
    const header = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--header").trim());
    await expect.poll(async () => (await meta.getAttribute("content")) === (await header())).toBe(true);
    const before = await meta.getAttribute("content");
    // The header toggle cycles modes; click until the appearance flips.
    const dark = () => page.evaluate(() => document.documentElement.classList.contains("dark"));
    const start = await dark();
    for (let i = 0; i < 3 && (await dark()) === start; i++) await page.getByRole("button", { name: /^Theme: / }).first().click();
    expect(await dark()).not.toBe(start);
    await expect.poll(() => meta.getAttribute("content")).not.toBe(before);
    expect(await meta.getAttribute("content")).toBe(await header());
  });

  test("registers the service worker at the root scope", async ({ page }) => {
    await page.goto("/");
    const scope = await page.evaluate(async () => (await navigator.serviceWorker.ready).scope);
    expect(new URL(scope).pathname).toBe("/");
  });
});
