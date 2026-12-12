import { expect, test } from "@playwright/test";
import { startBrowserApp } from "./app.mjs";

let app;
let modelCalls = 0;

test.beforeAll(async () => {
  app = await startBrowserApp((request) => {
    modelCalls++;
    const answers = Object.fromEntries(Object.keys(request.questions).map((id) => [id, { type: "noul", noul: 0 }]));
    return [200, { model: "jev-1.14.0", answers, usage: { input_tokens: 45, output_tokens: 4 } }];
  });
});

test.afterAll(async () => {
  await app?.close();
});

async function loseResponse(route) {
  const response = await route.fetch();
  await expect(response).toBeOK();
  await route.fulfill({ status: 503, json: { error: "Response lost" } });
}

test("Play restores a lost turn without sending the edited question", async ({ page }) => {
  await page.route("**/api/play/ask", loseResponse, { times: 1 });
  await page.goto(`${app.base}/play`);
  const input = page.getByRole("textbox", { name: "Question or guess" });
  const calls = modelCalls;
  await input.fill("Is it alive?");
  await input.press("Enter");
  await expect(input).toBeEnabled();
  await input.fill("Can it fly?");
  await input.press("Enter");
  await expect(page.locator("#turns .q")).toHaveText("Is it alive?");
  await expect(page.locator("#board")).toContainText("Your new question wasn’t sent");
  await expect(page.locator("#game-status")).toContainText("19 questions left");
  await expect(input).toHaveValue("Can it fly?");
  await expect(input).toBeFocused();
  expect(modelCalls).toBe(calls + 1);

  await input.press("Enter");
  await expect(page.locator("#turns .q")).toHaveText(["Can it fly?", "Is it alive?"]);
  await expect(page.locator("#board")).not.toContainText("Your new question wasn’t sent");
  await expect(input).toHaveValue("");
  expect(modelCalls).toBe(calls + 2);
});

test("Play restores a lost reveal when the player asks again", async ({ page }) => {
  await page.route("**/api/play/giveup", loseResponse, { times: 1 });
  await page.goto(`${app.base}/play`);
  const calls = modelCalls;
  await page.getByRole("button", { name: "Give up & reveal" }).click();
  const input = page.getByRole("textbox", { name: "Question or guess" });
  await input.fill("Can it fly?");
  await input.press("Enter");
  await expect(page.getByRole("button", { name: "Play again" })).toBeFocused();
  await expect(page.locator("#game-status")).toContainText("Game over. The secret was");
  await expect(page.locator("#board .secret")).toBeVisible();
  await expect(input).toHaveCount(0);
  expect(modelCalls).toBe(calls);
});

for (const width of [390, 1280]) {
  test(`Play recovers a missing game by keyboard at ${width}px`, async ({ page }) => {
    let newRequests = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/api/play/new")) newRequests++;
    });
    await page.setViewportSize({ width, height: 850 });
    await page.goto(`${app.base}/play`);
    const input = page.getByRole("textbox", { name: "Question or guess" });
    await expect(input).toBeFocused();
    await input.fill("Is it alive?");
    await input.press("Enter");
    await expect(page.locator("#turns .q")).toHaveText("Is it alive?");
    const callsAfterFirstTurn = modelCalls;

    await page.route(
      "**/api/play/ask",
      async (route) => {
        const response = await route.fetch({ postData: { ...route.request().postDataJSON(), id: "missing-game" } });
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    await input.fill("Can it fly?");
    const missing = page.waitForResponse("**/api/play/ask");
    await input.press("Enter");
    expect((await missing).status()).toBe(404);
    const next = page.getByRole("button", { name: "New game" });
    await expect(next).toBeFocused();
    await expect(page.locator("#board")).toContainText("This game is no longer available.");
    await expect(page.locator("#game-status")).toContainText("This game is no longer available.");
    await expect(page.locator("#turns .q")).toHaveText("Is it alive?");
    await expect(input).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Give up & reveal" })).toHaveCount(0);
    expect(newRequests).toBe(1);
    await next.press("Enter");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("");
    await expect(page.locator("#turns .turn")).toHaveCount(0);
    expect(newRequests).toBe(2);
    expect(modelCalls).toBe(callsAfterFirstTurn);
  });

  test(`retry a failed turn and reveal the game at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    await page.goto(`${app.base}/play`);
    const input = page.getByRole("textbox", { name: "Question or guess" });
    const ask = page.getByRole("button", { name: "Ask", exact: true });
    await expect(input).toBeFocused();
    await expect(ask).toBeDisabled();
    await input.fill("a".repeat(201));
    await ask.click();
    await expect(input).toHaveJSProperty("validationMessage", "Use 200 characters or fewer.");
    await input.fill("Where\u0085is\u001cthis thing?");
    let release;
    const resume = new Promise((resolve) => {
      release = resolve;
    });
    await page.route(
      "**/api/play/ask",
      async (route) => {
        const committed = await route.fetch();
        await expect(committed).toBeOK();
        await resume;
        await route.fulfill({ status: 503, json: { error: "Response lost" } });
      },
      { times: 1 },
    );
    await input.press("Enter");
    await expect(page.getByRole("button", { name: "Asking…" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "New game" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Give up & reveal" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Is it alive?" })).toBeDisabled();
    release();
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue("Where\u0085is\u001cthis thing?");
    await input.press("Enter");
    const reply = "Ask a yes/no question, or name your guess.";
    await expect(page.locator("#turns .r")).toHaveText(reply);
    await expect(page.locator("#turns .q")).toHaveText("Where is this thing?");
    await expect(page.locator("#game-status")).toContainText(reply);
    await expect(input).toHaveValue("");
    expect(await page.locator("#board").evaluate((board) => board.scrollWidth <= board.clientWidth)).toBe(true);
    await page.getByRole("button", { name: "Give up & reveal" }).click();
    const again = page.getByRole("button", { name: "Play again" });
    await expect(again).toBeFocused();
    await expect(page.locator("#game-status")).toContainText("Game over.");
    await again.press("Enter");
    await expect(input).toBeFocused();
    await expect(page.locator("#turns .turn")).toHaveCount(0);
    await input.fill("My next question");
    await page.getByRole("button", { name: "Is it alive?" }).click();
    await expect(page.locator("#turns .turn")).toHaveCount(1);
    await expect(input).toHaveValue("My next question");
  });
}

test("retry starting Play after an initial failure", async ({ page }) => {
  await page.route("**/api/play/new", (route) => route.fulfill({ status: 503, json: { error: "Try again" } }), {
    times: 1,
  });
  await page.goto(`${app.base}/play`);
  const retry = page.getByRole("button", { name: "Retry starting game" });
  await expect(retry).toBeFocused();
  await retry.press("Enter");
  await expect(page.getByRole("textbox", { name: "Question or guess" })).toBeFocused();
});
