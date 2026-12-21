import { expect, test } from "@playwright/test";
import { openMore, startBrowserApp } from "./app.mjs";

// Redraws through mount() keep keyboard focus: the control that had it gets it back in the new content, and when the
// control is gone its container takes focus rather than <body>. No model calls.
let app;
let calls = 0;

test.beforeAll(async () => {
  app = await startBrowserApp(() => {
    calls++;
    return [500, { detail: { message: "This flow needs no model calls." } }];
  });
});

test.afterAll(async () => {
  await app?.close();
  expect(calls).toBe(0);
});

async function openThreeQuestions(page) {
  await page.goto(`${app.base}/workbench#build`);
  await page.getByRole("button", { name: "Raw JSON", exact: true }).click();
  const question = (text) => ({ type: "noul", instructions: text });
  await page.getByRole("textbox", { name: "Questions as JSON" }).fill(
    JSON.stringify({
      refund: question("Does the customer ask for a refund?"),
      late: question("Was the order late?"),
      rude: question("Is the message rude?"),
    }),
  );
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Question 3 id" })).toHaveValue("rude");
}

const ids = (page) =>
  page.locator("#view .build-question-card input[aria-label$=' id']").evaluateAll((els) => els.map((e) => e.value));
const bodyHasFocus = (page) => page.evaluate(() => document.activeElement === document.body);

test("Build keeps focus on the control that redrew the editor", async ({ page }) => {
  // Narrow, so moving the first question down carries its button below the fold.
  await page.setViewportSize({ width: 390, height: 850 });
  await openThreeQuestions(page);

  const down = page.getByRole("button", { name: "Move question refund down" });
  await down.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => ids(page)).toEqual(["late", "refund", "rude"]);
  await expect(down).toBeFocused();
  // The focused button scrolls into view with its card, so the focus ring stays on screen.
  await expect(down).toBeInViewport();
  await page.keyboard.press("Space");
  await expect.poll(() => ids(page)).toEqual(["late", "rude", "refund"]);
  // The button is now disabled at the bottom of the list, so the editor's view holds focus instead of <body>.
  await expect(down).toBeDisabled();
  await expect(page.locator("#view")).toBeFocused();
  expect(await bodyHasFocus(page)).toBe(false);

  // A toggle whose label flips keeps focus by its place.
  await openMore(page.getByLabel("More for question late", { exact: true }));
  const collapse = page.getByRole("button", { name: "Collapse question late" });
  await collapse.focus();
  await page.keyboard.press("Enter");
  const expand = page.getByRole("button", { name: "Expand question late" });
  await expect(expand).toBeFocused();
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Enter");
  await expect(collapse).toBeFocused();

  // A redraw that changes a field keeps that field focused.
  const type = page.getByRole("combobox", { name: "Question 2 type" });
  await type.focus();
  await type.selectOption("choice");
  await expect(type).toHaveValue("choice");
  await expect(type).toBeFocused();
});

test("a control moved up off screen comes back into view below the sticky top bar", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 850 });
  await openThreeQuestions(page);
  const up = page.getByRole("button", { name: "Move question rude up" });
  // Scroll so the button sits just below the top bar; moving its card up a place then carries it above the screen.
  await up.evaluate((el) => {
    el.scrollIntoView({ block: "start" });
    window.scrollBy(0, -(document.querySelector(".topbar").getBoundingClientRect().bottom + 4));
  });
  await up.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => ids(page)).toEqual(["refund", "rude", "late"]);
  await expect(up).toBeFocused();
  const [buttonTop, barBottom] = await page.evaluate(() => [
    document.activeElement.getBoundingClientRect().top,
    document.querySelector(".topbar").getBoundingClientRect().bottom,
  ]);
  expect(buttonTop).toBeGreaterThanOrEqual(barBottom);
});

test("Build moves focus to the editor view when the focused control disappears", async ({ page }) => {
  await openThreeQuestions(page);
  const remove = page.getByRole("button", { name: "Remove question rude" });
  await remove.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => ids(page)).toEqual(["refund", "late"]);
  await expect(remove).toHaveCount(0);
  await expect(page.locator("#view")).toBeFocused();
  expect(await bodyHasFocus(page)).toBe(false);

  // Tab continues from inside the view, not from the top of the page.
  await page.keyboard.press("Tab");
  const inView = await page.evaluate(() => document.getElementById("view").contains(document.activeElement));
  expect(inView).toBe(true);
});

test("More stays open and keeps focus on its option as the option moves", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 850 });
  await page.goto(`${app.base}/workbench#build`);
  await page.getByRole("button", { name: "Raw JSON", exact: true }).click();
  await page.getByRole("textbox", { name: "Questions as JSON" }).fill(
    JSON.stringify({
      team: {
        type: "choice",
        instructions: "Who should reply?",
        criteria: { billing: "Charges", shipping: "Parcels", other: "Anything else" },
      },
    }),
  );
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  const keys = () => page.getByPlaceholder("option_key").evaluateAll((els) => els.map((e) => e.value));
  await expect.poll(keys).toEqual(["billing", "shipping", "other"]);

  const down = page.getByRole("button", { name: "Move option billing down" });
  await expect(down).toBeHidden();
  await page.getByLabel("More for option billing", { exact: true }).press("Enter");
  await down.press("Enter");
  await expect.poll(keys).toEqual(["shipping", "billing", "other"]);
  await expect(down).toBeFocused();
  // The option that took the first place keeps its own More closed.
  await expect(page.getByRole("button", { name: "Duplicate option shipping" })).toBeHidden();

  // Run stays in the window however far down the questions the person is.
  await expect(page.getByRole("button", { name: "Run", exact: true })).toBeInViewport({ ratio: 1 });
});

test("a More opened just before a redraw stays open", async ({ page }) => {
  await page.goto(`${app.base}/workbench#build`);
  await page.getByRole("button", { name: "Raw JSON", exact: true }).click();
  await page.getByRole("textbox", { name: "Questions as JSON" }).fill(
    JSON.stringify({
      team: {
        type: "choice",
        instructions: "Who should reply?",
        criteria: { billing: "Charges", shipping: "Parcels", other: "Anything else" },
      },
      late: { type: "noul", instructions: "Was the order late?" },
    }),
  );
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  // The details toggle event comes a task after the click: open each More and redraw within that one task.
  for (const [summary, control, after] of [
    ["More for option billing", "Move option billing down", "Move option billing up"],
    ["More for question late", "Move question late first", "Move question late last"],
  ]) {
    await page.getByLabel(summary, { exact: true }).evaluate((node, label) => {
      node.click();
      node.parentElement.querySelector(`[aria-label="${label}"]`).click();
    }, control);
    await expect.soft(page.getByRole("button", { name: after, exact: true })).toBeVisible();
  }
});

test("removing a Score level never hands focus to the level that takes its number", async ({ page }) => {
  await page.goto(`${app.base}/workbench#build`);
  await page.getByRole("button", { name: "Raw JSON", exact: true }).click();
  await page.getByRole("textbox", { name: "Questions as JSON" }).fill(
    JSON.stringify({
      tone: { type: "score", instructions: "How warm is the reply?", criteria: ["Poor", "Fair", "Good"] },
    }),
  );
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  const levels = () => page.locator("#view .cr.score input").evaluateAll((els) => els.map((e) => e.value));
  await expect.poll(levels).toEqual(["Poor", "Fair", "Good"]);

  // "Fair" becomes level 0 and gets the same "Remove level 0" label: a second Enter must not remove it too.
  await page.getByRole("button", { name: "Remove level 0" }).focus();
  await page.keyboard.press("Enter");
  await expect.poll(levels).toEqual(["Fair", "Good"]);
  await expect(page.locator("#view")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(levels).toEqual(["Fair", "Good"]);
});
