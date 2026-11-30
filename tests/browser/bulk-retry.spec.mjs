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
  await page.getByRole("button", { name: "Raw JSON", exact: true }).click();
  await page
    .getByRole("textbox", { name: "Questions as JSON" })
    .fill(JSON.stringify({ __row: { type: "noul", instructions: "Does `text` ask for money back?" } })); // valid user id
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await page.getByRole("tab", { name: "Bulk", exact: true }).click();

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

  await table.getByText("Choose retry rows · 2 selected", { exact: true }).click();
  const filter = table.getByRole("combobox", { name: "Retry row filter" });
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

test("direct links reveal advanced tabs", async ({ page }) => {
  await page.goto(`${app.base}/workbench#toolbox`);
  await expect(page.getByRole("button", { name: "Advanced", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("tab", { name: "Toolbox", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("heading", { name: "Toolbox", exact: true })).toBeVisible();
});
