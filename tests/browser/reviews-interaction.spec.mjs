import { expect, test } from "@playwright/test";
import { startBrowserApp } from "./app.mjs";

let app;
test.beforeAll(async () => {
  app = await startBrowserApp((request) => {
    const score = (id, level) => ({
      type: "score",
      score: level,
      legend: Object.fromEntries(request.questions[id].criteria.entries()),
      probabilities: { [level]: 1 },
      confidence: 1,
    });
    return [
      200,
      {
        model: "jev-1.14.0",
        answers: {
          topic: { type: "choice", choice: "cafe_service", probabilities: { cafe_service: 1 }, confidence: 1 },
          severity: score("severity", 0),
          tone: score("tone", 4),
          safety: { type: "noul", noul: 0.05 },
          wants_reply: { type: "noul", noul: 0.05 },
          about_us: { type: "noul", noul: 0.95 },
        },
        usage: { input_tokens: 50, output_tokens: 6 },
      },
    ];
  });
});

test.afterAll(async () => {
  await app?.close();
});

for (const width of [390, 1280]) {
  test(`Reviews keeps a draft edited during triage at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    let release;
    const resume = new Promise((resolve) => {
      release = resolve;
    });
    await page.route("**/api/reviews/check", async (route) => {
      await resume;
      await route.continue();
    });
    await page.goto(`${app.base}/reviews`);
    const text = page.getByRole("textbox", { name: "Review", exact: true });
    const run = page.getByRole("button", { name: "Triage review" });
    await text.fill(" ");
    await expect(run).toBeDisabled();
    await page.locator("#review-form .chip").last().click();
    await expect(text).toBeFocused();
    await run.click();
    await text.fill("The café was excellent.");
    await text.evaluate((field) => field.setSelectionRange(4, 8));
    release();
    await expect(run).toBeEnabled();
    await expect(text).toBeFocused();
    await expect(text).toHaveValue("The café was excellent.");
    await expect(text).toHaveJSProperty("selectionStart", 4);
    await expect(text).toHaveJSProperty("selectionEnd", 8);
    await expect(page.getByRole("heading", { name: "Review decision" })).toHaveCount(0);
  });
}

test("Reviews retries a policy failure using saved answers", async ({ page }) => {
  let calls = 0;
  page.on("request", (req) => {
    if (req.url().endsWith("/api/reviews/check")) calls++;
  });
  await page.goto(`${app.base}/reviews`);
  await page.getByRole("button", { name: "Triage review" }).click();
  const summary = page.locator("#result summary");
  await summary.press("Enter");
  const stars = page.getByRole("combobox", { name: "Stars" });
  await stars.selectOption("1");
  await expect(page.locator("#result")).toContainText("☆☆☆☆ is level 0");
  await expect(page.locator("#result details")).toHaveJSProperty("open", true);
  await page.route("**/api/reviews/decide", (route) => route.fulfill({ status: 503, json: { error: "Try again" } }), {
    times: 1,
  });
  const reset = page.getByRole("button", { name: "Reset to defaults" });
  await reset.click();
  await expect(reset).toBeFocused();
  const retry = page.getByRole("button", { name: "Retry decision without a Jev call" });
  await expect(retry).toBeVisible();
  await expect(page.locator("#result details")).toHaveJSProperty("open", true);
  await retry.focus();
  const attempts = await retry.evaluate((button) => {
    const fetch = window.fetch.bind(window);
    let requests = 0;
    window.fetch = (url, options) => {
      if (url === "/api/reviews/decide") requests++;
      return fetch(url, options);
    };
    button.click();
    button.click();
    return requests;
  });
  expect(attempts).toBe(1);
  await expect(page.getByRole("heading", { name: "Review decision" })).toBeVisible();
  await expect(page.locator("#result details")).toHaveJSProperty("open", true);
  await expect(summary).toBeFocused();
  await expect(page.locator("#result")).toContainText("☆☆☆☆ is level 0");
  expect(calls).toBe(1);
});

test("a delayed policy change cannot replace a newer star decision with a retry prompt", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await page.goto(`${app.base}/reviews`);
  await page.getByRole("button", { name: "Triage review" }).click();
  await expect(page.getByRole("heading", { name: "Review decision" })).toBeVisible();
  await page.clock.pauseAt(new Date("2026-01-01T00:05:00Z"));

  // Reset queues a debounced policy replay. Stars initiate an immediate replay at the next revision.
  await page.getByRole("button", { name: "Reset to defaults" }).evaluate((button) => button.click());
  await page.getByRole("combobox", { name: "Stars" }).selectOption("1");
  await expect(page.locator("#result")).toContainText("☆☆☆☆ is level 0");

  // Count fetch invocations in the page so the assertion after advancing the clock cannot race a route event.
  await page.evaluate(() => {
    window.lateDecisionCalls = 0;
    const fetch = window.fetch.bind(window);
    window.fetch = (url, options) => {
      if (url === "/api/reviews/decide") {
        window.lateDecisionCalls++;
        return Promise.resolve(Response.json({ error: "Obsolete policy failure" }, { status: 503 }));
      }
      return fetch(url, options);
    };
  });
  await page.clock.runFor(250);
  expect(await page.evaluate(() => window.lateDecisionCalls)).toBe(0);
  await expect(page.getByRole("heading", { name: "Review decision" })).toBeVisible();
  await expect(page.locator("#result")).toContainText("☆☆☆☆ is level 0");
  await expect(page.getByRole("button", { name: "Retry decision without a Jev call" })).toHaveCount(0);
});
