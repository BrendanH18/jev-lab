import { expect, test } from "@playwright/test";
import { openMore, startBrowserApp } from "./app.mjs";

let app;
test.beforeAll(async () => {
  app = await startBrowserApp(({ questions }) => [
    200,
    {
      model: "jev-1.14.0",
      answers: Object.fromEntries(Object.keys(questions).map((id) => [id, { type: "noul", noul: 0.8 }])),
      usage: { input_tokens: 100, output_tokens: 1 },
    },
  ]);
});
test.afterAll(async () => {
  await app?.close();
});

async function chooseDraft(page, state) {
  const draft = {
    format: "jev-build-draft",
    version: 1,
    state,
    questions: { refund: { type: "noul", instructions: "Does the customer want a refund?" } },
    images: {},
  };
  await openMore(page.getByText("Drafts and state tools", { exact: true }));
  const choosing = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Restore Build draft" }).click();
  await (await choosing).setFiles({
    name: "request.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(draft)),
  });
}

async function restoreDraft(page, state) {
  await chooseDraft(page, state);
  await page.getByRole("button", { name: "Accept Build draft" }).click();
  await expect(page.getByRole("textbox", { name: "Request state" })).toHaveValue(String(state));
}

test("Build keeps scalar state types when restoring and downloading a draft", async ({ page }) => {
  await page.goto(`${app.base}/workbench#build`);
  for (const state of [false, 42, "42", '{"message":"hello"}', "[1,2]"]) {
    await restoreDraft(page, state);
    await page.getByRole("button", { name: "Format JSON", exact: true }).click();
    const downloading = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download Build draft" }).click();
    const stream = await (await downloading).createReadStream();
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    expect(JSON.parse(Buffer.concat(chunks).toString()).state).toBe(state);
  }
  await restoreDraft(page, false);
  await openMore(page.locator("summary").filter({ hasText: /^Images/ }));
  await page
    .getByRole("button", { name: /^Add sample:/ })
    .first()
    .click();
  const withPicture = JSON.parse(await page.getByRole("textbox", { name: "Request state" }).inputValue());
  expect(withPicture.text).toBe(false);
  expect(withPicture.photo).toMatch(/^photo-/);
});

test("Build rejects a draft with null state before offering to replace the request", async ({ page }) => {
  await page.goto(`${app.base}/workbench#build`);
  const editor = page.getByRole("textbox", { name: "Request state" });
  await editor.fill("Keep this request");
  const validated = page.waitForResponse("**/api/workbench/draft/validate");
  await chooseDraft(page, null);
  const response = await validated;
  expect(response.status()).toBe(400);
  expect(await response.json()).toMatchObject({ error: "state is required" });
  await expect(page.getByRole("button", { name: "Accept Build draft" })).toHaveCount(0);
  await expect(editor).toHaveValue("Keep this request");
});

test("structured instruction errors block a run and inline renames keep human expectations", async ({ page }) => {
  let calls = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/workbench/run") calls++;
  });
  await page.goto(`${app.base}/workbench#build`);
  await restoreDraft(page, "Refund the duplicate charge.");
  const instructions = page.getByRole("textbox", { name: "Instructions for refund", exact: true });
  await instructions.fill('{"guide":{"billing":true,"billing":false}}');
  const run = page.getByRole("button", { name: "Run", exact: true });
  await run.click();
  await expect(page.locator("#build-validation")).toContainText("repeats key “billing”");
  expect(calls).toBe(0);
  await instructions.fill('{"guide":{"billing":true}}');
  await run.click();
  const save = page.getByRole("button", { name: "Save as test", exact: true });
  await save.click();
  await page.getByPlaceholder("min", { exact: true }).fill("0.73");
  const id = page.getByRole("textbox", { name: "Question 1 id", exact: true });
  await id.fill("");
  await run.click();
  await expect(id).toHaveValue("");
  await expect(page.locator("#build-validation")).toContainText("nonempty id");
  expect(calls).toBe(1);
  await openMore(page.getByLabel("More for question refund", { exact: true }));
  page.once("dialog", (dialog) => dialog.accept("corrected"));
  await page.getByRole("button", { name: "Rename safely" }).click();
  await expect(id).toHaveValue("corrected");
  await id.fill("billing");
  await id.press("Tab");
  await run.click();
  await save.click();
  await expect(page.getByPlaceholder("min", { exact: true })).toHaveValue("0.73");
  await page.getByPlaceholder(/^Test name/).fill("Billing threshold");
  const saving = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/items"));
  await page.getByRole("button", { name: "Save to data/workbench/" }).click();
  expect((await saving).postDataJSON().expect).toEqual({ billing: { min: 0.73 } });
});

test("on a narrow screen Run stays in reach and brings its answers into view", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 850 });
  await page.goto(`${app.base}/workbench#build`);
  await restoreDraft(page, "Refund the duplicate charge.");
  const run = page.getByRole("button", { name: "Run", exact: true });
  await expect(run).toBeInViewport({ ratio: 1 });
  await run.click();
  await expect(page.locator("#build-answers .ans").first()).toBeInViewport();
  await expect(page.getByRole("heading", { name: "Answers", exact: true })).toBeInViewport();
});

test("invalid bounds and a colliding test name keep the authored Build draft available", async ({ page }) => {
  await page.goto(`${app.base}/workbench#build`);
  const itemsUrl = `${app.base}/api/workbench/items`;
  const seed = {
    name: "Refund check",
    state: "Original request",
    questions: { refund: { type: "noul", instructions: "Does the customer want a refund?" } },
    expect: { refund: { min: 0.8 } },
  };
  const token = await page.locator('meta[name="jev-csrf"]').getAttribute("content");
  const created = await page.request.post(itemsUrl, { data: seed, headers: { "X-Jev-Token": token } });
  expect(created.ok()).toBe(true);
  const { item: original } = await created.json();

  await restoreDraft(page, "Separate refund request");
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await page.getByRole("button", { name: "Save as test", exact: true }).click();
  const title = page.getByPlaceholder(/^Test name/);
  const notes = page.getByPlaceholder("Notes (optional)");
  const minimum = page.getByPlaceholder("min", { exact: true });
  const save = page.getByRole("button", { name: "Save to data/workbench/" });
  await title.fill("Refund, check!");
  await notes.fill("Keep this draft note");
  await minimum.fill("not a number");
  await save.click();
  await expect(page.getByRole("alert").filter({ hasText: "min must be a finite number" })).toBeVisible();
  await expect(minimum).toHaveValue("not a number");

  await minimum.fill("0.6");
  await save.click();
  await expect(page.getByRole("alert").filter({ hasText: "Choose a different test name" })).toBeVisible();
  await expect(title).toHaveValue("Refund, check!");
  await expect(notes).toHaveValue("Keep this draft note");
  await expect(minimum).toHaveValue("0.6");
  await expect(page.getByRole("textbox", { name: "Request state" })).toHaveValue("Separate refund request");

  await title.fill("Separate refund check");
  await save.click();
  await expect(page.getByText("Saved data/workbench/separate-refund-check.json", { exact: true })).toBeVisible();
  const { items } = await (await page.request.get(itemsUrl, { headers: { "X-Jev-Token": token } })).json();
  expect(items.find((item) => item.id === original.id)).toEqual(original);
  expect(items.find((item) => item.id === "separate-refund-check")).toMatchObject({
    state: "Separate refund request",
    notes: "Keep this draft note",
    expect: { refund: { min: 0.6 } },
  });
});
