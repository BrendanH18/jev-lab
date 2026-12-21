import { expect, test } from "@playwright/test";
import { openMore, startBrowserApp, servedPath } from "./app.mjs";

let app;
let calls = 0;

test.beforeAll(async () => {
  app = await startBrowserApp(() => {
    calls++;
    return [500, { detail: { message: "This flow needs no model calls." } }];
  });
});

test.afterAll(async () => {
  await app?.close();
  expect(calls).toBe(0);
});

// What a Copy button wrote. The app's Permissions-Policy denies it clipboard-read, so a page of the stub reads it.
async function clipboardText(context) {
  const reader = await context.newPage();
  try {
    await reader.goto(app.stubUrl);
    return await reader.evaluate(() => navigator.clipboard.readText());
  } finally {
    await reader.close();
  }
}

async function allowClipboard(context) {
  await context.grantPermissions(["clipboard-write"], { origin: app.base });
  await context.grantPermissions(["clipboard-read"], { origin: app.stubUrl });
}

function deferredRequests(page) {
  const modules = [];
  page.on("request", (request) => {
    const path = servedPath(request.url());
    if (path.endsWith(".js")) modules.push(path);
  });
  return modules;
}

test("Build defers checkpoints and keeps edits when the tool loads", async ({ page }) => {
  const modules = deferredRequests(page);
  const checkpoints = "/js/workbench-build-checkpoints.js";
  await page.goto(`${app.base}/workbench`);
  const editor = page.getByRole("textbox", { name: "Request state" });
  await editor.fill('{"review": "Great coffee"}');
  await page.getByRole("button", { name: "Raw JSON", exact: true }).click();
  await page
    .getByRole("textbox", { name: "Questions as JSON" })
    .fill(JSON.stringify({ refund: { type: "noul", instructions: "Does the customer ask for a refund?" } }));
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  expect(modules).not.toContain(checkpoints);

  await openMore(page.getByText("Question tools", { exact: true }));
  await page.getByText(/^Question diff and checkpoints/).click();
  await expect(page.getByRole("heading", { name: /^Checkpoints/ })).toBeVisible();
  expect(modules.filter((path) => path === checkpoints)).toHaveLength(1);
  const instructions = page.getByRole("textbox", { name: "Instructions for refund", exact: true });
  await instructions.fill("Was the customer's order wrong?");
  await page.getByRole("button", { name: "Restore…", exact: true }).click();
  await expect(instructions).toHaveValue("Was the customer's order wrong?");
  await page.getByRole("button", { name: "Apply restore", exact: true }).click();
  await expect(instructions).toHaveValue("Does the customer ask for a refund?");
  await expect(editor).toHaveValue('{"review": "Great coffee"}');
});

test("Commands and shortcuts navigate without loading offline tools until needed", async ({ page }) => {
  const modules = deferredRequests(page);
  const toolbox = "/js/workbench-toolbox.js";
  await page.goto(`${app.base}/workbench`);
  await expect(page.getByRole("tab", { name: "Build" })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Alt+PageDown");
  await expect(page.getByRole("tab", { name: /^Tests/ })).toHaveAttribute("aria-selected", "true");

  const commands = page.getByRole("button", { name: "Commands" });
  await commands.click();
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette.getByRole("searchbox", { name: "Search commands" })).toBeFocused();
  await expect(palette.getByRole("option", { name: /Go to the Toolbox tab/ })).toBeVisible();
  expect(modules).not.toContain(toolbox);
  expect(modules).not.toContain("/js/workbench-build-checkpoints.js");
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
  await expect(commands).toBeFocused();

  await commands.click();
  await palette.getByRole("searchbox").fill("keyboard");
  await palette.getByRole("option", { name: /Show keyboard shortcuts/ }).click();
  const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(help).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(help).toHaveCount(0);

  await commands.click();
  await palette.getByRole("option", { name: /Go to the Toolbox tab/ }).click();
  await expect(page.getByRole("heading", { name: "Toolbox", exact: true })).toBeVisible();
  expect(modules.filter((path) => path === toolbox)).toHaveLength(1);
});

test("a fresh Toolbox link focuses the requested calculator and validates its inputs", async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 850 });
  await allowClipboard(context);
  const link = `${app.base}/workbench#toolbox/tb-sample-sizes/finite_batch_audit`;
  const withQuery = link.replace("#toolbox", "?source=fixture#toolbox");
  await page.goto(withQuery);
  await expect(page.getByRole("tab", { name: "Toolbox" })).toHaveAttribute("aria-selected", "true");
  const rows = page.getByLabel("Rows in the batch");
  await expect(rows).toBeFocused();
  await rows.fill("100");
  const rate = page.getByLabel("Error rate to rule out");
  await rate.fill("1");
  await page.getByRole("button", { name: "Calculate", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("strictly between 0 and 1");
  await rate.fill("0.1");
  await rate.press("Enter");
  await expect(page.getByRole("row").filter({ hasText: "Rows to audit (finite batch)" })).toContainText("25");
  await expect(page).toHaveURL(withQuery);
  await page.getByRole("button", { name: "Copy link", exact: true }).click();
  await expect.poll(() => clipboardText(context)).toBe(link);

  await page.goto(`${app.base}/workbench?source=fixture#toolbox`);
  await expect(rows).toHaveCount(0);
  await page.getByRole("button", { name: "Rows to audit from a finite batch" }).click();
  await expect(rows).toHaveValue("100");
  await page.getByRole("button", { name: "Wilson interval for a proportion" }).click();
  await expect(page.getByLabel("Successes (k)")).toBeFocused();
  await page.goBack();
  await expect(page).toHaveURL(withQuery);
  await expect(rows).toBeFocused();
  await page.goBack();
  await expect(rows).toHaveCount(0);
});

test("Page tools refresh on reopen and copy the displayed metrics", async ({ page, context }) => {
  await allowClipboard(context);
  await page.goto(`${app.base}/workbench`);
  const guide = page.locator("#workbench-guide");
  await guide.getByText(/Workbench guide · from questions/).click();
  const tools = guide.getByText("Page tools", { exact: true });
  const copy = guide.getByRole("button", { name: "Copy metrics", exact: true });
  const metric = (value) =>
    guide.getByRole("row", { name: /Areas with unsaved work/ }).getByRole("cell", { name: value, exact: true });
  const clipboard = () => clipboardText(context);
  await tools.click();
  await expect(metric("0")).toBeVisible();
  await page.getByRole("textbox", { name: "Request state" }).fill('{"review": "An unsaved edit"}');
  const displayed = await guide
    .getByRole("row", { name: /Areas with unsaved work/ })
    .getByRole("cell")
    .nth(1)
    // biome-ignore lint/performance/useDomNodeTextContent: Playwright's locator.innerText(), the text as shown
    .innerText();
  await copy.click();
  await expect.poll(clipboard).toContain(`Areas with unsaved work\t${displayed}\n`);
  await tools.click();
  await tools.click();
  await expect(metric("1")).toBeVisible();
  await copy.click();
  await expect.poll(clipboard).toContain("Areas with unsaved work\t1\n");
});
