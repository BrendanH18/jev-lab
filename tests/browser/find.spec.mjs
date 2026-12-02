import { expect, test } from "@playwright/test";
import { startBrowserApp } from "./app.mjs";

let app;

test.beforeAll(async () => {
  app = await startBrowserApp((request) => {
    const answers = Object.fromEntries(
      Object.keys(request.questions).map((id) => [
        id,
        id.endsWith(".where")
          ? { type: "choice", choice: "L003", probabilities: { L003: 1 }, confidence: 1 }
          : { type: "noul", noul: 1 },
      ]),
    );
    return [200, { model: "jev-1.14.0", answers, usage: { input_tokens: 50, output_tokens: 8 } }];
  });
});

test.afterAll(async () => {
  await app?.close();
});

for (const width of [390, 1280]) {
  test(`navigate Find results and edit the query list at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 840 });
    await page.goto(`${app.base}/find`);
    const card = page.locator("#results .result").nth(1);
    const select = card.getByRole("button").first();
    await select.press("Enter");
    await expect(select).toHaveAttribute("aria-pressed", "true");
    await expect(select).toBeFocused();
    await card.getByRole("button", { name: /L003/ }).press("Space");
    await expect(page.locator("#ln-3")).toBeFocused();

    const add = page.getByRole("button", { name: "Add question" });
    await add.click();
    await add.click();
    await expect(add).toBeDisabled();
    await expect(page.locator("#q-note")).toHaveText("6 × 2 questions in one call");
    const eighth = page.getByRole("textbox", { name: "Question 8", exact: true });
    await expect(eighth).toBeFocused();
    await eighth.fill("Where do we ship?");
    await expect(page.locator("#q-note")).toHaveText("7 × 2 questions in one call");
    await expect(card).toHaveCount(0);
    await page.getByRole("button", { name: "Remove question 8" }).press("Enter");
    await expect(add).toBeEnabled();
    await expect(page.getByRole("textbox", { name: "Question 7", exact: true })).toBeFocused();
  });
}

test("Find jumps to the matching document line after mixed line breaks", async ({ page }) => {
  await page.goto(`${app.base}/find`);
  const card = page.locator("#results .result").first();
  await expect(card).toBeVisible();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page
    .getByRole("textbox", { name: "Document text" })
    .fill("Section A: Hours\r\nTuesday: 8–5.\u2028Wednesday: 8–5.\x85Thursday: 8–5.\n\nFriday: 8–5.\x1e");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.locator("#doc-count")).toHaveText("5 lines");

  const hit = card.getByRole("button", { name: /L003.*Thursday/ });
  await hit.press("Space");
  const line = page.locator("#ln-3");
  await expect(line).toHaveText("L003Thursday: 8–5.");
  await expect(line).toHaveClass(/\bhit\b/);
  await expect(line).toBeFocused();
});

for (const fails of [false, true]) {
  test(`an obsolete Find ${fails ? "error" : "result"} leaves the edited document alone`, async ({ page }) => {
    let release;
    const resume = new Promise((resolve) => {
      release = resolve;
    });
    let requests = 0;
    await page.route("**/api/find", async (route) => {
      requests++;
      await resume;
      if (fails) await route.fulfill({ status: 500, json: { error: "Outdated search failed" } });
      else await route.continue();
    });
    await page.goto(`${app.base}/find`);
    const search = page.locator("#search");
    await expect(search).toBeDisabled();
    const query = page.getByRole("textbox", { name: "Question 1", exact: true });
    await query.press("Enter");
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "Document text" });
    await expect(editor).toBeFocused();
    await editor.fill("Keep this draft.");
    release();
    await expect(search).toBeEnabled();
    await expect(editor).toHaveValue("Keep this draft.");
    await expect(page.locator("#results .result")).toHaveCount(0);
    await expect(page.locator(".toast.error")).toHaveCount(0);
    expect(requests).toBe(1);
  });
}

test("Enter queues one explicitly requested search for the edited inputs", async ({ page }) => {
  let finish;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const searches = [];
  await page.route("**/api/find", async (route) => {
    searches.push(route.request().postDataJSON());
    if (searches.length === 1) await pending;
    await route.continue();
  });
  await page.goto(`${app.base}/find`);
  await expect(page.locator("#search")).toBeDisabled();
  const q = page.getByRole("textbox", { name: "Question 1", exact: true });
  await q.fill("What is the return policy?");
  await q.press("Enter");
  await q.press("Enter");
  finish();
  await expect(page.locator("#results .q").first()).toContainText("What is the return policy?");
  expect(searches).toHaveLength(2);
});

test("connecting a key retries after the old key fails", async ({ page }) => {
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  let searches = 0;
  await page.route("**/api/find", async (route) => {
    searches++;
    if (searches === 1) {
      await pending;
      await route.fulfill({ status: 401, json: { error: "Old key failed" } });
    } else await route.continue();
  });
  await page.goto(`${app.base}/find`);
  await expect(page.locator("#search")).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new Event("jev:key")));
  release();
  await expect(page.locator("#results .q").first()).toBeVisible();
  await expect(page.locator(".toast.error")).toHaveCount(0);
  expect(searches).toBe(2);
});
