import { expect, test } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { openMore, startBrowserApp } from "./app.mjs";

const fixtures = [
  { id: "alpha", name: "Alpha", state: "Alpha request", images: { "photo-1": { sample: "intact-bag" } } },
  { id: "beta", name: "Beta", state: "Beta request" },
].map((item) => ({
  ...item,
  questions: { refund: { type: "noul", instructions: "Is a refund requested?" } },
  expect: { refund: { min: 0.73 } },
}));

let app;
let modelCalls = 0;
test.beforeAll(async () => {
  app = await startBrowserApp(() => {
    modelCalls++;
    return [
      200,
      {
        model: "jev-1.14.0",
        answers: { refund: { type: "noul", noul: 0.8 } },
        usage: { input_tokens: 100, output_tokens: 1 },
      },
    ];
  });
});
test.afterAll(async () => {
  await app?.close();
});
test.beforeEach(async ({ page }) => {
  await page.route("**/api/workbench/items", (route) => route.fulfill({ json: { items: fixtures } }));
  await page.goto(`${app.base}/workbench#tests`);
});

test("keyboard focus follows the saved test list as selected rows leave the active filter", async ({ page }) => {
  await openMore(page.getByText("Filters and sorting", { exact: true }));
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

test("confirming replacement discards expectation edits and uses the saved expectation", async ({ page }) => {
  const open = page.getByRole("button", { name: "Open Beta in Build" });
  const run = page.getByRole("button", { name: "Run", exact: true });
  const save = page.getByRole("button", { name: "Save as test", exact: true });
  const minimum = page.getByPlaceholder("min", { exact: true });
  await open.click();
  await run.click();
  await save.click();
  await minimum.fill("0.11");
  await page.getByRole("tab", { name: /^Tests/ }).click();
  page.once("dialog", (dialog) => dialog.accept());
  await open.click();
  await run.click();
  await save.click();
  await expect(minimum).toHaveValue("0.73");
});

async function shareTests(page, items) {
  await page.unroute("**/api/workbench/items");
  const token = await page.locator('meta[name="jev-csrf"]').getAttribute("content");
  for (const data of items) {
    await expect(
      await page.request.post(`${app.base}/api/workbench/items`, { headers: { "X-Jev-Token": token }, data }),
    ).toBeOK();
  }
  await page.reload();
  const other = await page.context().newPage();
  await other.goto(page.url());
  return other;
}

const button = (tab, name) => tab.getByRole("button", { name, exact: true });
const save = (tab) => button(tab, "Save to data/workbench/");
const minimum = (tab) => tab.getByPlaceholder("min", { exact: true });

async function editTest(tab, name) {
  await button(tab, `Open ${name} in Build`).click();
  await button(tab, "Run").click();
  await button(tab, "Save as test").click();
}

test("a stale Tests tab keeps draft expectations until the newer test is reopened", async ({ page }) => {
  const other = await shareTests(page, [{ ...fixtures[1], id: "shared", name: "Shared" }]);
  await editTest(page, "Shared");
  await minimum(page).fill("0.11");
  await editTest(other, "Shared");
  await other.getByPlaceholder(/^Test name/).fill("Updated");
  await minimum(other).fill("0.93");
  await save(other).click();
  await expect(save(other)).toHaveCount(0);

  await save(page).click();
  await expect(page.getByRole("alert").filter({ hasText: /changed or was deleted/i })).toBeVisible();
  await expect(minimum(page)).toHaveValue("0.11");
  // The catalog can refresh while the editor still holds the original version.
  await page.getByRole("tab", { name: /^Tests/ }).click();
  await expect(button(page, "Open Updated in Build")).toBeVisible();
  await page.getByRole("tab", { name: "Build", exact: true }).click();
  const retry = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/workbench/items"));
  await save(page).click();
  expect((await retry).status()).toBe(400);
  await page.getByRole("tab", { name: /^Tests/ }).click();
  page.once("dialog", (dialog) => dialog.dismiss());
  await button(page, "Open Updated in Build").click();
  await expect(page).toHaveURL(`${app.base}/workbench#tests`);
  await page.getByRole("tab", { name: "Build", exact: true }).click();
  await expect(minimum(page)).toHaveValue("0.11");
  await minimum(page).fill("0.12");
  await page.getByRole("tab", { name: /^Tests/ }).click();
  page.once("dialog", (dialog) => dialog.accept());
  await editTest(page, "Updated");
  await expect(minimum(page)).toHaveValue("0.93");
});

test("a stale Tests tab cannot run a partial selection, delete a newer test or open mismatched pictures", async ({
  page,
}) => {
  const other = await shareTests(page, [{ ...fixtures[0], state: "Inspect photo-1" }, fixtures[1]]);
  for (const name of ["Alpha", "Beta"]) await page.getByRole("checkbox", { name: `Select test ${name}` }).check();
  other.once("dialog", (dialog) => dialog.accept());
  await button(other, "Delete test Beta").click();
  await expect(button(other, "Delete test Beta")).toHaveCount(0);
  const before = modelCalls;
  await button(page, "Run selected (2)").click();
  await expect(page.getByRole("alert").filter({ hasText: /changed or was deleted/i })).toBeVisible();
  await expect(button(page, "Run selected (1)")).toBeEnabled();
  expect(modelCalls).toBe(before);
  await button(page, "Run selected (1)").click();
  const passed = page.getByText(/^1 passed · 0 failed · 0 errors · \d+ not run$/);
  await expect(passed).toBeVisible();
  expect(modelCalls).toBe(before + 1);

  await editTest(other, "Alpha");
  await other.getByPlaceholder(/^Test name/).fill("Renamed");
  await save(other).click();
  await expect(save(other)).toHaveCount(0);
  page.once("dialog", (dialog) => dialog.accept());
  await button(page, "Delete test Alpha").click();
  await expect(button(page, "Open Renamed in Build")).toBeVisible();
  await expect(passed).toHaveCount(0);

  await button(other, "Save as test").click();
  await other.getByPlaceholder(/^Test name/).fill("Latest");
  await save(other).click();
  await expect(save(other)).toHaveCount(0);
  const images = page.waitForResponse("**/api/workbench/items/images");
  await button(page, "Open Renamed in Build").click();
  expect((await images).status()).toBe(400);
  await expect(button(page, "Open Latest in Build")).toBeVisible();
  await expect(page).toHaveURL(`${app.base}/workbench#tests`);
});

test("a legacy empty expectation stays unchecked in the catalog and when reopened in Build", async ({ page }) => {
  await page.unroute("**/api/workbench/items");
  const token = await page.locator('meta[name="jev-csrf"]').getAttribute("content");
  const saved = await page.request.post(`${app.base}/api/workbench/items`, {
    headers: { "X-Jev-Token": token },
    data: { ...fixtures[1], id: "legacy-unchecked", name: "Legacy unchecked", expect: { refund: {} } },
  });
  expect(saved.ok()).toBe(true);
  await page.reload();
  await expect(page.getByText("1 questions · 0 expectations", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Open Legacy unchecked in Build" }).click();
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await page.getByRole("button", { name: "Save as test", exact: true }).click();
  await expect(page.getByText("This answer is unchecked.")).toBeVisible();
  await expect(page.getByPlaceholder("min", { exact: true })).toHaveCount(0);
  const update = page.waitForResponse(
    (response) => response.request().method() === "POST" && response.url().endsWith("/api/workbench/items"),
  );
  await page.getByRole("button", { name: "Save to data/workbench/" }).click();
  expect(await (await update).json()).toMatchObject({ item: { id: "legacy-unchecked", expect: {} } });
});

test("Build repairs malformed saved expectations without running the model", async ({ page }) => {
  const malformed = {
    ...fixtures[1],
    id: "legacy-repair",
    name: "Legacy repair",
    expect: { refund: { minimum: 0.6 } },
  };
  let runCalls = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/workbench/run") runCalls++;
  });
  await page.unroute("**/api/workbench/items");
  await mkdir(app.workbenchDir, { recursive: true });
  await writeFile(`${app.workbenchDir}/legacy-repair.json`, JSON.stringify(malformed));
  await page.route("**/api/workbench/estimate", (route) =>
    route.fulfill({ json: { calls: 0, usd: 0, fits: true, preview_revision: "saved-tests-revision" } }),
  );
  const error = "Question 'refund' has an invalid expectation: 'minimum' is not a supported noul check";
  let delayed = null;
  await page.route("**/api/workbench/items/run", async (route) => {
    if (delayed) await delayed;
    await route.fulfill({ json: { runs: [{ id: malformed.id, ok: false, error }] } });
  });
  await page.reload();
  const run = page.getByRole("button", { name: "Run test Legacy repair" });
  await run.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: error })).toBeVisible();
  await expect(run).toBeFocused();
  await openMore(page.getByText("Filters and sorting", { exact: true }));
  for (const [filter, value] of [
    ["Search saved tests", "Legacy"],
    ["Exclude saved tests", "absent"],
    ["Test ID prefix", "legacy"],
    ["Test question ID", "refund"],
  ]) {
    const { promise, resolve } = Promise.withResolvers();
    delayed = promise;
    const pendingRun = page.waitForRequest("**/api/workbench/items/run");
    await run.press("Enter");
    const input = page.getByRole("searchbox", { name: filter });
    try {
      await pendingRun;
      await input.fill(value);
      await input.evaluate((element) => element.setSelectionRange(2, 4));
    } finally {
      resolve();
    }
    await expect(run).toBeEnabled();
    await expect(input).toBeFocused();
    await expect(input).toHaveJSProperty("selectionStart", 2);
    await expect(input).toHaveJSProperty("selectionEnd", 4);
  }
  await page.getByRole("button", { name: "Open Legacy repair in Build" }).click();
  await page.getByRole("button", { name: "Repair expectations", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Saved expectations JSON" });
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue(JSON.stringify(malformed.expect, null, 2));
  await expect(page.getByText(error, { exact: true })).toBeVisible();
  await editor.fill('{"refund":{"min":0.6}}');
  const response = page.waitForResponse(
    (result) => result.request().method() === "POST" && result.url().endsWith("/api/workbench/items"),
  );
  await page.getByRole("button", { name: "Save to data/workbench/" }).click();
  expect(await (await response).json()).toMatchObject({
    item: { id: malformed.id, expect: { refund: { min: 0.6 } } },
  });
  await expect(editor).toHaveCount(0);
  expect(runCalls).toBe(0);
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
