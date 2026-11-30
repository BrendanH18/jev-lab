import { expect, test } from "@playwright/test";
import { startBrowserApp } from "./app.mjs";

let app;

test.beforeAll(async () => {
  app = await startBrowserApp((request) => {
    const probabilities = Object.fromEntries(
      Object.keys(request.questions.intent.criteria).map((id) => [id, id === "order_status" ? 1 : 0]),
    );
    return [
      200,
      {
        model: "jev-1.14.0",
        answers: {
          intent: { type: "choice", choice: "order_status", probabilities, confidence: 1 },
          frustration: {
            type: "score",
            score: 0,
            legend: Object.fromEntries(request.questions.frustration.criteria.entries()),
            probabilities: { 0: 1 },
            confidence: 1,
          },
          asks_for_person: { type: "noul", noul: 0.6 },
          missed: { type: "noul", noul: 0 },
          resolved: { type: "noul", noul: 0 },
        },
        usage: { input_tokens: 40, output_tokens: 5 },
      },
    ];
  });
});

test.afterAll(async () => {
  await app?.close();
});

for (const width of [390, 1280]) {
  test(`a sent handoff remains final after replay at ${width}px`, async ({ page }) => {
    await page.clock.install();
    const decides = [];
    page.on("request", (req) => {
      if (req.url().endsWith("/api/counter/decide")) decides.push(req);
    });
    await page.setViewportSize({ width, height: 850 });
    await page.goto(`${app.base}/counter`);
    const input = page.getByRole("textbox", { name: "Customer message" });
    const send = page.getByRole("button", { name: "Send customer turn" });
    const restart = page.getByRole("button", { name: "New chat" });
    await expect(send).toBeDisabled();
    await input.fill("  ");
    await expect(send).toBeDisabled();
    await input.fill("Can someone help\nwith tracking?");
    const turn = page.waitForResponse("**/api/counter/turn");
    await send.click();
    expect((await turn).status()).toBe(200);
    await expect(restart).toBeFocused();
    await expect(input).toBeDisabled();
    await expect(page.locator("#compose-hint")).toContainText("was handed to a person");
    await page.clock.runFor(250); // the policy replay debounce is 120 ms
    expect(decides).toHaveLength(0);
    const slider = page.getByRole("slider", { name: "Ask for a person" });
    await slider.press("End");
    await expect(page.locator("#chat")).toContainText("Current policy: reply");
    await expect(page.locator("#chat")).toContainText("I'll hand this chat to a person");
    await expect(input).toBeDisabled();
    await restart.click();
    await expect(input).toBeFocused();
    await expect(input).toBeEnabled();
    await expect(page.locator("#chat .chat-turn")).toHaveCount(0);
    expect(decides).toHaveLength(1);
  });
}

test("Counter preserves the draft selection through policy replay", async ({ page }) => {
  await page.goto(`${app.base}/counter`);
  const slider = page.getByRole("slider", { name: "Ask for a person" });
  await slider.press("End");
  const turn = page.waitForResponse("**/api/counter/turn");
  await page.getByRole("button", { name: /Next sample turn/ }).click();
  expect((await turn).status()).toBe(200);
  const input = page.getByRole("textbox", { name: "Customer message" });
  await expect(input).toBeEnabled();
  await input.fill("This order needs tracking.");
  let release;
  const resume = new Promise((resolve) => {
    release = resolve;
  });
  await page.route("**/api/counter/decide", async (route) => {
    await resume;
    await route.continue();
  });
  await input.focus();
  await input.evaluate((el) => el.setSelectionRange(5, 10));
  const replay = page.waitForRequest("**/api/counter/decide");
  await slider.press("ArrowLeft");
  await replay;
  await expect(slider).toBeFocused();
  await expect(input).toHaveJSProperty("selectionStart", 5);
  await expect(input).toHaveJSProperty("selectionEnd", 10);
  await input.focus();
  const completed = page.waitForResponse("**/api/counter/decide");
  release();
  await completed;
  await expect(page.locator("#result")).toContainText("Re-decided in");
  await expect(input).toBeFocused();
  await expect(input).toHaveJSProperty("selectionStart", 5);
  await expect(input).toHaveJSProperty("selectionEnd", 10);
  await expect(input).toHaveValue("This order needs tracking.");
});

test("a typed Counter turn keeps the next sample and a draft written while the model runs", async ({ page }) => {
  await page.goto(`${app.base}/counter`);
  await page.getByRole("slider", { name: "Ask for a person" }).press("End");
  const sample = page.getByRole("button", { name: /Next sample turn:/ });
  const original = await sample.textContent();
  const draft = page.getByRole("textbox", { name: "Customer message" });
  const send = page.getByRole("button", { name: "Send customer turn" });
  await draft.fill("🌱".repeat(2001));
  await send.click();
  await expect(draft).toHaveJSProperty("validationMessage", "Use 2,000 characters or fewer for this turn.");
  await draft.fill("🌱".repeat(2000));
  let release;
  const resume = new Promise((resolve) => {
    release = resolve;
  });
  await page.route("**/api/counter/turn", async (route) => {
    await resume;
    await route.continue();
  });
  await send.click();
  await expect(page.getByRole("button", { name: "Reading…" })).toBeDisabled();
  await draft.fill("Follow up about tracking.");
  await draft.evaluate((el) => el.setSelectionRange(7, 9));
  release();
  await expect(page.locator("#chat .chat-turn")).toHaveCount(1);
  await expect(draft).toHaveValue("Follow up about tracking.");
  await expect(draft).toBeFocused();
  await expect(draft).toHaveJSProperty("selectionStart", 7);
  await expect(draft).toHaveJSProperty("selectionEnd", 9);
  await expect(sample).toHaveText(original);
  await sample.click();
  await expect(page.locator("#chat .chat-turn")).toHaveCount(2);
  await expect(sample).not.toHaveText(original);
});

test("Counter checks the current policy before permitting the next paid turn", async ({ page }) => {
  await page.goto(`${app.base}/counter`);
  const person = page.getByRole("slider", { name: "Ask for a person" });
  await person.press("End");
  let calls = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/counter/turn")) calls++;
  });
  await page.getByRole("button", { name: /Next sample turn:/ }).click();
  await expect(page.locator("#chat .chat-turn")).toHaveCount(1);
  const draft = page.getByRole("textbox", { name: "Customer message" });
  await draft.fill("I have a new question.");
  await page.route(
    "**/api/counter/decide",
    (route) => route.fulfill({ status: 503, json: { error: "Policy unavailable" } }),
    { times: 1 },
  );
  await person.press("Home");
  const send = page.getByRole("button", { name: "Send customer turn" });
  await expect(send).toBeDisabled();
  await expect(page.locator("#chat")).not.toContainText("Current policy: reply");
  const retry = page.getByRole("button", { name: "Retry policy without a Jev call" });
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(page.locator("#compose-hint")).toContainText("current policy hands this chat to a person");
  await expect(send).toBeDisabled();
  await expect(draft).toHaveValue("I have a new question.");
  expect(calls).toBe(1);
});
