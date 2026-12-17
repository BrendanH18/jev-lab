import { expect, test } from "@playwright/test";
import { startBrowserApp } from "./app.mjs";

const answered = "Please refund my duplicate charge.";
const toRetry = "Could you send a replacement for my damaged bag?";
const stillPending = "When will my order arrive?";
const calls = [];
const failing = new Set([toRetry, stillPending]);
let app;

test.beforeAll(async () => {
  app = await startBrowserApp(({ state }) => {
    calls.push(state);
    if (failing.has(state.text)) return [422, { detail: { message: "Stub row failure" } }];
    return [
      200,
      {
        model: "jev-1.14.0",
        answers: { __row: { type: "noul", noul: state.text === answered ? 0.9 : 0.7 } },
        usage: { input_tokens: 100, output_tokens: 1 },
      },
    ];
  });
});

test.afterAll(async () => {
  await app?.close();
});

async function chooseRefundQuestion(page) {
  await page.getByRole("button", { name: "Raw JSON", exact: true }).click();
  await page
    .getByRole("textbox", { name: "Questions as JSON" })
    .fill(JSON.stringify({ __row: { type: "noul", instructions: "Does `text` ask for money back?" } })); // valid user id
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await page.getByRole("tab", { name: "Bulk", exact: true }).click();
}

test("Bulk retries only the selected unanswered row and keeps human labels and drafts", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });

  await page.goto(`${app.base}/workbench#build`);
  const basic = page.getByRole("button", { name: "Basic", exact: true });
  const advanced = page.getByRole("button", { name: "Advanced", exact: true });
  const tabs = page.getByRole("tablist", { name: "Workbench sections" });
  await expect(basic).toHaveAttribute("aria-pressed", "true");
  await expect(tabs.getByRole("tab")).toHaveText(["Build", "Bulk"]);
  await chooseRefundQuestion(page);

  const input = [
    { text: answered, _expect: { __row: true } },
    { text: toRetry, _expect: { __row: false } },
    { text: stillPending },
  ]
    .map((row) => JSON.stringify(row))
    .join("\n");
  const rows = page.locator("#bulk-rows").getByRole("textbox");
  await rows.fill('[null, "", false, 0]');
  await expect(page.locator("#bulk-row-count")).toHaveText("Rows · 2");
  await expect(page.locator("#bulk-run")).toHaveText("Run 2 rows");
  await rows.fill("");
  await expect(page.locator("#bulk-run")).toBeDisabled();
  await rows.fill(input);
  await expect(page.locator("#bulk-row-count")).toHaveText("Rows · 3");
  await expect(page.locator("#bulk-run")).toHaveText("Run 3 rows");
  await page.getByRole("button", { name: "Label missing rows" }).click();
  const draft = page.getByRole("combobox", { name: "Label __row for row 3" });
  await draft.selectOption("no");

  await page.locator("#bulk-run").click();
  const table = page.locator("#bulk-table");
  await expect(table.getByRole("heading", { name: "1 of 3 rows" })).toBeVisible();
  expect(calls).toHaveLength(3);
  expect(calls).toEqual(expect.arrayContaining([answered, toRetry, stillPending].map((text) => ({ text }))));
  await expect(table.getByRole("combobox", { name: "Label for row 1" })).toHaveValue("yes");
  await expect(draft).toHaveValue("no");

  await expect(page.getByRole("heading", { name: "Policy", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Calibrate", exact: true })).toHaveCount(0);
  await expect(table.getByRole("columnheader", { name: "route", exact: true })).toHaveCount(0);
  await advanced.click();
  await expect(advanced).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("heading", { name: "Calibrate", exact: true })).toBeVisible();
  await expect(table.getByRole("columnheader", { name: "route", exact: true })).toBeVisible();
  await tabs.getByRole("tab", { name: "Compare", exact: true }).click();
  await basic.click();
  await expect(page).toHaveURL(`${app.base}/workbench#build`);
  await tabs.getByRole("tab", { name: "Build", exact: true }).press("ArrowRight");
  await expect(tabs.getByRole("tab", { name: "Bulk", exact: true })).toBeFocused();
  await expect(table.getByRole("heading", { name: "1 of 3 rows" })).toBeVisible();
  await expect(rows).toHaveValue(input);
  await expect(draft).toHaveValue("no");
  expect(calls).toHaveLength(3);

  // The spend preview moves the chooser down a line when it arrives, so wait for it before pressing.
  await expect(table.getByText(/^2 calls · ≤ /)).toBeVisible();
  // Every request refreshes the status a moment later. A refresh while the mouse button is down keeps the click.
  await table.getByText("Choose retry rows · 2 selected", { exact: true }).hover();
  await page.mouse.down();
  await page.evaluate(async () => {
    const loaded = performance.getEntriesByType("resource").find(({ name }) => name.endsWith("/js/common.js"));
    const { refreshStatus } = await import(loaded.name);
    await refreshStatus();
  });
  await page.mouse.up();
  const filter = table.getByRole("combobox", { name: "Retry row filter" });
  await expect(filter).toBeVisible();
  await filter.focus();
  await filter.selectOption("failed");
  await expect(filter).toBeFocused();
  const third = table.getByRole("checkbox", { name: "Retry row 3" });
  await third.press("Space");
  await expect(third).toBeFocused();
  await expect(third).not.toBeChecked();
  failing.clear();
  await table.getByRole("button", { name: "Retry 1 selected row" }).click();

  await expect(table.getByRole("heading", { name: "2 of 3 rows" })).toBeVisible();
  await expect(table.getByRole("row").filter({ hasText: answered }).getByText("90%", { exact: true })).toBeVisible();
  await expect(table.getByRole("row").filter({ hasText: toRetry }).getByText("70%", { exact: true })).toBeVisible();
  await expect(table.getByRole("checkbox", { name: "Retry row 3" })).not.toBeChecked();
  await expect(table.getByRole("combobox", { name: "Label for row 1" })).toHaveValue("yes");
  await expect(table.getByRole("combobox", { name: "Label for row 2" })).toHaveValue("no");
  const sort = table.getByRole("button", { name: "Sort by __row", exact: true });
  const header = table.getByRole("columnheader", { name: "Sort by __row", exact: true });
  const numbers = table.locator("tbody tr td:first-child");
  await sort.press("Enter");
  await expect(sort).toBeFocused();
  await expect(header).toHaveAttribute("aria-sort", "descending");
  await expect(numbers).toHaveText(["1", "2", "3"]);
  await sort.press("Space");
  await expect(header).toHaveAttribute("aria-sort", "ascending");
  await expect(numbers).toHaveText(["2", "1", "3"]);
  await table.getByRole("button", { name: "Sort by row number" }).press("Enter");
  await expect(numbers).toHaveText(["3", "2", "1"]);
  await expect(rows).toHaveValue(input);
  await expect(draft).toHaveValue("no");
  expect(calls.slice(3)).toEqual([{ text: toRetry }]);
  await table.getByRole("combobox", { name: "Label for row 2" }).selectOption("yes");
  await table.getByRole("button", { name: "Keep labels in rows" }).click();
  const kept = (await rows.inputValue()).split("\n").map((line) => JSON.parse(line));
  expect(kept).toEqual([
    { text: answered, _expect: { __row: true } },
    { text: toRetry, _expect: { __row: true } },
    { text: stillPending },
  ]);
  expect(errors).toEqual([]);
});

const row = (label) => JSON.stringify({ text: answered, _expect: { __row: label } });

async function firstRun(page) {
  await page.goto(`${app.base}/workbench#build`);
  await chooseRefundQuestion(page);
  const rows = page.locator("#bulk-rows textarea");
  const run = page.locator("#bulk-run");
  const table = page.locator("#bulk-table");
  const label = table.getByRole("combobox", { name: "Label for row 1" });
  await rows.fill(row(true));
  await run.click();
  await expect(table.getByText("Right", { exact: true })).toBeVisible();
  return { rows, run, table, label, paid: calls.length };
}

test("Bulk keeps a correction in the editor after canceling the spend prompt", async ({ page }) => {
  const { rows, run, table, label, paid } = await firstRun(page);
  await label.selectOption("no");
  await expect(table.getByText("Wrong", { exact: true })).toBeVisible();
  await page.route("**/api/workbench/estimate", (route) =>
    route.fulfill({ json: { calls: 1, usd: 1, remaining_usd: 0, fits: false } }),
  );
  await Promise.all([page.waitForEvent("dialog").then((dialog) => dialog.dismiss()), run.click()]);
  await expect(run).toBeEnabled();
  await rows.press("Control+End");
  await rows.press("Enter");
  await expect(rows).toHaveValue(`${row(false)}\n`);
  expect(calls).toHaveLength(paid);
});

// Delay the explicit preview or paid reply while a correction is made in the previous results.
async function correctDuringRerun(page, endpoint, changedRows = false) {
  const batch = await firstRun(page);
  const { rows, run, table, label } = batch;
  if (changedRows) await rows.fill("Where is my shipment?");
  const pending = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route(`**/api/workbench/${endpoint}`, async (route) => {
    if (!route.request().postDataJSON().model) return route.continue(); // automatic preview
    const response = await route.fetch();
    const json = await response.json();
    if (endpoint === "bulk") json.results[0].answers.__row.noul = 0.8; // distinguish the new answer
    pending.resolve();
    await release.promise;
    await route.fulfill({ response, json });
  });
  await run.click();
  await pending.promise;
  try {
    await label.selectOption("no");
    await expect(table.getByText("Wrong", { exact: true })).toBeVisible();
  } finally {
    release.resolve();
  }
  await expect(run).toBeEnabled();
  return batch;
}

test("Bulk stops before spending when a label changes during the preview", async ({ page }) => {
  const { label, paid } = await correctDuringRerun(page, "estimate");
  await expect(label).toHaveValue("no");
  expect(calls).toHaveLength(paid);
});

test("Bulk scores a fresh answer against the correction made during the run", async ({ page }) => {
  const { rows, table, label } = await correctDuringRerun(page, "bulk");
  await expect(table.getByText("80%", { exact: true })).toBeVisible();
  await expect(label).toHaveValue("no");
  await expect(table.getByText("Wrong", { exact: true })).toBeVisible();
  await table.getByRole("button", { name: "Keep labels in rows" }).click();
  await expect(rows).toHaveValue(row(false));
});

test("Bulk keeps a pending correction with its original row when rerunning different rows", async ({ page }) => {
  const { rows, table, label } = await correctDuringRerun(page, "bulk", true);
  await expect(page.getByRole("alert")).toContainText("Bulk finished for an earlier request");
  await expect(table).toContainText(answered);
  await expect(label).toHaveValue("no");
  await expect(rows).toHaveValue("Where is my shipment?");
});

test("direct links reveal advanced tabs", async ({ page }) => {
  await page.goto(`${app.base}/workbench#toolbox`);
  await expect(page.getByRole("button", { name: "Advanced", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("tab", { name: "Toolbox", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("heading", { name: "Toolbox", exact: true })).toBeVisible();
});
