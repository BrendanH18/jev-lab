import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { openBulkWith, openMore, startBrowserApp, watchErrors } from "./app.mjs";

// Bulk's results table, the Review queue and the pre-run labels stay in the page while the rest of it redraws, and a
// change redraws only what it touches. These check that what stayed is right, and that it stayed.
const questions = {
  topic: { type: "choice", instructions: "Which team?", criteria: { billing: "Money", shipping: "Parcels" } },
  urgent: { type: "noul", instructions: "Does it need a reply today?" },
};
const top = (pick, p) => ({
  type: "choice",
  choice: pick,
  probabilities: { billing: pick === "billing" ? p : 1 - p, shipping: pick === "shipping" ? p : 1 - p },
  confidence: 2 * p - 1,
});
let app;

test.beforeAll(async () => {
  app = await startBrowserApp(({ state, questions }) => {
    const n = Number(state.text.match(/\d+/)[0]);
    const topic = top(n % 2 ? "billing" : "shipping", 0.6 + (n % 8) / 20);
    const answers = Object.fromEntries(
      Object.entries(questions).map(([id, { type }]) => [id, type === "choice" ? topic : { type: "noul", noul: 0.9 }]),
    );
    return [200, { model: "jev-1.14.0", answers, usage: { input_tokens: 40, output_tokens: 4 } }];
  });
});
test.afterAll(async () => {
  await app?.close();
});

const frames = (page) =>
  page.evaluate(async () => {
    for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
  });
// A long list draws each of its cards once, a few at a time, to learn their heights.
const measured = async (list) => {
  await expect(list.locator(".queue-item").first()).toBeAttached();
  await expect(list.locator(".queue-item:not([style]), .measuring")).toHaveCount(0);
};
// How far the height of a list is from what it would be if the browser skipped no card.
const heightOff = (list) =>
  list.evaluate((el) => {
    const height = el.scrollHeight;
    el.classList.remove("long");
    const off = Math.abs(el.scrollHeight - height);
    el.classList.add("long");
    return off;
  });
// Where a control is in its scrolling list.
const placeIn = async (list, control) => {
  await measured(list);
  await frames(list.page());
  const [box, frame] = [await control.boundingBox(), await list.boundingBox()];
  return Math.round(box.y - frame.y);
};

// The guide's cell that counts the areas with unsaved work.
const unsavedAreas = async (page) => {
  const guide = page.locator("#workbench-guide");
  await openMore(guide.getByText(/^Workbench guide/));
  await openMore(guide.getByText("Page tools", { exact: true }));
  return guide
    .getByRole("row", { name: /^Areas with unsaved work/ })
    .getByRole("cell")
    .nth(1);
};

const ticket = (n, _expect) => JSON.stringify({ text: `Ticket ${n} about an order`, ...(_expect ? { _expect } : {}) });

// Saves a dataset and check called `name`, and opens the Review queue of the decisions its gate made about `rows`.
async function openReviewQueue(page, name, rows, asked = questions) {
  const { id, gate } = await page.evaluate(
    async ([name, asked]) => {
      const token = document.querySelector('meta[name="jev-csrf"]').content;
      const post = async (path, body) => {
        const headers = { "Content-Type": "application/json", "X-Jev-Token": token };
        const response = await fetch(`/api/workbench/${path}`, { method: "POST", headers, body: JSON.stringify(body) });
        if (!response.ok) throw new Error(await response.text());
        return response.json();
      };
      const [topic, urgent] = Object.keys(asked);
      const labeled = [{ text: "Ticket 0", _expect: { [topic]: "billing", [urgent]: false } }];
      const { dataset } = await post("datasets", { name, questions: asked, rows: labeled });
      const check = { gates: { [topic]: 0.9 }, model: "jev-1.14.0", min_accuracy: 0.8 };
      await post("checks", { id: dataset.id, check });
      return { id: dataset.id, gate: (await post("gate/export", { dataset: dataset.id })).javascript };
    },
    [name, asked],
  );
  const provenance = JSON.parse(gate.match(/export const PROVENANCE = (\{[^}]+\});/)[1]);
  const [topic, urgent] = Object.keys(asked);
  const answers = { [topic]: "billing", [urgent]: true };
  const decisions = rows.map((row) =>
    JSON.stringify({ row, route: "review", held: [topic], rules: [], answers, provenance }),
  );
  await page.reload();
  const dataset = page.locator(`[data-dataset-id="${id}"]`);
  await openMore(dataset.getByText("More check actions", { exact: true }));
  await dataset.getByRole("button", { name: "Review queue", exact: true }).click();
  await page.getByRole("textbox", { name: `Gate decisions for ${id}` }).fill(decisions.join("\n"));
  await page.getByRole("button", { name: "Read decisions", exact: true }).click();
  return id;
}

test("the results table keeps its rows and shows every label, question, threshold and mode change", async ({
  page,
}) => {
  const errors = watchErrors(page);
  await page.goto(`${app.base}/workbench`);
  const rowsBox = await openBulkWith(page, questions);
  await rowsBox.fill(
    [1, 2, 3, 4].map((n) => ticket(n, { topic: n % 2 ? "billing" : "shipping", urgent: n < 3 })).join("\n"),
  );
  await page.getByRole("button", { name: "Run 4 rows" }).click();
  const table = page.locator("#bulk-table");
  const row = (n) => table.locator("tbody tr").filter({ hasText: `Ticket ${n} ` });
  const label = (n) => row(n).getByRole("combobox");
  await expect(row(1)).toContainText("Right");
  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  await expect(table.getByRole("columnheader", { name: "label · topic" })).toBeVisible();
  await expect(table.getByRole("columnheader", { name: "route" })).toBeVisible();
  await table.evaluate((el) => el.querySelectorAll("tbody tr").forEach((tr) => (tr.wasHere = true)));
  const kept = () => table.evaluate((el) => [...el.querySelectorAll("tbody tr")].every((tr) => tr.wasHere));

  // A label changes the result of its own row, and the picker keeps focus.
  await label(1).focus();
  await label(1).selectOption("shipping");
  await expect(row(1)).toContainText("Wrong");
  await expect(row(2)).toContainText("Right");
  await expect(label(1)).toBeFocused();
  await label(1).selectOption("");
  await expect(row(1)).not.toContainText(/Right|Wrong/);
  await label(1).selectOption("shipping");
  await expect(row(1)).toContainText("Wrong");

  // The threshold routes rows in place: ticket 1 has probability 0.65, ticket 4 has 0.80.
  const threshold = page.locator("#calibrate input[type=range]");
  await threshold.fill("0.4");
  await expect(row(1)).toContainText("Review");
  await expect(row(4)).toContainText("Auto");
  await expect(row(1)).toHaveClass("below");

  // Another question brings its own labels and results, and the first one's edited label is still there after it.
  const question = page.getByRole("combobox", { name: "Question to calibrate" });
  await question.selectOption("urgent");
  await expect(table.getByRole("columnheader", { name: "label · urgent" })).toBeVisible();
  await expect(label(1)).toHaveValue("yes");
  await expect(label(3)).toHaveValue("no");
  await expect(row(1)).toContainText("Right");
  await expect(row(3)).toContainText("Wrong");
  await question.selectOption("topic");
  await expect(label(1)).toHaveValue("shipping");
  await expect(row(1)).toContainText("Wrong");

  // Basic has no route column, sorting moves the same rows, and leaving the tab changes nothing.
  await page.getByRole("button", { name: "Basic", exact: true }).click();
  await expect(table.getByRole("columnheader", { name: "route" })).toHaveCount(0);
  await expect(row(4)).not.toContainText("Auto");
  await expect(row(1)).toHaveClass("");
  await table.getByRole("button", { name: "Sort by row number" }).click();
  await expect(table.locator("tbody tr").first()).toContainText("Ticket 4");
  await page.getByRole("tab", { name: "Build", exact: true }).click();
  await page.getByRole("tab", { name: "Bulk", exact: true }).click();
  await expect(table.locator("tbody tr").first()).toContainText("Ticket 4");
  await expect(label(1)).toHaveValue("shipping");
  expect(await kept()).toBe(true);

  // A new run has a table of its own.
  page.on("dialog", (dialog) => dialog.accept());
  await rowsBox.fill([5, 6].map((n) => ticket(n)).join("\n"));
  await page.getByRole("button", { name: "Run 2 rows" }).click();
  await expect(table.locator("tbody tr")).toHaveCount(2);
  await expect(table).not.toContainText("Ticket 4");
  await expect(label(5)).toHaveValue("");
  expect(await kept()).toBe(false);
  expect(errors).toEqual([]);
});

test("a label in a long Review queue redraws its own row, where the list was scrolled to", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(`${app.base}/workbench#bulk`);
  const rows = Array.from({ length: 40 }, (_, i) => ({ text: `Ticket ${i + 1} about an order` }));
  const id = await openReviewQueue(page, "Long queue", rows);
  const list = page.locator(".queue-list");
  const card = (line) => page.locator(`#queue-${id}-${line}`);
  const topic = (line) => card(line).getByRole("combobox", { name: `Label topic for line ${line}` });
  await expect(card(40)).toBeAttached();
  await list.evaluate((el) => el.querySelectorAll(".queue-item").forEach((item) => (item.wasHere = true)));

  const unsaved = await unsavedAreas(page);
  await expect(unsaved).toHaveText("0");
  await topic(12).scrollIntoViewIfNeeded();
  await topic(12).focus();
  const before = await placeIn(list, topic(12));
  expect(await list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await topic(12).selectOption("shipping");
  await expect(page.locator(`#queue-status-${id}`)).toHaveText(/^1 of 40 rows ready · 39 incomplete · showing 40/);
  await expect(card(12)).toContainText("ready");
  await expect(card(12)).toContainText("gate: billing");
  await expect(unsaved).toHaveText("1");
  await expect(topic(12)).toBeFocused();
  await expect(page.getByRole("button", { name: /^Add 1 labeled row / })).toBeEnabled();
  expect(await placeIn(list, topic(12))).toBe(before);
  const redrawn = () =>
    list.evaluate((el) =>
      [...el.querySelectorAll(".queue-item")].filter((item) => !item.wasHere).map((item) => item.id),
    );
  expect(await redrawn()).toEqual([`queue-${id}-12`]);

  // The label survives a redraw of the whole page, and the next incomplete row is brought to the middle of the list.
  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  await expect(topic(12)).toHaveValue("shipping");
  await page.getByRole("button", { name: "Next incomplete row" }).click();
  await expect(topic(13)).toBeFocused();
  await expect(card(12)).toHaveCount(0);
  const offCentre = () =>
    card(13).evaluate((el) => {
      const [box, frame] = [el.getBoundingClientRect(), el.parentElement.getBoundingClientRect()];
      return Math.abs((box.top + box.bottom) / 2 - (frame.top + frame.bottom) / 2);
    });
  await expect.poll(offCentre).toBeLessThan(2);
  await page.getByRole("combobox", { name: "Labeling status" }).selectOption("ready");
  await expect(list.locator(".queue-item")).toHaveCount(1);
  await expect(topic(12)).toHaveValue("shipping");
  expect(errors).toEqual([]);
});

test("a pre-run label redraws its own row and is applied with the rest", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(`${app.base}/workbench`);
  const rowsBox = await openBulkWith(page, questions);
  await rowsBox.fill(Array.from({ length: 30 }, (_, i) => ticket(i + 1)).join("\n"));
  // Browsers without checkVisibility still need the real heights of the cards.
  await page.evaluate(() => delete Element.prototype.checkVisibility);
  await page.getByRole("button", { name: "Label missing rows" }).click();
  const list = page.locator("#prelabel-queue");
  const topic = (n) => page.getByRole("combobox", { name: `Label topic for row ${n}`, exact: true });
  await expect(topic(30)).toBeAttached();
  await list.evaluate((el) => el.querySelectorAll(".queue-item").forEach((item) => (item.wasHere = true)));
  const unsaved = await unsavedAreas(page);
  const areas = Number(await unsaved.textContent());
  await topic(9).focus();
  const before = await placeIn(list, topic(9));
  await topic(9).selectOption("shipping");
  await expect(unsaved).toHaveText(String(areas + 1));
  await expect(topic(9)).toBeFocused();
  await expect(topic(9)).toHaveValue("shipping");
  expect(await placeIn(list, topic(9))).toBe(before);
  const redrawn = await list.evaluate((el) =>
    [...el.querySelectorAll(".queue-item")].filter((item) => !item.wasHere).map((item) => item.id),
  );
  expect(redrawn).toEqual(["prelabel-row-8"]);

  // The filter keeps the keyboard's place while the rows below it change.
  const status = page.getByRole("combobox", { name: "Pre-run labeling status" });
  await status.focus();
  await page.keyboard.press("End");
  await expect(status).toHaveValue("ready");
  await expect(list.locator(".queue-item")).toHaveCount(0);
  await expect(status).toBeFocused();
  await page.keyboard.press("Home");
  await expect(topic(9)).toHaveValue("shipping");
  await expect(status).toBeFocused();

  // Typing in the rows box puts the drafts away; the same rows bring them back.
  const rows = await rowsBox.inputValue();
  await rowsBox.fill(`${rows}\n${ticket(31)}`);
  await expect(list).toHaveCount(0);
  await rowsBox.fill(rows);
  await expect(topic(9)).toHaveValue("shipping");
  await page.getByRole("button", { name: "Apply 1 labels to rows" }).click();
  await expect(rowsBox).toHaveValue(/Ticket 9 about an order","_expect":\{"topic":"shipping"\}/);
  await expect(list).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("on a phone, a long queue ends where it says and its filter stays where it is", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${app.base}/workbench`);
  const long = (n) =>
    JSON.stringify({ text: `Ticket ${n}${" about an order that is late".repeat(1 + ((n * 7) % 12))}` });
  const rows = Array.from({ length: 60 }, (_, i) => long(i + 1));

  const reachesItsEnd = async (list) => {
    await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await frames(page);
    expect(await list.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
  };
  // A key press on a filter changes the rows below it and nothing about where the filter is.
  const staysPut = async (filter, list) => {
    await filter.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await filter.focus();
    const before = await filter.boundingBox();
    for (const [key, value, count] of [
      ["End", "ready", 0],
      ["Home", "all", 60],
    ]) {
      await page.keyboard.press(key);
      await expect(filter).toHaveValue(value);
      await expect(list.locator(".queue-item")).toHaveCount(count);
      await frames(page);
      await expect(filter).toBeFocused();
      expect(Math.abs((await filter.boundingBox()).y - before.y)).toBeLessThan(2);
    }
  };

  await (await openBulkWith(page, questions)).fill(rows.join("\n"));
  await page.getByRole("button", { name: "Label missing rows" }).click();
  const prelabel = page.locator("#prelabel-queue");
  await expect.poll(() => heightOff(prelabel)).toBeLessThan(3);
  await reachesItsEnd(prelabel);
  await staysPut(page.getByRole("combobox", { name: "Pre-run labeling status" }), prelabel);
  expect(await heightOff(prelabel)).toBeLessThan(3);
  await page.setViewportSize({ width: 700, height: 844 });
  await expect.poll(() => heightOff(prelabel)).toBeLessThan(3);
  await page.setViewportSize({ width: 390, height: 844 });

  const id = await openReviewQueue(page, "Phone queue", rows.map(JSON.parse));
  const review = page.locator(`#queue-rows-${id} .queue-list`);
  await expect.poll(() => heightOff(review)).toBeLessThan(3);
  await reachesItsEnd(review);
  await staysPut(page.getByRole("combobox", { name: "Labeling status", exact: true }), review);
  expect(errors).toEqual([]);
});

test("a label for new traffic counts at once, and the form names the model that is typed", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(`${app.base}/workbench#bulk`);
  await page.evaluate(async (asked) => {
    const token = document.querySelector('meta[name="jev-csrf"]').content;
    const post = async (path, body) => {
      const headers = { "Content-Type": "application/json", "X-Jev-Token": token };
      const response = await fetch(`/api/workbench/${path}`, { method: "POST", headers, body: JSON.stringify(body) });
      if (!response.ok) throw new Error(await response.text());
    };
    // Every saved row is about shipping, so new rows about billing have no labeled row like them.
    const rows = [2, 4, 6].map((n) => ({ text: `Ticket ${n}`, _expect: { topic: "shipping", urgent: true } }));
    await post("datasets", { name: "New traffic", questions: asked, rows });
    await post("checks", { id: "new-traffic", check: { gates: { topic: 0 }, model: "jev-1.14.0", min_accuracy: 0.5 } });
  }, questions);
  await page.reload();
  const dataset = page.locator('[data-dataset-id="new-traffic"]');
  await openMore(dataset.getByText("More check actions", { exact: true }));
  await dataset.getByRole("button", { name: "Compare new rows" }).click();
  await dataset.getByRole("textbox", { name: /^New rows to compare with/ }).fill("Ticket 1\nTicket 3\nTicket 5");
  await dataset.getByRole("button", { name: "Compare · 6 calls" }).click();
  await dataset.getByRole("button", { name: "Label new traffic · 3 rows" }).click();
  await expect(dataset.getByRole("button", { name: /^Add 0 labeled rows/ })).toBeDisabled();

  const model = dataset.getByRole("combobox", { name: "Model to ask for the new-traffic check" });
  await model.fill("jev-1.15.0");
  const form = dataset.getByText(/^Paste rows the gate will see now/);
  await expect(form).toContainText("sent to jev-1.15.0,");
  const topic = dataset.getByRole("combobox", { name: /^Label topic for / });
  const unsaved = await unsavedAreas(page);
  await expect(unsaved).toHaveText("0");
  await topic.nth(1).focus();
  await topic.nth(1).selectOption("billing");
  await expect(dataset.getByRole("button", { name: /^Add 1 labeled row / })).toBeEnabled();
  await expect(dataset.locator(".queue-item.done")).toHaveCount(1);
  await expect(topic.nth(1)).toBeFocused();
  await expect(form).toContainText("sent to jev-1.15.0,");
  await expect(unsaved).toHaveText("1");

  // A label made while a restore is previewed takes the preview away: it no longer describes the queue.
  await openMore(dataset.getByText("Save or restore traffic labels", { exact: true }));
  const saved = page.waitForEvent("download");
  await dataset.getByRole("button", { name: "Download traffic labeling draft" }).click();
  const draft = await readFile(await (await saved).path());
  const chooser = page.waitForEvent("filechooser");
  await dataset.getByRole("button", { name: "Restore traffic labeling draft" }).click();
  await (await chooser).setFiles({ name: "draft.json", mimeType: "application/json", buffer: draft });
  const preview = dataset.getByText("Traffic labeling draft preview", { exact: true });
  await expect(preview).toBeVisible();
  await topic.nth(1).selectOption("");
  await expect(preview).toHaveCount(0);
  await expect(dataset.getByRole("button", { name: /^Add 0 labeled rows/ })).toBeDisabled();
  await model.fill("");
  await expect(form).toContainText("sent to jev-1.14.0,");
  expect(errors).toEqual([]);
});

test("rows and cards that stay show a picture that comes later and a guideline that was changed", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(`${app.base}/workbench`);
  const photo = (n) => ({ text: `Ticket ${n} about an order`, _image: "torn-bag" });
  const rowsBox = await openBulkWith(page, questions);
  await rowsBox.fill([1, 2].map((n) => JSON.stringify(photo(n))).join("\n"));
  await page.getByRole("button", { name: "Run 2 rows" }).click();
  const thumbs = page.locator("#bulk-table .row-thumb");
  await expect(thumbs).toHaveCount(2);
  // As after a picture could not be loaded, and again after it was.
  const pictures = (loaded) =>
    page.evaluate(async (loaded) => {
      const module = (file) =>
        import(performance.getEntriesByType("resource").find(({ name }) => new URL(name).pathname.endsWith(file)).name);
      const { pictures } = (await module("/workbench-state.js")).W.bulk;
      window.photo ||= pictures["torn-bag"];
      if (loaded) pictures["torn-bag"] = window.photo;
      else delete pictures["torn-bag"];
      (await module("/workbench.js")).render();
    }, loaded);
  await pictures(false);
  await expect(thumbs).toHaveCount(0);
  await pictures(true);
  await expect(thumbs).toHaveCount(2);

  page.on("dialog", (dialog) => dialog.accept());
  const id = await openReviewQueue(page, "Photo queue", [photo(1), photo(2)]);
  const cards = page.locator(`#queue-rows-${id} .queue-item`);
  await expect(cards.locator("img")).toHaveCount(2);
  await pictures(false);
  await expect(cards.locator("img")).toHaveCount(0);
  await pictures(true);
  await expect(cards.locator("img")).toHaveCount(2);

  const dataset = page.locator(`[data-dataset-id="${id}"]`);
  await openMore(dataset.getByText("More dataset actions", { exact: true }));
  await dataset.getByRole("button", { name: "Guidelines", exact: true }).click();
  for (const [button, note] of [
    ["Guidelines", "Money questions go to billing."],
    ["Guidelines · 1", "Refunds go to billing too."],
  ]) {
    await expect(dataset.getByRole("button", { name: button, exact: true })).toBeVisible();
    await dataset.getByRole("textbox", { name: "Labeling note for topic" }).fill(note);
    await dataset.getByRole("button", { name: "Save guidelines" }).click();
    await expect(cards.locator("details.guideline")).toHaveCount(2);
    await expect(cards.locator("details.guideline").first()).toContainText(note);
  }
  expect(errors).toEqual([]);
});

test("an invalid label leaves its picker once another is chosen, and edited rows drop an attached cut", async ({
  page,
}) => {
  const errors = watchErrors(page);
  await page.goto(`${app.base}/workbench`);
  const rowsBox = await openBulkWith(page, questions);
  const rows = Array.from({ length: 30 }, (_, i) =>
    ticket(i + 1, { topic: i === 0 ? "sales" : i % 2 ? "shipping" : "billing" }),
  );
  await rowsBox.fill(rows.join("\n"));
  await page.getByRole("button", { name: "Run 30 rows" }).click();
  const label = page.getByRole("combobox", { name: "Label for row 1", exact: true });
  await expect(label.locator("option")).toHaveText(["—", "billing", "shipping", "sales (invalid)"]);
  await label.selectOption("billing");
  await expect(label.locator("option")).toHaveText(["—", "billing", "shipping"]);
  await expect(label).toHaveValue("billing");

  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  const sets = page.locator("#answer-sets");
  const attach = sets.getByRole("button", { name: /^Attach/ });
  await attach.click();
  await expect(sets.getByRole("button", { name: /^Remove/ })).toBeVisible();
  await rowsBox.fill(`${rows.join("\n")}\n${ticket(31)}`);
  await expect(sets.getByRole("button", { name: /^Remove/ })).toHaveCount(0);
  await expect(attach).toBeDisabled();
  expect(errors).toEqual([]);
});

test("the results table hides a held-out row's answers", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(`${app.base}/workbench`);
  const rowsBox = await openBulkWith(page, questions);
  const held = JSON.stringify({ text: "Ticket 3 about an order", _test: true, _expect: { topic: "billing" } });
  await rowsBox.fill([ticket(1, { topic: "billing" }), held].join("\n"));
  await page.getByRole("button", { name: "Run 2 rows" }).click();
  const row = (n) => page.locator("#bulk-table tbody tr").filter({ hasText: `Ticket ${n} ` });
  await expect(row(1).locator("td").nth(2)).toContainText("billing");
  for (const cell of [2, 3]) await expect(row(3).locator("td").nth(cell)).toHaveText("hidden");
  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  for (const cell of [2, 3]) await expect(row(3).locator("td").nth(cell)).toHaveText("hidden");
  await expect(row(3)).not.toContainText(/%|Right|Wrong|Auto/);
  expect(errors).toEqual([]);
});

test("the page keeps its height and its text while the browser skips the parts out of view", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(`${app.base}/workbench`);
  const rowsBox = await openBulkWith(page, questions);
  await rowsBox.fill(
    Array.from({ length: 60 }, (_, i) => ticket(i + 1, { topic: "billing", urgent: true })).join("\n"),
  );
  await page.getByRole("button", { name: "Run 60 rows" }).click();
  const table = page.locator("#bulk-table");
  const skipped = () =>
    table
      .locator("td")
      .first()
      .evaluate((el) => !el.checkVisibility({ contentVisibilityAuto: true }));
  const height = () => page.evaluate(() => document.documentElement.scrollHeight);
  await expect(table.locator("tbody tr").filter({ hasText: /Right|Wrong/ })).toHaveCount(60);
  const toTable = async () => {
    await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    await expect.poll(skipped).toBe(false);
  };
  const toTop = async () => {
    await page.evaluate(() => scrollTo(0, 0));
    await expect.poll(skipped).toBe(true);
  };
  // Policy still fills in after the labels are scored, and the table's height counts once it has been in view with its
  // results.
  await toTable();
  await toTop();
  let before = 0;
  await expect.poll(async () => before === (before = await height()), { intervals: [400] }).toBe(true);
  await expect(table.getByRole("combobox", { name: "Label for row 60" })).toHaveValue("billing");
  await toTable();
  expect(await height()).toBe(before);
  await toTop();
  expect(await height()).toBe(before);
  expect(errors).toEqual([]);
});

test("a part out of view holds its real height after its text changes or the window does", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(`${app.base}/workbench`);
  const rowsBox = await openBulkWith(page, questions);
  const label = (i) => (i < 20 ? { topic: "billing" } : undefined);
  const rows = Array.from({ length: 30 }, (_, i) => ticket(i + 1, label(i))).join("\n");
  await rowsBox.fill(rows);
  await page.getByRole("button", { name: "Run 30 rows" }).click();
  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  await expect(page.locator("#calibrate svg").first()).toBeAttached();
  await page.getByRole("button", { name: "Label missing rows" }).click();
  await measured(page.locator("#prelabel-queue"));
  // Which parts take up another height than they do when they are drawn, except the table: nothing sits below it.
  const wrong = () =>
    page.evaluate(() =>
      [...document.querySelectorAll(".skip-offscreen:not(#bulk-table)")].flatMap((part) => {
        const held = part.offsetHeight;
        part.style.contentVisibility = "visible";
        const real = part.offsetHeight;
        part.style.contentVisibility = "";
        return Math.abs(held - real) > 1 ? [`${part.id}: ${held}, really ${real}`] : [];
      }),
    );
  const settled = async () => {
    await frames(page);
    await expect.poll(() => page.locator(".skip-offscreen").count()).toBeGreaterThan(4);
    await expect.poll(wrong).toEqual([]);
  };
  await page.evaluate(() => scrollTo(0, 0));
  await settled();
  const tall = await page.locator("#prelabel-panel").evaluate((el) => el.offsetHeight);
  await rowsBox.fill(`${rows}\n${ticket(31)}`);
  await settled();
  expect(await page.locator("#prelabel-panel").evaluate((el) => el.offsetHeight)).toBeLessThan(tall / 2);
  for (const width of [820, 390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await settled();
    // Calibrate draws its chart again a moment after the window changed.
    await page.waitForTimeout(400);
    await settled();
  }
  // A jump right after a part above changed lands where it says. The part first holds more, and then as much as before.
  await page.locator("#workbench-guide").evaluate((el) => (el.style.marginBottom = "3000px"));
  const panel = page.locator("#prelabel-panel");
  const costs = page.locator("#costs input").first();
  for (const change of [
    (el) => {
      el.append(document.createElement("div"));
      el.lastChild.style.height = "900px";
    },
    (el) => el.lastChild.remove(),
  ]) {
    await page.evaluate(() => scrollTo(0, 0));
    await settled();
    const skipped = (el) => !el.firstElementChild.checkVisibility({ contentVisibilityAuto: true });
    await expect.poll(() => panel.evaluate(skipped)).toBe(true);
    await panel.evaluate(change);
    await page.waitForTimeout(60);
    const landed = await costs.evaluate((el) => {
      el.focus();
      return el.getBoundingClientRect().y;
    });
    await page.waitForTimeout(300);
    expect(Math.abs((await costs.boundingBox()).y - landed)).toBeLessThan(2);
    await expect(costs).toBeInViewport();
    await costs.evaluate((el) => el.blur());
  }
  await page.evaluate(() => scrollTo(0, 0));
  // Text of another length in as many elements.
  const note = page.locator("#policy p").first();
  await note.evaluate((el) => (el.textContent = "Longer than before. ".repeat(200)));
  await page.waitForTimeout(200);
  await settled();
  expect(errors).toEqual([]);
});

test("cards that were seen take the width of a window that got narrower", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(`${app.base}/workbench`);
  const many = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`topic_${i + 1}`, questions.topic]));
  const rowsBox = await openBulkWith(page, many);
  await page.getByRole("tab", { name: "Build", exact: true }).click();
  const fits = (list, cards) =>
    expect
      .poll(() =>
        list.evaluate((el, cards) => {
          const inside = el.clientWidth - Number.parseFloat(getComputedStyle(el).paddingLeft) * 2;
          return [...el.querySelectorAll(cards)].filter((card) => Math.abs(card.offsetWidth - inside) > 1).length;
        }, cards),
      )
      .toBe(0);
  const list = page.locator(".qlist");
  await expect(list.locator(":scope > *")).toHaveCount(9);
  for (const card of await list.locator(":scope > *").all()) {
    await card.scrollIntoViewIfNeeded();
    await frames(page);
  }
  for (const width of [1000, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await fits(list, ":scope > *");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }

  // The cards of a labeling queue are measured at the new width.
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.getByRole("tab", { name: "Bulk", exact: true }).click();
  const long = (n) => JSON.stringify({ text: `Ticket ${n}${" about an order that is late".repeat(1 + (n % 12))}` });
  await rowsBox.fill(Array.from({ length: 40 }, (_, i) => long(i + 1)).join("\n"));
  await page.getByRole("button", { name: "Label missing rows" }).click();
  const queue = page.locator("#prelabel-queue");
  await measured(queue);
  // Each card is seen, and with it the browser remembers its size.
  const seen = async () => {
    for (let top = 0; top < (await queue.evaluate((el) => el.scrollHeight)); top += 500) {
      await queue.evaluate((el, top) => (el.scrollTop = top), top);
      await frames(page);
    }
  };
  await seen();
  await page.setViewportSize({ width: 390, height: 844 });
  await fits(queue, ".queue-item");
  await expect.poll(() => heightOff(queue)).toBeLessThan(3);

  // The same while the queue is out of view. The card at the top of the list stays there.
  await seen();
  const card = queue.locator(".queue-item").nth(20);
  const place = () =>
    card.evaluate((el) => el.getBoundingClientRect().top - el.parentElement.getBoundingClientRect().top);
  const below = await place();
  await queue.evaluate((el, below) => (el.scrollTop += below), below);
  await frames(page);
  const before = await place();
  await page.evaluate(() => {
    document.body.style.paddingBottom = "5000px";
    scrollTo(0, document.documentElement.scrollHeight);
  });
  await expect.poll(() => card.evaluate((el) => el.checkVisibility({ contentVisibilityAuto: true }))).toBe(false);
  await page.setViewportSize({ width: 1000, height: 844 });
  await page.waitForTimeout(300);
  await queue.scrollIntoViewIfNeeded();
  await measured(queue);
  await expect.poll(() => heightOff(queue)).toBeLessThan(3);
  expect(Math.abs((await place()) - before)).toBeLessThan(3);
  expect(errors).toEqual([]);
});

test("on a phone, a long question name leaves no control out of reach", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${app.base}/workbench#bulk`);
  const [topic, urgent] = ["customer_asks_for_a_refund_or_replacement", "needs_a_reply_before_tomorrow_at_noon"];
  const named = { [topic]: questions.topic, [urgent]: questions.urgent };
  const rows = Array.from({ length: 30 }, (_, i) => ticket(i, i < 15 && { [topic]: "billing", [urgent]: true }));
  const unlabeled = rows.map((row) => ({ text: JSON.parse(row).text }));
  await openReviewQueue(page, "Long names", unlabeled, named);
  // Set the Build questions after the reload in openReviewQueue. Leave both queues long enough to skip offscreen cards.
  await page.getByRole("tab", { name: "Build", exact: true }).click();
  const rowsBox = await openBulkWith(page, named);
  await rowsBox.fill(rows.join("\n"));
  await page.getByRole("button", { name: "Run 30 rows" }).click();
  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  await expect(page.locator("#bulk-table thead")).toContainText(topic);
  await expect(page.locator("#cal-chart svg")).toBeAttached();
  await expect(page.locator("#pol-tunes")).toContainText(topic);
  await page.getByRole("button", { name: "Label missing rows" }).click();
  await measured(page.locator("#prelabel-queue"));
  await expect(page.locator(".queue-list.long")).toHaveCount(2);
  // A skipped part cuts off what is wider than it is. Only a part that scrolls may hold something wider.
  const cutOff = () =>
    page.evaluate(() => {
      const clips = (el) => /auto|scroll|hidden|clip/.test(getComputedStyle(el).overflowX);
      const scrolls = (el, part) => el !== part && (clips(el) || scrolls(el.parentElement, part));
      const [, ...panels] = document.querySelector("#bulk-table").parentElement.children;
      return [...panels, ...document.querySelectorAll(".queue-item")].flatMap((part) => {
        const edge = part.getBoundingClientRect().right + 8;
        // Text may be wider than the box it is in.
        const right = (el) => {
          const texts = [...el.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE);
          const ranges = texts.map((node) => {
            const range = document.createRange();
            range.selectNode(node);
            return range;
          });
          return Math.max(...[el, ...ranges].map((it) => it.getBoundingClientRect().right));
        };
        return [...part.querySelectorAll("*")]
          .filter((el) => right(el) > edge && !scrolls(el.parentElement, part))
          .map((el) => `${part.id || part.className}: ${el.tagName} .${el.className} ${el.textContent.slice(0, 40)}`);
      });
    });
  for (const width of [390, 360, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(() => {
      for (const more of document.querySelectorAll("#view details")) more.open = true;
    });
    await frames(page);
    expect.soft(await cutOff(), `${width} px`).toEqual([]);
  }
  expect(errors).toEqual([]);
});
