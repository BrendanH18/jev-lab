import { expect, test } from "@playwright/test";
import { servedPath, startBrowserApp, watchErrors } from "./app.mjs";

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

for (const [name, keys] of [
  ["Command palette", "Control+k"],
  ["Keyboard shortcuts", "?"],
]) {
  test(`${name}, opened from inside the Demos menu, gives focus back to the Demos button`, async ({ page }) => {
    await page.goto(`${app.base}/find`);
    const button = page.getByRole("button", { name: "Demos / Find" });
    await button.press("Enter");
    await page.keyboard.press("Tab");
    await expect(page.locator("#demos-menu").getByRole("link", { name: /^Shield/ })).toBeFocused();
    await page.keyboard.press(keys);
    await expect(page.getByRole("dialog", { name })).toBeVisible();
    await expect(page.locator("#demos-menu")).toBeHidden();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(button).toBeFocused();
  });
}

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
  await expect(page.locator("#queries textarea").first()).toBeVisible();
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
  expect(fetched.filter((url) => url.endsWith("/js/dom.js") || url.endsWith("/css/app.css"))).toEqual([]);
  expect(requests).not.toContain("/api/status");
});

test("a stored theme shows before the page's modules run", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("jev:theme", "light"));
  await page.route("**/js/shield.js", (route) => route.abort());
  await page.goto(`${app.base}/shield`);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
});

// Each dialog's module loads the first time it opens: how to open it, its name, and the control that gets focus back.
const DIALOGS = [
  {
    file: "settings.js",
    name: "API key & safety",
    how: "double click",
    open: (page) => page.locator("#key-pill").dblclick(),
  },
  {
    file: "palette.js",
    name: "Command palette",
    how: "double click",
    open: (page) => page.getByRole("button", { name: "Commands" }).dblclick(),
  },
  { file: "palette.js", name: "Command palette", how: "shortcut", open: (page) => page.keyboard.press("Control+k") },
  { file: "palette.js", name: "Keyboard shortcuts", how: "shortcut", open: (page) => page.keyboard.press("?") },
];
for (const { file, name, how, open } of DIALOGS) {
  test(`${name} loads once on its first use by ${how} and can be retried after a failed load`, async ({ page }) => {
    const requests = [];
    page.on("request", (request) => requests.push(servedPath(request.url())));
    let fail = true;
    await page.route(`**/js/${file}*`, (route) => (fail ? route.abort() : route.continue()));
    await page.goto(`${app.base}/find`);
    const opener = file === "settings.js" ? page.locator("#key-pill") : page.getByRole("button", { name: "Commands" });
    await expect(page.locator("#key-pill")).toBeEnabled();
    expect(requests).not.toContain(`/js/${file}`);

    await opener.focus();
    await open(page);
    const alert = page.getByRole("alert").filter({ hasText: "Check that Jev Lab is running and try again" });
    await expect(alert).toHaveCount(1);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(opener).toBeFocused();

    fail = false;
    requests.length = 0;
    await open(page);
    const dialog = page.getByRole("dialog", { name });
    await expect(dialog).toHaveCount(1);
    expect(requests.filter((path) => path === `/js/${file}`)).toHaveLength(1);
    expect(await dialog.evaluate((node) => node.contains(document.activeElement))).toBe(true);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
  });
}

test("shared dialogs work when the browser refuses HTML built from text", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(`${app.base}/shield`);
  await expect(page.locator("#key-pill")).toBeEnabled();
  await page.locator("#key-pill").click();
  await expect(page.getByRole("dialog", { name: "API key & safety" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("?");
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.evaluate(async () => {
    const { name } = performance.getEntriesByType("resource").find((entry) => entry.name.endsWith("/js/dialogs.js"));
    const { inspect } = await import(name);
    const questions = { safe: { type: "noul", instructions: "Is `body` safe?" } };
    inspect({ request: { state: { body: "<b>Hi</b>" }, questions }, response: {}, meta: {} }, "Shield · test");
  });
  const inspector = page.getByRole("dialog", { name: "Request inspector" });
  await expect(inspector.locator("pre")).toContainText('"body": "<b>Hi</b>"');
  await expect(inspector.locator(".j-key").first()).toHaveText('"state":');
  await page.keyboard.press("Escape");
  expect(errors.filter((text) => /Trusted|Security Policy/.test(text))).toEqual([]);
  // The browser did enforce the policy.
  const refused = await page.evaluate(() => {
    try {
      document.createElement("div").innerHTML = "<b>text</b>";
      return false;
    } catch {
      return true;
    }
  });
  expect(refused).toBe(true);
});
