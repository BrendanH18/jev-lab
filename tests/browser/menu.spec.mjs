import { expect, test } from "@playwright/test";
import { servedPath, startBrowserApp } from "./app.mjs";

let app;
test.beforeAll(async () => {
  app = await startBrowserApp(() => [500, {}]);
});
test.afterAll(() => app.close());

test("the Demos menu opens by keyboard, names the current page and returns focus", async ({ page }) => {
  await page.goto(`${app.base}/claims`);
  const button = page.getByRole("button", { name: "Demos / Claims" });
  const menu = page.locator("#demos-menu");
  await expect(menu).toBeHidden();
  await button.press("Enter");
  await expect(menu.getByRole("link")).toHaveCount(8);
  await expect(menu.locator("[aria-current=page]")).toContainText("Claims");
  await page.keyboard.press("Tab");
  await expect(menu.getByRole("link", { name: /^Shield/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(button).toBeFocused();

  await button.click();
  await page.keyboard.press("Control+k");
  await expect(menu).toBeHidden();
  await expect(page.getByRole("dialog", { name: "Command palette" })).toBeVisible();
  await page.keyboard.press("Escape");

  await button.click();
  await menu.getByRole("link", { name: /^Find/ }).click();
  await expect(page).toHaveURL(`${app.base}/find`);
  await expect(page.getByRole("button", { name: "Demos / Find" })).toBeVisible();
});

for (const width of [360, 720, 1280]) {
  test(`the top bar stays on one line and fits at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 });
    await page.goto(`${app.base}/autopilot`);
    await expect(page.locator("#key-pill")).toBeEnabled();
    const bar = await page.locator(".topbar").boundingBox();
    expect(bar.height).toBeLessThan(56);
    await page.locator(".nav > button").click();
    const menu = await page.locator("#demos-menu").boundingBox();
    expect(menu.x).toBeGreaterThanOrEqual(0);
    expect(menu.x + menu.width).toBeLessThanOrEqual(width);
    expect(menu.y).toBeGreaterThanOrEqual(bar.height - 4);
    await page.getByRole("link", { name: "Workbench", exact: true }).click();
    await expect(page.getByRole("tab", { name: "Build" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

test("Workbench tabs and Autopilot figures fit narrow screens", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${app.base}/workbench`);
  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  const toolbox = await page.getByRole("tab", { name: "Toolbox" }).boundingBox();
  expect(toolbox.x + toolbox.width).toBeLessThanOrEqual(390);
  await page.setViewportSize({ width: 820, height: 900 });
  await page.goto(`${app.base}/autopilot`);
  await expect(page.locator(".tile").first()).toBeVisible();
  const cut = await page
    .locator(".tile")
    .evaluateAll((all) => all.filter((el) => el.scrollWidth > el.clientWidth).length);
  expect(cut).toBe(0);
});

test("a second page reuses the cached scripts, needs no status request and shifts nothing for the bar", async ({
  page,
}) => {
  await page.goto(`${app.base}/find`);
  await expect(page.locator("#queries input").first()).toBeVisible();
  const requests = [];
  page.on("response", (response) => {
    if (!response.fromServiceWorker()) requests.push(servedPath(response.url()));
  });
  await page.goto(`${app.base}/play`);
  await expect(page.locator("#board")).not.toBeEmpty();
  const fetched = await page.evaluate(() =>
    performance
      .getEntriesByType("resource")
      .filter((entry) => entry.transferSize > 0)
      .map((entry) => entry.name),
  );
  expect(fetched.filter((url) => url.endsWith("/js/common.js") || url.endsWith("/css/app.css"))).toEqual([]);
  expect(requests).not.toContain("/api/status");
});

test("a stored theme shows before the page's modules run", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("jev:theme", "light"));
  await page.route("**/js/shield.js", (route) => route.abort());
  await page.goto(`${app.base}/shield`);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
});
