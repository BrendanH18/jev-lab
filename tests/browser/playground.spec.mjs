import { expect, test } from "@playwright/test";
import { startBrowserApp } from "./app.mjs";

for (const width of [390, 1280]) {
  test(`clearing the playground while a request is pending at ${width}px`, async ({ page }) => {
    const app = await startBrowserApp(() => [500, {}]);
    try {
      await page.setViewportSize({ width, height: 850 });
      let finish;
      const responseReady = new Promise((resolve) => {
        finish = resolve;
      });
      await page.route("**/api/hello", async (route) => {
        await responseReady;
        await route.fulfill({ status: 500, json: { error: "Obsolete request failed" } });
      });
      await page.goto(app.base);
      await expect(page.locator("#play-status")).toContainText("Asking Jev");
      const input = page.getByLabel("Customer message");
      const finished = page.waitForResponse("**/api/hello");
      await input.fill("");
      finish();
      await finished;
      await expect(page.locator("#play-answers")).toHaveText("Enter a customer message.");
      await expect(page.locator(".toast.error")).toHaveCount(0);
      await expect(page.locator("#play-stats")).toBeEmpty();
    } finally {
      await app.close();
    }
  });
}

test("a disconnected playground opens quietly and validates the key field before connecting", async ({ page }) => {
  const app = await startBrowserApp(() => [500, {}]);
  const calls = [];
  try {
    page.on("request", (request) => calls.push(new URL(request.url()).pathname));
    await page.route("**/api/status", (route) => route.fulfill({ json: { configured: false } }));
    await page.goto(app.base);
    await expect(page.locator("#play-answers")).toContainText("Connect an API key");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(calls).not.toContain("/api/hello");

    await page.locator("#onboard").getByRole("button", { name: "Connect API key", exact: true }).click();
    const field = page.getByLabel("TypeSafe API key", { exact: true });
    await field.press("Enter");
    await expect(page.getByRole("alert")).toHaveText("Enter a TypeSafe API key.");
    await expect(field).toBeFocused();
    expect(calls).not.toContain("/api/key");
  } finally {
    await app.close();
  }
});
