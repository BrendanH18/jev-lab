import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { fakeAnswers, startBrowserApp } from "./app.mjs";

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
    await expect(page.locator("#result figcaption")).toContainText("Sample drawing:");
  } finally {
    await app.close();
  }
});

function startClaimsApp() {
  return startBrowserApp(({ questions }) => {
    const picks = { tool: "refund_order", "refund.order": "A-1041", "refund.reason": "damaged" };
    const answers = fakeAnswers(questions, { picks, score: 2, noul: 0.9 });
    return [200, { model: "jev-1.14.0", answers, usage: { input_tokens: 100, output_tokens: 10 } }];
  });
}

for (const width of [390, 1280]) {
  test(`Claims reconciles a refund from another tab at ${width}px`, async ({ page, context }) => {
    const app = await startClaimsApp();
    const dispatch = await context.newPage();
    try {
      await page.setViewportSize({ width, height: 850 });
      await page.goto(`${app.base}/claims`);
      const order = page.getByRole("combobox", { name: "Order" });
      const refunded = page.locator(".order-facts dt:has-text('Refunded') + dd");
      const note = "A bag arrived open.";
      await expect(order).toHaveValue("A-1041");
      await expect(refunded).toHaveText("No");
      await page.getByRole("textbox", { name: "Customer's note" }).fill(note);

      await dispatch.goto(`${app.base}/dispatch`);
      await dispatch.getByRole("button", { name: "refund maya's order, the bag arrived torn open" }).click();
      await dispatch.getByRole("button", { name: "Run command" }).click();
      await expect(dispatch.locator("#read")).toContainText("Executed");

      await page.bringToFront();
      const run = page.getByRole("button", { name: "Check claim" });
      await run.click();
      await expect(page.locator("#result .decision")).toContainText("Reject claim");
      await expect(page.locator("#result .reasons")).toContainText("Already refunded");
      await expect(refunded).toHaveText("Yes");
      await expect(order).toHaveValue("A-1041");
      await expect(page.getByRole("textbox", { name: "Customer's note" })).toHaveValue(note);
      await expect(page.getByRole("button", { name: /^Sample: / }).first()).toHaveAttribute("aria-pressed", "true");
      await expect(run).toBeFocused();
      await order.selectOption("A-1042");
      await expect(refunded).toHaveText("No");
      await order.selectOption("A-1041");
      await expect(refunded).toHaveText("Yes");
    } finally {
      await dispatch.close();
      await app.close();
    }
  });
}

test("Claims can retry a failed policy decision without paying to read the photo again", async ({ page }) => {
  const app = await startClaimsApp();
  try {
    await page.setViewportSize({ width: 390, height: 840 });
    await page.goto(`${app.base}/claims`);
    let calls = 0;
    page.on("request", (r) => {
      if (r.url().endsWith("/api/claims/check")) calls++;
    });
    const note = page.getByRole("textbox", { name: "Customer's note" });
    const run = page.getByRole("button", { name: "Check claim" });
    await note.fill("🌱".repeat(2001));
    await run.click();
    await expect(note).toHaveJSProperty("validationMessage", "Use 2,000 characters or fewer for the customer’s note.");
    expect(calls).toBe(0);
    await note.fill("🌱".repeat(2000));
    const checked = page.waitForResponse("**/api/claims/check");
    await run.click();
    expect((await checked).status()).toBe(200);
    await expect(run).toBeFocused();
    const decision = page.getByRole("heading", { name: "Claim decision" });
    await expect(decision).toBeVisible();
    let failDecision;
    const fail = new Promise((resolve) => {
      failDecision = resolve;
    });
    await page.route(
      "**/api/claims/decide",
      async (route) => {
        await fail;
        await route.fulfill({ status: 503, json: { error: "Replay unavailable" } });
      },
      { times: 1 },
    );
    const reset = page.getByRole("button", { name: "Reset to defaults" });
    const pending = page.waitForRequest("**/api/claims/decide");
    await reset.click();
    await pending;
    await expect(reset).toBeFocused();
    await expect(run).toBeDisabled();
    await run.evaluate((button) => button.click());
    failDecision();
    await expect(page.getByRole("alert")).toContainText("Replay unavailable");
    await expect(decision).toHaveCount(0);
    await expect(run).toBeDisabled();
    await run.evaluate((button) => button.click());
    await page.getByRole("button", { name: "Apply current policy without a Jev call" }).click();
    await expect(decision).toBeVisible();
    expect(calls).toBe(1);
    await page.route(
      "**/api/claims/decide",
      (route) => route.fulfill({ status: 503, json: { error: "Policy still unavailable" } }),
      { times: 1 },
    );
    await reset.click();
    await expect(page.getByRole("alert").filter({ hasText: "Policy still unavailable" })).toBeVisible();
    await expect(run).toBeDisabled();
    await note.fill("The replacement bag arrived damaged.");
    await expect(run).toBeEnabled();
    const replacement = page.waitForResponse("**/api/claims/check");
    await run.click();
    expect((await replacement).status()).toBe(200);
    await expect(decision).toBeVisible();
    expect(calls).toBe(2);
    const order = page.getByRole("combobox", { name: "Order" });
    await order.selectOption({ index: 1 });
    await expect(order).toBeFocused();
    const sample = page.locator(".thumb").last();
    await sample.press("Enter");
    await expect(sample).toBeFocused();
    await page.locator("#claim-form .chip").last().press("Enter");
    await expect(note).toBeFocused();
  } finally {
    await app.close();
  }
});

test("equivalent claim inputs preserve the saved answers and the free retry", async ({ page }) => {
  const app = await startClaimsApp();
  try {
    await page.goto(`${app.base}/claims`);
    let calls = 0;
    page.on("request", (r) => {
      if (r.url().endsWith("/api/claims/check")) calls++;
    });
    const run = page.getByRole("button", { name: "Check claim" });
    const decision = page.getByRole("heading", { name: "Claim decision" });
    const retry = page.getByRole("button", { name: "Apply current policy without a Jev call" });
    const reset = page.getByRole("button", { name: "Reset to defaults" });
    await page.route("**/api/claims/decide", (route) =>
      route.fulfill({ status: 503, json: { error: "Replay unavailable" } }),
    );
    await run.click();
    await expect(decision).toBeVisible();
    await reset.click();
    await expect(retry).toBeVisible();
    await page.locator(".thumb[aria-pressed=true]").click();
    await expect(retry).toBeVisible();
    await expect(run).toBeDisabled();
    const note = page.getByRole("textbox", { name: "Customer's note" });
    await note.fill(` ${await note.inputValue()}\n`);
    await page.locator("#claim-form .chip").first().click();
    await expect(retry).toBeVisible();
    await expect(run).toBeDisabled();
    expect(calls).toBe(1);

    const file = page.locator('input[type="file"]');
    const path = fileURLToPath(new URL("../../static/img/samples/intact-bag.png", import.meta.url));
    await file.setInputFiles(path);
    await expect(page.locator("#result figcaption")).toContainText("intact-bag.png");
    await run.click();
    await expect(decision).toBeVisible();
    await reset.click();
    await expect(retry).toBeVisible();
    await file.setInputFiles(path);
    await expect(page.getByRole("button", { name: "Preparing photo…" })).toHaveCount(0);
    await expect(retry).toBeVisible();
    await expect(run).toBeDisabled();
    expect(calls).toBe(2);
  } finally {
    await app.close();
  }
});

test("finishing photo preparation preserves the customer's note selection", async ({ page }) => {
  const app = await startBrowserApp(() => [500, {}]);
  try {
    await page.addInitScript(() => {
      const decode = window.createImageBitmap.bind(window);
      window.createImageBitmap = async (...args) => {
        await new Promise((resolve) => {
          window.releaseDecode = resolve;
        });
        return decode(...args);
      };
    });
    await page.goto(`${app.base}/claims`);
    await page
      .locator('input[type="file"]')
      .setInputFiles(fileURLToPath(new URL("../../static/img/samples/intact-bag.png", import.meta.url)));
    const note = page.getByRole("textbox", { name: "Customer's note" });
    await note.fill("I found broken beans in the bag.");
    await note.evaluate((el) => el.setSelectionRange(8, 14));
    await page.evaluate(() => window.releaseDecode());
    await expect(page.locator("#result figcaption")).toContainText("intact-bag.png");
    await expect(note).toBeFocused();
    await expect(note).toHaveJSProperty("selectionStart", 8);
    await expect(note).toHaveJSProperty("selectionEnd", 14);
  } finally {
    await app.close();
  }
});

test("the answers a person opened stay open when the policy decides again", async ({ page }) => {
  const app = await startClaimsApp();
  try {
    await page.goto(`${app.base}/claims`);
    await page.getByRole("button", { name: "Check claim" }).click();
    const answers = page.locator("#result details");
    await answers.locator("summary").click();
    await expect(answers).toHaveJSProperty("open", true);
    const decided = page.waitForResponse("**/api/claims/decide");
    await page.getByRole("button", { name: "Reset to defaults" }).click();
    expect((await decided).status()).toBe(200);
    await expect(page.locator("#result .redecide-note")).toContainText("Re-decided in");
    await expect(answers).toHaveJSProperty("open", true);
  } finally {
    await app.close();
  }
});

test("a check without a key gives focus back to Check claim when the key dialog closes", async ({ page }) => {
  const app = await startBrowserApp(() => [500, {}]);
  try {
    await page.route(`${app.base}/claims`, async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace('"configured": true', '"configured": false');
      await route.fulfill({ response, body });
    });
    await page.route("**/api/claims/check", (route) =>
      route.fulfill({ status: 401, json: { error: "No TypeSafe API key yet.", jev_status: 401 } }),
    );
    await page.goto(`${app.base}/claims`);
    const check = page.getByRole("button", { name: "Check claim" });
    // The first time loads the dialog's code, the second finds it loaded.
    for (let time = 0; time < 2; time++) {
      await check.focus();
      await check.press("Enter");
      await expect(page.getByRole("alert")).toHaveText("Connect a key to make live calls.");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(check).toBeFocused();
    }
  } finally {
    await app.close();
  }
});
