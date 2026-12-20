import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { openMore, startBrowserApp } from "./app.mjs";

let app;
test.beforeAll(async () => {
  app = await startBrowserApp(() => [500, { detail: "Unexpected model call" }]);
});
test.afterAll(async () => {
  await app?.close();
});

test("Build restores the image format and draws only unambiguous box answers", async ({ page }) => {
  const png = await readFile(new URL("../../static/img/samples/torn-bag.png", import.meta.url));
  const draft = {
    format: "jev-build-draft",
    version: 1,
    state: { before: "photo12", after: "photo123" },
    questions: {
      damage: { type: "box", instructions: { photo12: "Find the tear in photo123." } },
      comparison: { type: "box", instructions: "Find the tear in `before` and `after`." },
    },
    images: { photo12: { sample: "intact-bag" }, photo123: { format: "png", data_base64: png.toString("base64") } },
  };
  await page.goto(`${app.base}/workbench#build`);
  await openMore(page.getByText("Drafts and state tools", { exact: true }));
  const choosing = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Restore Build draft" }).click();
  await (await choosing).setFiles({
    name: "bag.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(draft)),
  });
  await page.getByRole("button", { name: "Accept Build draft" }).click();
  await expect(page.getByText("Upload · PNG", { exact: true })).toBeVisible();

  const box = { type: "box", box: { left: 0.2, top: 0.1, right: 0.4, bottom: 0.6 }, confidence: 0.9 };
  await page.route("**/api/workbench/run", (route) =>
    route.fulfill({
      json: {
        answers: { damage: box, comparison: box },
        trace: { request: route.request().postDataJSON() },
        meta: { question_count: 2, input_tokens: 30, cost_usd: 0.0001, latency_ms: 40 },
      },
    }),
  );
  await page.getByRole("button", { name: "Run", exact: true }).click();
  const preview = page.locator(".box-views");
  await expect(preview.locator("figcaption")).toContainText("1 Box answer on photo123");
  await expect(preview.locator(".photo-box")).toHaveText(["damage · 90%"]);
  await expect(preview).toContainText("Not drawn: comparison");
});
