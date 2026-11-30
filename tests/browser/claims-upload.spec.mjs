import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { startBrowserApp } from "./app.mjs";

test("choosing a sample supersedes a photo still decoding", async ({ page }) => {
  const app = await startBrowserApp(() => [500, {}]);
  try {
    await page.addInitScript(() => {
      const decode = window.createImageBitmap.bind(window);
      window.createImageBitmap = async (...args) => {
        await new Promise((resolve) => {
          window.releaseDecode = resolve;
        });
        const bitmap = await decode(...args);
        window.decodeFinished = true;
        return bitmap;
      };
    });
    await page.goto(`${app.base}/claims`);
    await page
      .locator('input[type="file"]')
      .setInputFiles(fileURLToPath(new URL("../../static/img/samples/intact-bag.png", import.meta.url)));
    await expect(page.getByRole("button", { name: "Preparing photo…" })).toBeDisabled();
    const sample = page.locator(".thumb").last();
    await sample.click();
    await page.evaluate(() => window.releaseDecode());
    await page.waitForFunction(() => window.decodeFinished);
    await expect(sample).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("button", { name: "Check claim" })).toBeEnabled();
    await expect(page.locator(".picked")).toContainText("Sample drawing:");
  } finally {
    await app.close();
  }
});
