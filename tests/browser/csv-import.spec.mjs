import { expect, test } from "@playwright/test";
import { startBrowserApp } from "./app.mjs";

let app;
test.beforeAll(async () => {
  app = await startBrowserApp(() => [500, {}]);
});
test.afterAll(async () => {
  await app?.close();
});

async function openImport(page, width, withQuestion = false) {
  await page.setViewportSize({ width, height: 850 });
  await page.goto(`${app.base}/workbench#build`);
  if (withQuestion) {
    await page.getByRole("button", { name: "Raw JSON", exact: true }).click();
    await page
      .getByRole("textbox", { name: "Questions as JSON" })
      .fill(JSON.stringify({ ready: { type: "noul", instructions: "Is the order ready?" } }));
    await page.getByRole("button", { name: "Apply", exact: true }).click();
  }
  await page.getByRole("tab", { name: "Bulk", exact: true }).click();
  await page.getByRole("button", { name: "Import CSV", exact: true }).click();
}

for (const width of [390, 1280]) {
  test(`the latest CSV file or paste controls which rows can be imported at ${width}px`, async ({ page }) => {
    await page.addInitScript(() => {
      window.reads = new Map();
      window.FileReader = class extends FileReader {
        readAsText(file) {
          window.reads.set(file.name, async (succeed) => {
            if (!succeed) {
              this.dispatchEvent(new Event("error"));
              return;
            }
            const loaded = new Promise((resolve) => this.addEventListener("loadend", () => resolve(), { once: true }));
            super.readAsText(file);
            await loaded;
          });
        }
      };
    });
    await openImport(page, width);
    const box = page.getByRole("textbox", { name: "CSV text" });
    const put = page.locator("#csv-put");
    const filename = page.locator("#csv-filename");
    const file = page.locator("#csv-import input[type=file]");
    const choose = (name) => file.setInputFiles({ name, mimeType: "text/csv", buffer: Buffer.from(`item\n${name}`) });
    const finish = (name, succeed) => page.evaluate(([n, ok]) => window.reads.get(n)(ok), [name, succeed]);

    await box.fill("item\nprevious beans");
    await expect(put).toBeEnabled();
    await choose("slow.csv");
    await expect(put).toBeDisabled();
    await expect(filename).toHaveText("Reading slow.csv…");
    await choose("new.csv");
    await finish("new.csv", true);
    await expect(put).toBeEnabled();
    await expect(filename).toHaveText("new.csv");
    await finish("slow.csv", true);
    await expect(box).toHaveValue("item\nnew.csv");
    await expect(filename).toHaveText("new.csv");

    await choose("unreadable.csv");
    await finish("unreadable.csv", false);
    await expect(page.getByRole("alert").filter({ hasText: "Could not read unreadable.csv" })).toBeVisible();
    await expect(filename).toHaveText("new.csv");
    await expect(put).toBeDisabled();
    const oldMapping = page.getByRole("combobox", { name: "Use for column item" });
    await expect(oldMapping).toBeDisabled();
    await page.locator("#csv-import").getByRole("button", { name: "Close" }).click();
    await page.getByRole("button", { name: "Import CSV", exact: true }).click();
    await expect(oldMapping).toBeDisabled();
    await expect(put).toBeDisabled();

    await choose("obsolete-error.csv");
    await box.fill("item\npasted beans");
    await finish("obsolete-error.csv", false);
    await expect(put).toBeEnabled();
    await expect(filename).toBeEmpty();
    await expect(page.getByText(/Could not read obsolete-error/)).toHaveCount(0);
    await choose("obsolete-success.csv");
    await box.fill("item\nfinal paste");
    await finish("obsolete-success.csv", true);
    await expect(put).toBeEnabled();
    await expect(box).toHaveValue("item\nfinal paste");
    await put.click();
    await expect(page.locator("#bulk-rows textarea")).toHaveValue('{"item":"final paste"}');
  });

  test(`rapid CSV label reassignment keeps the active column and row preview at ${width}px`, async ({ page }) => {
    await openImport(page, width, true);
    const box = page.getByRole("textbox", { name: "CSV text" });
    await box.fill("item,constructor,first,second\nbeans,original,yes,no");
    const result = page.locator("#csv-result");
    const first = result.getByRole("combobox", { name: "Use for column first" });
    const second = result.getByRole("combobox", { name: "Use for column second" });
    const preview = result.locator("details");
    await preview.locator("summary").click();
    const held = Promise.withResolvers();
    const routePattern = "**/api/workbench/import";
    let firstMapping;
    await page.route(
      routePattern,
      async (route) => {
        firstMapping = route.request().postDataJSON().columns;
        await held.promise;
        await route.continue();
      },
      { times: 1 },
    );
    const started = page.waitForRequest(routePattern);
    await first.selectOption("label:ready");
    await started;
    await second.focus();
    await second.selectOption("label:ready");
    await expect(page.locator("#csv-put")).toBeEnabled();
    await expect(second).toBeFocused();
    await expect(first).toHaveValue("skip");
    await expect(second).toHaveValue("label:ready");
    await expect(preview).toHaveJSProperty("open", true);
    await expect(preview.locator("pre")).toContainText('"ready":false');
    expect(firstMapping.constructor).toBe("state");
    const superseded = page.waitForResponse(routePattern);
    held.resolve();
    await superseded;
    await expect(first).toHaveValue("skip");

    const next = Promise.withResolvers();
    await page.route(
      routePattern,
      async (route) => {
        await next.promise;
        await route.continue();
      },
      { times: 1 },
    );
    await first.selectOption("state");
    await box.focus();
    next.resolve();
    await expect(page.locator("#csv-put")).toBeEnabled();
    await expect(box).toBeFocused();
    await expect(preview).toHaveJSProperty("open", true);
    const original = await box.inputValue();
    await box.fill(original.split("\n")[0]);
    await expect(preview).toHaveCount(0);
    await expect(page.locator("#csv-put")).toHaveText("Put 0 rows in the rows box");
    await box.fill(original);
    await expect(preview).toHaveJSProperty("open", true);
    await expect(box).toBeFocused();
    await page.locator("#csv-put").click();
    expect(JSON.parse(await page.locator("#bulk-rows textarea").inputValue())).toEqual({
      item: "beans",
      constructor: "original",
      first: "yes",
      _expect: { ready: false },
    });
  });
}
