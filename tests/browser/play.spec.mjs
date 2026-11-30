import { expect, test } from "@playwright/test";
import { startBrowserApp } from "./app.mjs";

let app;

test.beforeAll(async () => {
  app = await startBrowserApp((request) => {
    const answers = Object.fromEntries(Object.keys(request.questions).map((id) => [id, { type: "noul", noul: 0 }]));
    return [200, { model: "jev-1.14.0", answers, usage: { input_tokens: 45, output_tokens: 4 } }];
  });
});

test.afterAll(async () => {
  await app?.close();
});

for (const width of [390, 1280]) {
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
