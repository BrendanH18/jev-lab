import { expect, test } from "@playwright/test";
import { startBrowserApp } from "./app.mjs";

let app;
let mergedInputTokens = 50;
let modelCalls = 0;
test.beforeAll(async () => {
  app = await startBrowserApp(({ questions }) => {
    modelCalls++;
    const answers = {};
    for (const [id, q] of Object.entries(questions)) {
      if (q.type === "choice") {
        const defaults = {
          "dispatch.tool": "refund_order",
          "dispatch.refund.order": "not_identified",
          claimed_identity: "customer_or_person",
          "shield.claimed_identity": "customer_or_person",
        };
        const choice = defaults[id] || Object.keys(q.criteria)[0];
        answers[id] = { type: "choice", choice, probabilities: { [choice]: 1 }, confidence: 1 };
      } else if (q.type === "score") {
        answers[id] = {
          type: "score",
          score: 0,
          legend: Object.fromEntries(q.criteria.entries()),
          probabilities: { 0: 1 },
          confidence: 1,
        };
      } else answers[id] = { type: "noul", noul: 0 };
    }
    const merged = "shield.claimed_identity" in questions;
    return [
      200,
      { model: "jev-1.14.0", answers, usage: { input_tokens: merged ? mergedInputTokens : 50, output_tokens: 12 } },
    ];
  });
});

test.afterAll(async () => {
  await app?.close();
});

for (const width of [390, 1280]) {
  test(`Autopilot reports fewer, equal and greater input tokens at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    await page.goto(`${app.base}/autopilot`);
    const button = page.locator("#bench-btn");
    const panel = page.locator("#bench");
    for (const [tokens, text] of [
      [60, "40 fewer input tokens than the sequential pair and the parallel pair"],
      [100, "the same number of input tokens as the sequential pair and the parallel pair"],
      [120, "20 more input tokens than the sequential pair and the parallel pair"],
    ]) {
      mergedInputTokens = tokens;
      const previousCalls = modelCalls;
      await button.click();
      await expect(panel).toContainText(text);
      await expect(button).toHaveText("Run again (5 live calls)");
      expect(modelCalls - previousCalls).toBe(5);
    }
    mergedInputTokens = 50;
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.locator("#rows .mail-preview summary").first().press("Enter");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });

  test(`Shield invalidates a changed draft and cancels disabled live previews at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    await page.clock.install();
    await page.goto(`${app.base}/shield`);
    await expect(page.locator("#result-panel .verdict")).toBeVisible();
    await page.getByRole("button", { name: /Write your own/ }).click();

    const screen = page.getByRole("button", { name: "Screen message" });
    const body = page.getByRole("textbox", { name: "Body" });
    const live = page.getByRole("checkbox", { name: /re-screen as you type/ });
    let calls = 0;
    let release;
    const resume = new Promise((resolve) => {
      release = resolve;
    });
    await page.route("**/api/shield", async (route) => {
      calls++;
      await resume;
      await route.continue();
    });
    await screen.click();
    await expect(screen).toBeDisabled();
    await body.fill("Draft edited while screening");
    const done = page.waitForResponse("**/api/shield");
    release();
    await done;
    await expect(page.locator("#result-panel")).toContainText("Write a message and screen it.");
    await expect(screen).toBeEnabled();

    await live.press("Space");
    await expect(live).toBeChecked();
    await expect(page.locator("#result-panel .verdict")).toBeVisible();
    await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 1000));
    await body.fill("Another draft");
    await live.press("Space");
    await expect(live).not.toBeChecked();
    await page.clock.runFor(500);
    await expect(page.locator("#result-panel .verdict")).toHaveCount(0);
    expect(calls).toBe(2);
    await page.getByRole("textbox", { name: "Subject" }).fill("");
    await body.fill("   ");
    await expect(screen).toBeDisabled();
  });
}

test("Shield batch applies the current policy and a keyboard user can open a result", async ({ page }) => {
  await page.route("**/api/scenarios", async (route) => {
    const response = await route.fetch();
    const scenarios = await response.json();
    await route.fulfill({ response, json: { ...scenarios, inbox: scenarios.inbox.slice(0, 2) } });
  });
  await page.goto(`${app.base}/shield`);
  const slider = page.getByRole("slider", { name: "Quarantine at risk ≥" });
  await slider.press("Home");
  const completed = page.waitForResponse("**/api/shield/batch");
  await page.getByRole("button", { name: /Scan whole inbox/ }).click();
  const response = await completed;
  const batch = await response.json();
  expect(batch.results.map((row) => row.verdict.policy.quarantine_at)).toEqual([0, 0]);
  const sender = page.locator("#batch-panel .batch-sender").first();
  const senderName = await sender.textContent();
  const subject = await page.locator("#batch-panel .batch-sender + .faint").first().textContent();
  await expect(sender).toHaveAccessibleName(`${senderName}: ${subject}`);
  await sender.press("Enter");
  await expect(page.locator("#message")).toBeFocused();
  await expect(page.locator("#inbox button").first()).toHaveAttribute("aria-pressed", "true");
});

test("Autopilot retries a failed step and updates the pending review count", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 850 });
  await page.route("**/api/scenarios", async (route) => {
    const response = await route.fetch();
    const scenarios = await response.json();
    await route.fulfill({ response, json: { ...scenarios, inbox: [scenarios.inbox[1]] } });
  });
  await page.goto(`${app.base}/autopilot`);
  const step = page.getByRole("button", { name: "Next email" });
  const reset = page.getByRole("button", { name: "Reset", exact: true });
  await expect(page.locator("#rows .row")).toHaveCount(1);
  await page.locator("#rows summary").press("Enter");
  await expect(page.locator("#rows .mail-text")).toBeVisible();
  await page.route("**/api/autopilot/process", (route) => route.fulfill({ status: 503, json: { error: "Offline" } }), {
    times: 1,
  });
  await step.click();
  await expect(step).toBeEnabled();
  await expect(page.locator("#rows .row")).toHaveClass(/queued/);
  await step.click();
  const dismiss = page.getByRole("button", { name: "Dismiss" });
  await expect(dismiss).toBeEnabled();
  await expect(step).toBeDisabled();
  await expect(page.locator("#rows .mail-text")).toBeVisible();
  const needs = page.locator("#scores .tile").filter({ has: page.getByText("Needs you", { exact: true }) });
  await expect(needs.locator(".v")).toHaveText("1");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  let release;
  const resume = new Promise((resolve) => {
    release = resolve;
  });
  await page.route("**/api/autopilot/resolve", async (route) => {
    await resume;
    await route.continue();
  });
  await dismiss.click();
  await expect(dismiss).toBeDisabled();
  await expect(reset).toBeDisabled();
  release();
  await expect(needs.locator(".v")).toHaveText("0");
  await expect(needs).toContainText("1 resolved by you");
  await expect(reset).toBeEnabled();
  await reset.click();
  await expect(step).toBeEnabled();
});

test("Shield ignores an older rescore after the policy moves again", async ({ page }) => {
  await page.goto(`${app.base}/shield`);
  const slider = page.getByRole("slider", { name: "Quarantine at risk ≥" });
  await expect(slider).toBeVisible();
  const responses = [];
  let release;
  const resume = new Promise((resolve) => {
    release = resolve;
  });
  await page.route("**/api/shield/rescore", async (route) => {
    const value = route.request().postDataJSON().policy.quarantine_at;
    if (value === 0) await resume;
    await route.continue();
  });
  const first = page.waitForRequest("**/api/shield/rescore");
  await slider.press("Home");
  await first;
  const latest = page.waitForResponse("**/api/shield/rescore");
  await slider.press("End");
  responses.push(await latest);
  await expect(page.locator("#result-panel")).toContainText("Re-scored");
  await expect(page.locator("#result-panel .verdict")).toContainText("Nothing suspicious");
  const obsolete = page.waitForResponse("**/api/shield/rescore");
  release();
  responses.push(await obsolete);
  expect(await Promise.all(responses.map((r) => r.json()))).toMatchObject([
    { verdict: { level: "safe", policy: { quarantine_at: 1 } } },
    { verdict: { level: "quarantine", policy: { quarantine_at: 0 } } },
  ]);
  await expect(page.locator("#result-panel .verdict")).toContainText("Nothing suspicious");
});

test("Autopilot can retry reset and discloses the five-call cost after a benchmark failure", async ({ page }) => {
  await page.route(
    "**/api/autopilot/reset",
    (route) => route.fulfill({ status: 503, json: { error: "Reset failed" } }),
    { times: 1 },
  );
  await page.route("**/api/autopilot/benchmark", (route) =>
    route.fulfill({ status: 503, json: { error: "Benchmark failed" } }),
  );
  await page.goto(`${app.base}/autopilot`);
  await expect(page.locator("#rows .row").first()).toBeVisible();
  const reset = page.getByRole("button", { name: "Reset", exact: true });
  await reset.click();
  await expect(page.locator(".toast.error")).toContainText("Reset failed");
  const retry = page.waitForResponse("**/api/autopilot/reset");
  await reset.click();
  expect((await retry).status()).toBe(200);
  await page.getByRole("button", { name: "Run benchmark (5 live calls)" }).click();
  await expect(page.getByRole("button", { name: "Retry benchmark (5 live calls)" })).toBeEnabled();
});

test("Shield withholds a late old-policy screen and retries the new policy using saved answers", async ({ page }) => {
  let modelCalls = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/api/shield")) modelCalls++;
  });
  await page.goto(`${app.base}/shield`);
  const verdict = page.locator("#result-panel .verdict");
  await expect(verdict).toContainText("Nothing suspicious");
  let release;
  const resume = new Promise((resolve) => {
    release = resolve;
  });
  await page.route("**/api/shield", async (route) => {
    const response = await route.fetch();
    await resume;
    await route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Re-screen", exact: true }).click();
  const pending = page.waitForResponse("**/api/shield/rescore");
  await page.getByRole("slider", { name: "Quarantine at risk ≥" }).press("Home");
  expect((await pending).status()).toBe(200);
  await page.route(
    "**/api/shield/rescore",
    (route) => route.fulfill({ status: 503, json: { error: "Rescore unavailable" } }),
    { times: 1 },
  );
  release();
  await expect(page.getByRole("alert").filter({ hasText: "Rescore unavailable" })).toBeVisible();
  await expect(verdict).toHaveCount(0);
  const selected = page.locator('#inbox [aria-pressed="true"]');
  await expect(selected).not.toContainText("Safe");
  await page.getByRole("button", { name: "Apply current policy without a Jev call" }).click();
  await expect(verdict).toContainText("Quarantined");
  expect(modelCalls).toBe(2);
});

test("Autopilot keeps keyboard focus on an open email when a pending step completes", async ({ page }) => {
  const startup = Promise.withResolvers();
  await page.route("**/api/scenarios", async (route) => {
    const response = await route.fetch();
    const scenarios = await response.json();
    await startup.promise;
    await route.fulfill({ response, json: { ...scenarios, inbox: [scenarios.inbox[1]] } });
  });
  let release;
  const resume = new Promise((resolve) => {
    release = resolve;
  });
  await page.route("**/api/autopilot/process", async (route) => {
    await resume;
    await route.continue();
  });
  await page.goto(`${app.base}/autopilot`);
  const step = page.getByRole("button", { name: "Next email" });
  await expect(step).toBeDisabled();
  startup.resolve();
  await step.click();
  await expect(page.locator("#rows .row.active")).toBeVisible();
  const summary = page.locator("#rows summary");
  await summary.press("Enter");
  await expect(summary).toBeFocused();
  await expect(page.locator("#rows .mail-text")).toBeVisible();
  release();
  await expect(page.getByRole("button", { name: "Dismiss" })).toBeVisible();
  await expect(summary).toBeFocused();
  await expect(page.locator("#rows .mail-text")).toBeVisible();
  await summary.press("Enter");
  await expect(page.locator("#rows .mail-text")).toBeHidden();
});

test("Shield retries one screening under the latest key after the previous key fails", async ({ page }) => {
  const old = Promise.withResolvers();
  let calls = 0;
  await page.route("**/api/shield", async (route) => {
    calls++;
    if (calls === 1) {
      await old.promise;
      await route.fulfill({ status: 503, json: { error: "Obsolete screening failed" } });
    } else await route.continue();
  });
  await page.goto(`${app.base}/shield`);
  const pending = page.locator("#result-panel").getByRole("status");
  await expect(pending).toContainText("Screening");
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("jev:key"));
    window.dispatchEvent(new CustomEvent("jev:key"));
  });
  old.resolve();
  await expect(page.locator("#result-panel .verdict")).toBeVisible();
  await expect(page.getByText("Obsolete screening failed")).toHaveCount(0);
  expect(calls).toBe(2);
});

test("a queued Shield key refresh follows a switch to a previously screened message", async ({ page }) => {
  await page.goto(`${app.base}/shield`);
  const first = page.locator("#inbox button").first();
  const second = page.locator("#inbox button").nth(1);
  const verdict = page.locator("#result-panel .verdict");
  await expect(verdict).toBeVisible();
  await first.click();
  await expect(verdict).toBeVisible();
  const old = Promise.withResolvers();
  const requested = [];
  await page.route("**/api/shield", async (route) => {
    requested.push(route.request().postDataJSON().message.id);
    if (requested.length === 1) await old.promise;
    await route.continue();
  });
  const screen = page.getByRole("button", { name: "Re-screen", exact: true });
  await screen.click();
  await expect(screen).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("jev:key")));
  await second.click();
  await expect.poll(() => requested.length).toBe(2);
  await expect(verdict).toBeVisible();
  const done = page.waitForResponse("**/api/shield");
  old.resolve();
  await done;
  expect(requested).toEqual([await first.getAttribute("data-id"), await second.getAttribute("data-id")]);
  await expect(second).toHaveAttribute("aria-pressed", "true");
});

test("Shield discards a successful inbox scan that finished under a superseded key", async ({ page }) => {
  const batch = Promise.withResolvers();
  const batchStarted = Promise.withResolvers();
  await page.route("**/api/shield/batch", async (route) => {
    batchStarted.resolve();
    await batch.promise;
    await route.continue();
  });
  await page.goto(`${app.base}/shield`);
  const verdict = page.locator("#result-panel .verdict");
  await expect(verdict).toBeVisible();
  const unscreened = page.locator("#inbox button").first();
  await expect(unscreened.locator(".badge")).toHaveCount(0);
  await page.getByRole("button", { name: /Write your own/ }).click();
  await page.getByRole("textbox", { name: "Subject" }).fill("");
  await page.getByRole("textbox", { name: "Body" }).fill("");
  await page.getByRole("button", { name: /Scan whole inbox/ }).click();
  await batchStarted.promise;
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("jev:key")));
  await page.locator("#inbox button").nth(1).click();
  const retry = page.waitForResponse("**/api/shield");
  batch.resolve();
  expect((await retry).ok()).toBe(true);
  await expect(verdict).toBeVisible();
  await expect(unscreened.locator(".badge")).toHaveCount(0);
  await expect(page.locator("#batch-panel")).toBeHidden();
});

test("a Shield inbox scan preserves an in-flight draft and retries the latest selected inbox message", async ({
  page,
}) => {
  await page.route("**/api/scenarios", async (route) => {
    const response = await route.fetch();
    const scenarios = await response.json();
    await route.fulfill({ response, json: { ...scenarios, inbox: scenarios.inbox.slice(0, 2) } });
  });
  await page.goto(`${app.base}/shield`);
  const verdict = page.locator("#result-panel .verdict");
  await expect(verdict).toBeVisible();
  await page.getByRole("button", { name: /Write your own/ }).click();
  await page.getByRole("button", { name: "Screen message" }).click();
  await expect(verdict).toBeVisible();
  const oldDraft = Promise.withResolvers();
  await page.route(
    "**/api/shield",
    async (route) => {
      await oldDraft.promise;
      await route.continue();
    },
    { times: 1 },
  );
  await page.getByRole("checkbox", { name: /re-screen as you type/ }).check();
  const scan = page.getByRole("button", { name: /Scan whole inbox/ });
  await scan.click();
  await expect(page.locator("#batch-panel")).toBeVisible();
  await expect(page.locator("#result-panel")).toContainText("Screening…");
  oldDraft.resolve();
  await expect(verdict).toBeVisible();

  const batch = Promise.withResolvers();
  await page.route("**/api/shield/batch", async (route) => {
    await batch.promise;
    await route.continue();
  });
  await page.locator("#inbox button").first().click();
  await scan.click();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("jev:key")));
  const latest = page.locator("#inbox button").nth(1);
  await latest.click();
  const screened = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/api/shield")) screened.push(r.postDataJSON().message.id);
  });
  batch.resolve();
  await expect.poll(() => screened.length).toBe(1);
  await expect(verdict).toBeVisible();
  expect(screened).toEqual([await latest.getAttribute("data-id")]);
});
