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
  const send = page.getByRole("button", { name: "Send customer turn" });
  const next = page.getByRole("button", { name: /Next sample turn/ });
  await expect(input).toBeEnabled();
  await input.fill("This order needs tracking.");
  await expect(send).toBeEnabled();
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
  await expect(send).toBeDisabled();
  await expect(next).toBeDisabled();
  await expect(slider).toBeFocused();
  await expect(input).toHaveJSProperty("selectionStart", 5);
  await expect(input).toHaveJSProperty("selectionEnd", 10);
  await input.focus();
  const completed = page.waitForResponse("**/api/counter/decide");
  release();
  await completed;
  await expect(page.locator("#result")).toContainText("Re-decided in");
  await expect(send).toBeEnabled();
  await expect(next).toBeEnabled();
  await expect(input).toBeFocused();
  await expect(input).toHaveJSProperty("selectionStart", 5);
  await expect(input).toHaveJSProperty("selectionEnd", 10);
  await expect(input).toHaveValue("This order needs tracking.");
});

test("Counter fits the next sample and keeps keyboard focus after a handoff on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 850 });
  await page.goto(`${app.base}/counter`);
  const slider = page.getByRole("slider", { name: "Ask for a person" });
  const next = page.getByRole("button", { name: /Next sample turn/ });
  const input = page.getByRole("textbox", { name: "Customer message" });
  await slider.press("End");
  const turn = page.waitForResponse("**/api/counter/turn");
  await next.click();
  expect((await turn).status()).toBe(200);
  await expect(next).toBeEnabled();
  const bounds = await next.boundingBox();
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);

  const { promise, resolve } = Promise.withResolvers();
  await page.route("**/api/counter/decide", async (route) => {
    await promise;
    await route.continue();
  });
  const requested = page.waitForRequest("**/api/counter/decide");
  await slider.press("Home");
  try {
    await requested;
    await input.fill("Keep this draft.");
    await expect(input).toBeFocused();
  } finally {
    resolve();
  }
  const hint = page.locator("#compose-hint");
  await expect(hint).toContainText("The current policy hands this chat to a person");
  await expect(hint).toBeFocused();
  await expect(input).toBeDisabled();
  await expect(input).toHaveValue("Keep this draft.");
});

test("the chart names each line in plain text by color and shape, at a readable size on a phone", async ({ page }) => {
  await page.goto(`${app.base}/counter`);
  await page.getByRole("button", { name: /Next sample turn/ }).click();
  const names = page.locator("#result .legend > span");
  await expect(names).toHaveText([
    "Asks for a person · cut 0.5",
    /^Frustration, out of 4 · cut /,
    /^Missed the point · cut /,
    /^Resolved · cut /,
    /^Top intent · cut /,
  ]);
  const looks = await names.evaluateAll((all) =>
    all.map((name) => {
      const mark = name.querySelector(".mark");
      return { text: getComputedStyle(name).color, fill: getComputedStyle(mark).fill, shape: mark.getAttribute("d") };
    }),
  );
  const body = await page.locator("main").evaluate((main) => getComputedStyle(main).color);
  expect(looks.map((look) => look.text)).toEqual(looks.map(() => body));
  expect(new Set(looks.map((look) => look.fill)).size).toBe(5);
  expect(new Set(looks.map((look) => look.shape)).size).toBe(5);

  await page.setViewportSize({ width: 390, height: 850 });
  const chart = page.locator("#result > .chart");
  const labelSize = () =>
    chart.evaluate((svg) => {
      const scale = svg.getBoundingClientRect().width / svg.viewBox.baseVal.width;
      return Number.parseFloat(getComputedStyle(svg.querySelector("text")).fontSize) * scale;
    });
  await expect.poll(labelSize).toBeGreaterThan(11.9);
});
