import { expect, test } from "@playwright/test";
import { fakeAnswers, startBrowserApp } from "./app.mjs";

let app;
test.beforeAll(async () => {
  app = await startBrowserApp((request) => {
    const answers = fakeAnswers(request.questions, { picks: { tool: "create_task" }, score: 1 });
    if (request.state.request.includes("bistro")) {
      answers.tool = { ...answers.tool, choice: "none", probabilities: { none: 0.74, create_task: 0.26 } };
    }
    return [200, { model: "jev-1.14.0", answers, usage: { input_tokens: 90, output_tokens: 14 } }];
  });
});
test.afterAll(async () => {
  await app?.close();
});

for (const width of [390, 1280]) {
  test(`run a pending Dispatch preview once at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    let reads = 0;
    let executions = 0;
    let release;
    const resume = new Promise((resolve) => {
      release = resolve;
    });
    await page.route("**/api/dispatch", async (route) => {
      reads++;
      await resume;
      await route.continue();
    });
    page.on("request", (req) => {
      if (req.url().endsWith("/api/dispatch/execute")) executions++;
    });
    await page.goto(`${app.base}/dispatch`);
    await expect(page.locator("#examples button").first()).toBeVisible();
    const input = page.getByRole("textbox", { name: "Command" });
    const run = page.getByRole("button", { name: "Run command" });
    await expect(run).toBeDisabled();
    const pending = page.waitForRequest("**/api/dispatch");
    await input.fill("Create a task to restock coffee.");
    await pending;
    await expect(page.locator("#cmd-status")).toContainText("Reading");
    await run.click();
    await input.press("Enter");
    const result = page.waitForResponse("**/api/dispatch/execute");
    release();
    expect((await result).status()).toBe(200);
    await expect(page.locator("#read")).toContainText("Executed");
    await expect(run).toBeDisabled();
    await input.press("Enter");
    await page.getByRole("button", { name: "Reset", exact: true }).click();
    await expect(page.locator("#world")).toContainText("Nothing has run yet.");
    await expect(page.locator("#read")).not.toContainText("Executed");
    expect(reads).toBe(1);
    expect(executions).toBe(1);
  });
}

test("a vague command offers the likely actions", async ({ page }) => {
  await page.goto(`${app.base}/dispatch`);
  await page.getByRole("button", { name: "hmm what about the bistro thing" }).click();
  const read = page.locator("#read");
  await expect(read).toContainText("Which did you mean?");
  await read.getByRole("button", { name: "Create a task · 26%" }).click();
  await expect(read).toContainText("create_task(");
});

test("editing a submitted command discards its late plan before execution", async ({ page }) => {
  let release;
  const resume = new Promise((resolve) => {
    release = resolve;
  });
  await page.route("**/api/dispatch", async (route) => {
    await resume;
    await route.continue();
  });
  await page.goto(`${app.base}/dispatch`);
  await expect(page.locator("#examples button").first()).toBeVisible();
  await page.getByText("Live preview while typing", { exact: true }).click();
  const input = page.getByRole("textbox", { name: "Command" });
  await input.fill("Create a task to count inventory.");
  const pending = page.waitForRequest("**/api/dispatch");
  await input.press("Enter");
  await pending;
  await input.fill("");
  const done = page.waitForResponse("**/api/dispatch");
  release();
  expect((await done).status()).toBe(200);
  await expect(page.locator("#cmd-status")).toBeEmpty();
  await expect(page.locator("#read")).toContainText("Enter a command");
  await expect(page.locator("#world")).toContainText("Nothing has run yet.");
});

test("Run obtains a fresh plan after a reset in another tab", async ({ page, context }) => {
  await page.goto(`${app.base}/dispatch`);
  const input = page.getByRole("textbox", { name: "Command" });
  await expect(page.locator("#examples button").first()).toBeVisible();
  await input.fill("Create a task to restock the coffee shelf.");
  await expect(page.locator("#read .decision")).toBeVisible();
  const other = await context.newPage();
  await other.goto(`${app.base}/dispatch`);
  await expect(other.locator("#examples button").first()).toBeVisible();
  const reset = other.waitForResponse("**/api/dispatch/reset");
  await other.getByRole("button", { name: "Reset", exact: true }).click();
  expect((await reset).status()).toBe(200);
  const run = page.getByRole("button", { name: "Run command" });
  await run.click();
  await expect(page.getByRole("alert")).toContainText("world was reset");
  const fresh = page.waitForResponse("**/api/dispatch");
  await run.click();
  expect((await fresh).status()).toBe(200);
  await expect(page.locator("#read")).toContainText("Executed");
});

test("only the action to take next is primary, and focus returns to the command after it runs", async ({ page }) => {
  await page.goto(`${app.base}/dispatch`);
  const primary = page.locator("main .btn.primary");
  await expect(primary).toHaveText("Run command");
  await page.getByRole("textbox", { name: "Command" }).fill("Create a task to descale the espresso machine.");
  const now = page.getByRole("button", { name: "Run now" });
  await expect(now).toBeVisible();
  await expect(primary).toHaveText("Run now");
  await now.press("Enter");
  await expect(page.locator("#read")).toContainText("Executed");
  await expect(page.getByRole("textbox", { name: "Command" })).toBeFocused();
  await expect(primary).toHaveText("Run command");
});

test("a moved meeting says so", async ({ page }) => {
  await page.route("**/api/dispatch/world", async (route) => {
    const response = await route.fetch();
    const world = await response.json();
    Object.values(world.meetings)[0].moved = true;
    await route.fulfill({ response, json: world });
  });
  await page.goto(`${app.base}/dispatch`);
  await expect(page.locator("#world .evt").filter({ hasText: "moved" })).toHaveCount(1);
});
