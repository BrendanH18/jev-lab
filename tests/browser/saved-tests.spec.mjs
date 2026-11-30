import { expect, test } from "@playwright/test";
import { startBrowserApp } from "./app.mjs";

const fixtures = [
  { id: "alpha", name: "Alpha", state: "Alpha request", images: { "photo-1": { sample: "intact-bag" } } },
  { id: "beta", name: "Beta", state: "Beta request" },
].map((item) => ({
  ...item,
  questions: { refund: { type: "noul", instructions: "Is a refund requested?" } },
  expect: { refund: { min: 0.73 } },
}));

let app;
test.beforeAll(async () => {
  app = await startBrowserApp(() => [
    200,
    {
      model: "jev-1.14.0",
      answers: { refund: { type: "noul", noul: 0.8 } },
      usage: { input_tokens: 100, output_tokens: 1 },
    },
  ]);
});
test.afterAll(async () => {
  await app?.close();
});
test.beforeEach(async ({ page }) => {
  await page.route("**/api/workbench/items", (route) => route.fulfill({ json: { items: fixtures } }));
  await page.goto(`${app.base}/workbench#tests`);
});

test("keyboard focus follows the saved test list as selected rows leave the active filter", async ({ page }) => {
  const filter = page.getByRole("combobox", { name: "Test selection", exact: true });
  await filter.focus();
  await filter.selectOption("unselected");
  await expect(filter).toBeFocused();
  const alpha = page.getByRole("checkbox", { name: "Select test Alpha" });
  const beta = page.getByRole("checkbox", { name: "Select test Beta" });
  await alpha.press("Space");
  await expect(beta).toBeFocused();
  await beta.press("Space");
  await expect(filter).toBeFocused();
  await filter.selectOption("selected");
  await expect(alpha).toBeChecked();
  await expect(beta).toBeChecked();
  await filter.selectOption("all");
  await alpha.press("Space");
  await expect(alpha).toBeFocused();
});

test("latest Open wins during image loading, and Back returns to Tests", async ({ page }) => {
  let release;
  const waiting = new Promise((resolve) => {
    release = resolve;
  });
  await page.route("**/api/workbench/items/images", async (route) => {
    await waiting;
    await route.fulfill({ json: { images: fixtures[0].images } });
  });
  const imageRequest = page.waitForRequest("**/api/workbench/items/images");
  await page.getByRole("button", { name: "Open Alpha in Build" }).click();
  await imageRequest;
  await page.getByRole("button", { name: "Open Beta in Build" }).click();
  const imageResponse = page.waitForResponse("**/api/workbench/items/images");
  release();
  await (await imageResponse).finished();
  await expect(page.getByRole("textbox", { name: "Request state" })).toHaveValue("Beta request");
  await expect(page).toHaveURL(`${app.base}/workbench#build`);
  await page.goBack();
  await expect(page.getByRole("button", { name: "Open Alpha in Build" })).toBeVisible();
});

for (const [title, leaveTests] of [
  ["a pending Open survives a selection change", false],
  ["a pending Open stays cancelled after leaving Tests and returning", true],
]) {
  test(title, async ({ page }) => {
    let release;
    const waiting = new Promise((resolve) => {
      release = resolve;
    });
    await page.route("**/api/workbench/items/images", async (route) => {
      await waiting;
      await route.fulfill({ json: { images: fixtures[0].images } });
    });
    const request = page.waitForRequest("**/api/workbench/items/images");
    await page.getByRole("button", { name: "Open Alpha in Build" }).click();
    await request;
    await page.getByRole("checkbox", { name: "Select test Beta" }).check();
    if (leaveTests) {
      await page.getByRole("tab", { name: "Build", exact: true }).click();
      await page.getByRole("tab", { name: /^Tests/ }).click();
    }
    const response = page.waitForResponse("**/api/workbench/items/images");
    release();
    await (await response).finished();
    if (leaveTests) await expect(page.getByRole("checkbox", { name: "Select test Beta" })).toBeChecked();
    else await expect(page.getByRole("textbox", { name: "Request state" })).toHaveValue("Alpha request");
  });
}

test("reopening a test discards unsaved expectation edits and uses its saved expectation", async ({ page }) => {
  const open = page.getByRole("button", { name: "Open Beta in Build" });
  const run = page.getByRole("button", { name: "Run", exact: true });
  const save = page.getByRole("button", { name: "Save as test", exact: true });
  const minimum = page.getByPlaceholder("min", { exact: true });
  await open.click();
  await run.click();
  await save.click();
  await minimum.fill("0.11");
  await page.getByRole("tab", { name: /^Tests/ }).click();
  await open.click();
  await run.click();
  await save.click();
  await expect(minimum).toHaveValue("0.73");
});

for (const deleted of ["Alpha", "Beta"]) {
  test(`pending Open follows the refreshed catalog after deleting ${deleted}`, async ({ page }) => {
    await expect(page.getByRole("button", { name: "Open Alpha in Build" })).toBeVisible();
    let release;
    const waiting = new Promise((resolve) => {
      release = resolve;
    });
    await page.route("**/api/workbench/items/images", async (route) => {
      await waiting;
      await route.fulfill({ json: { images: fixtures[0].images } });
    });
    await page.route("**/api/workbench/items/delete", (route) => route.fulfill({ json: {} }));
    const fresh = { ...fixtures[0], name: "Alpha updated", state: "Refreshed request", images: null };
    await page.route("**/api/workbench/items", (route) =>
      route.fulfill({ json: { items: deleted === "Beta" ? [fresh] : [fixtures[1]] } }),
    );
    const requested = page.waitForRequest("**/api/workbench/items/images");
    await page.getByRole("button", { name: "Open Alpha in Build" }).click();
    await requested;
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: `Delete test ${deleted}` }).click();
    await expect(page.getByRole("button", { name: `Delete test ${deleted}`, exact: true })).toHaveCount(0);
    if (deleted === "Beta")
      await expect(page.getByRole("checkbox", { name: "Select test Alpha updated" })).toBeVisible();
    release();
    if (deleted === "Beta") {
      await expect(page.getByRole("textbox", { name: "Request state" })).toHaveValue("Refreshed request");
      await expect(page).toHaveURL(`${app.base}/workbench#build`);
    } else {
      await expect(page.getByRole("alert").filter({ hasText: "was removed before it could open" })).toBeVisible();
      await expect(page).toHaveURL(`${app.base}/workbench#tests`);
    }
  });
}
