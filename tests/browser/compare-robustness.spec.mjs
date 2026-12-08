import { expect, test } from "@playwright/test";
import { startBrowserApp } from "./app.mjs";

// Compare's robustness checks in docs/workbench.md: the order check, order averaging, the input check, Compare by
// slice, and the labeling handoff for disagreements.

const TOPIC = {
  type: "choice",
  instructions: "Which team should handle the message?",
  criteria: {
    billing: "Charges, refunds, and invoices",
    shipping: "Parcels and delivery",
    account: "Sign-in and profile changes",
  },
};
const PRIORITY = {
  type: "choice",
  instructions: "How soon should the team reply?",
  criteria: { high: "Within the hour", low: "Within two days" },
};
const URGENT = { type: "noul", instructions: "Does the message need a reply today?" };
// jev/perturb.py's sentences for "with an unrelated sentence added".
const DISTRACTORS = [
  "Sent from my phone.",
  "Unrelated, but it is raining here today.",
  "I hope your week is going well.",
  "Thanks for reading this.",
  "I am writing this on my lunch break.",
];

// The stub records each call's state and the order of its Choice options. `choose` gives a Choice answer, as the
// option picked or probabilities for every option; `noul` gives a Noul probability; a call `fail` accepts gets a
// 422, which the SDK does not retry.
const stub = { calls: [], choose: null, noul: null, fail: null };
let app;

const spread = (options, pick) =>
  Object.fromEntries(options.map((option) => [option, option === pick ? 0.8 : 0.2 / (options.length - 1)]));

test.beforeAll(async () => {
  app = await startBrowserApp((body) => {
    const lists = {};
    for (const [qid, q] of Object.entries(body.questions)) {
      if (q.type === "choice") lists[qid] = Object.keys(q.criteria);
    }
    const call = { state: body.state, lists };
    stub.calls.push(call);
    if (stub.fail(call)) return [422, { detail: { message: "stub: this call fails" } }];
    const answers = {};
    for (const [qid, q] of Object.entries(body.questions)) {
      if (q.type === "noul") {
        answers[qid] = { type: "noul", noul: stub.noul(call) };
        continue;
      }
      const picked = stub.choose(call, qid);
      const probabilities = typeof picked === "string" ? spread(lists[qid], picked) : picked;
      const choice = Object.keys(probabilities).reduce((a, b) => (probabilities[b] > probabilities[a] ? b : a));
      answers[qid] = { type: "choice", choice, probabilities, confidence: probabilities[choice] };
    }
    return [200, { model: "jev-1.14.0", answers, usage: { input_tokens: 100, output_tokens: 1 } }];
  });
});

test.afterAll(async () => {
  await app?.close();
});

test.beforeEach(() => {
  stub.calls = [];
  stub.choose = () => {
    throw new Error("this test asks no Choice question");
  };
  stub.noul = () => 0.8;
  stub.fail = () => false;
});

async function openCompare(page) {
  const errors = [];
  const dialogs = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    dialog.accept();
  });
  await page.goto(`${app.base}/workbench#compare`);
  return { errors, dialogs };
}

const editor = (page, name) => page.getByLabel(`Variant ${name} questions as JSON`);
const rowsBox = (page) => page.getByLabel("Rows, shared with the Bulk tab");
// The report table with this column heading.
const tableWith = (page, header) =>
  page.locator("table", { has: page.getByRole("columnheader", { name: header, exact: true }) });
const summaryCells = (page, label) =>
  page
    .locator("#compare-report")
    .getByRole("row", { name: new RegExp(`^${label}`) })
    .locator("td");

test("Reverse A's options makes an order check, and its disagreements slice and open blank labels", async ({
  page,
}) => {
  const { errors, dialogs } = await openCompare(page);
  const reverse = page.getByRole("button", { name: "Reverse A's options" });

  // Options named by whole numbers always list in ascending order, so the button cannot reorder them and says so.
  const tier = { type: "choice", instructions: "Which support tier?", criteria: { 1: "Self-serve", 2: "Staff" } };
  await editor(page, "A").fill(JSON.stringify({ tier }));
  await editor(page, "B").fill(JSON.stringify({ urgent: URGENT }));
  await reverse.click();
  await expect(
    page.getByRole("alert").filter({ hasText: "options named by whole numbers always list in ascending order" }),
  ).toBeVisible();
  expect(JSON.parse(await editor(page, "B").inputValue())).toEqual({ urgent: URGENT });

  // B becomes A with A's model and each Choice question's options reversed. It also resets B's rows and asking.
  await editor(page, "A").fill(JSON.stringify({ topic: TOPIC, priority: PRIORITY, urgent: URGENT }));
  await page.getByLabel("Variant A model").fill("jev-1.14.0");
  await page.getByLabel("Variant B model").fill("jev-preview");
  await page.getByLabel("Rows variant B is sent").selectOption({ label: "The rows, with typos" });
  await page.getByLabel("How variant B asks").selectOption("both");
  await reverse.click();
  await expect(page.getByText("B is A with each Choice question's options in reverse order")).toBeVisible();
  const b = JSON.parse(await editor(page, "B").inputValue());
  expect(Object.keys(b)).toEqual(["topic", "priority", "urgent"]);
  expect(b).toEqual({ topic: TOPIC, priority: PRIORITY, urgent: URGENT }); // the same instructions and descriptions
  expect(Object.keys(b.topic.criteria)).toEqual(["account", "shipping", "billing"]);
  expect(Object.keys(b.priority.criteria)).toEqual(["low", "high"]);
  await expect(page.getByLabel("Variant B model")).toHaveValue("jev-1.14.0");
  await expect(page.getByLabel("Rows variant B is sent")).toHaveValue("");
  await expect(page.getByLabel("How variant B asks")).toHaveValue("");

  // Row 1 is held out. The parcel row follows the position, the declined card moves to the middle option when
  // reversed, and the double charge reads the row.
  const source = [
    { text: "Copy of last month's invoice", channel: "email", _test: true, _expect: { topic: "billing" } },
    { text: "I was charged twice for one order", channel: "email", _expect: { topic: "billing" } },
    { text: "Where is my parcel?", channel: "phone" },
    { text: "My card was declined after the move", channel: "email", _expect: { topic: "billing" } },
  ]
    .map((row) => JSON.stringify(row))
    .join("\n");
  stub.choose = ({ state, lists }, qid) => {
    if (state.text.includes("parcel")) return lists[qid][0];
    if (qid === "priority") return "high";
    return state.text.includes("declined") && lists.topic[0] !== "billing" ? "shipping" : "billing";
  };
  await rowsBox(page).fill(source);
  await page.locator("#cmp-run").click();
  await expect(
    page.getByRole("heading", {
      name: "Order check: how often an answer changes when only the order of the options changes",
    }),
  ).toBeVisible();
  expect(stub.calls).toHaveLength(6); // three tuning rows, once in each order
  expect(stub.calls.map(({ state }) => state.text)).not.toContain("Copy of last month's invoice");
  const reversed = stub.calls.filter(({ lists }) => lists.topic[0] === "account");
  expect(reversed.map(({ lists }) => lists)).toEqual(
    Array(3).fill({ topic: ["account", "shipping", "billing"], priority: ["low", "high"] }),
  );

  // The agreement table marks each reordered question and counts changed answers that kept their place.
  const check = tableWith(page, "same place in the list");
  await expect(check.locator("tbody th")).toHaveText([
    /^topic\s*options reordered$/,
    /^priority\s*options reordered$/,
    "urgent",
  ]);
  const cells = (qid) =>
    check
      .locator("tbody tr")
      .filter({ hasText: new RegExp(`^${qid}`) })
      .locator("td");
  await expect(cells("topic")).toHaveText(["3", /^2 · 66\.7%/, "1 of 2", "shown below"]);
  await expect(cells("priority")).toHaveText(["3", /^1 · 33\.3%/, "1 of 1", "Show rows"]);
  await expect(cells("urgent")).toHaveText(["3", /^0 · 0\.0%/, "—", ""]);
  await expect(
    page.getByText(
      "“topic”: 2 of 3 answers changed when only the order of its options changed, and 1 of those picked the option in the same place in both lists, as an answer that follows the position would.",
    ),
  ).toBeVisible();
  await expect(
    page.getByText(
      "“priority”: 1 of 3 answers changed when only the order of its options changed. With two options, a changed answer always picks the same place in the list, so the place cannot tell position from option.",
    ),
  ).toBeVisible();

  // Compare by slice groups the paired tuning answers by channel; the held-out email row stays out.
  await page.getByLabel("Compare slice field").selectOption("channel");
  const slices = tableWith(page, "Paired inputs");
  await expect(slices.locator("tbody td:nth-child(1)")).toHaveText(["email", "phone"]);
  await expect(slices.locator("tbody td:nth-child(2)")).toHaveText(["2", "1"]);
  await expect(slices.locator("tbody tr").first().locator("td:nth-child(3)")).toHaveText(/^2 of 2 · 100\.0%/);
  await expect(slices.locator("tbody tr").first().locator("td:nth-child(4)")).toHaveText(/^1 of 2 · 50\.0%/);

  // Only the parcel row disagrees on "topic" without a label. The handoff opens it at its original position, with
  // the run's inputs even after the rows box changed, and variant A's questions.
  await expect(page.locator("#compare-rows h2")).toHaveText("Rows where A and B answer “topic” differently · 2");
  await rowsBox(page).fill("an edited draft");
  await page.getByRole("button", { name: "Label missing disagreement inputs" }).click();
  const labeling = page.locator("#prelabel-panel");
  await expect(labeling.locator("#prelabel-queue > div > b")).toHaveText(["Row 3"]);
  expect(dialogs.at(-1)).toMatch(/^Open 1 disagreement inputs with blank human-label controls\?/);
  await expect(labeling.getByText("0 of 3 missing labels filled across 1 tuning rows · showing 1 rows")).toBeVisible();
  for (const qid of ["topic", "priority", "urgent"])
    await expect(labeling.getByRole("combobox", { name: `Label ${qid} for row 3` })).toHaveValue("");
  await expect(page.locator("#bulk-rows").getByRole("textbox")).toHaveValue(source);
  expect(stub.calls).toHaveLength(6);
  expect(errors).toEqual([]);
});

test("Average A's orders asks B in both orders, reports how often they disagree, and leaves out a failed pair", async ({
  page,
}) => {
  const { errors } = await openCompare(page);
  const questions = JSON.stringify({ topic: TOPIC }, null, 2);
  await editor(page, "A").fill(questions);
  await page.getByRole("button", { name: "Average A's orders" }).click();
  await expect(page.getByText("B asks A's questions in both option orders and averages the answers")).toBeVisible();
  await expect(editor(page, "B")).toHaveValue(questions);
  await expect(page.getByLabel("How variant B asks")).toHaveValue("both");

  // The double charge reads the row. The declined card picks billing as listed and shipping reversed, and the
  // averages favor shipping. The parcel row's reversed call fails.
  const isReversed = ({ lists }) => lists.topic[0] === "account";
  stub.choose = (call) => {
    if (call.state.text.includes("declined"))
      return isReversed(call)
        ? { account: 0.1, shipping: 0.5, billing: 0.4 }
        : { billing: 0.45, shipping: 0.4, account: 0.15 };
    return call.state.text.includes("parcel") ? "shipping" : "billing";
  };
  stub.fail = (call) => isReversed(call) && call.state.text.includes("parcel");
  await rowsBox(page).fill(
    JSON.stringify([
      { text: "I was charged twice for one order", _expect: { topic: "billing" } },
      { text: "My card was declined after the move", _expect: { topic: "billing" } },
      { text: "Where is my parcel?", _expect: { topic: "shipping" } },
    ]),
  );
  const request = page.waitForRequest(
    (r) => r.method() === "POST" && new URL(r.url()).pathname === "/api/workbench/compare",
  );
  await page.locator("#cmp-run").click();
  const { variants } = (await request).postDataJSON();
  expect(variants.map((v) => v.average_orders)).toEqual([false, true]);

  // How often B's two orders picked differently, over the rows both orders answered.
  const orders = tableWith(page, "orders picked differently");
  await expect(orders.locator("tbody td")).toHaveText(["topic", "2", /^1 \(50\.0%\)/]);
  // A once per row, B as listed and reversed: the server builds the reversed request.
  expect(stub.calls).toHaveLength(9);
  expect(stub.calls.filter(isReversed).map(({ lists }) => lists.topic)).toEqual(
    Array(3).fill(["account", "shipping", "billing"]),
  );
  // With only B averaging, the table stays an agreement table.
  await expect(
    page.getByRole("heading", { name: "Agreement: how often A and B answer each question differently" }),
  ).toBeVisible();
  await expect(summaryCells(page, "asked")).toHaveText(["once", "twice, options in both orders, averaged"]);
  await expect(summaryCells(page, "rows answered")).toHaveText(["3 of 3", "2 of 3 · 1 failed"]);

  // The parcel row has no answer for B and is left out: two rows are paired, and the declined card differs.
  const differing = page.locator("#compare-rows");
  await expect(differing.locator("h2")).toHaveText("Rows where A and B answer “topic” differently · 1");
  await expect(differing.getByText("1 of 2 rows agree")).toBeVisible();
  await expect(differing.locator("tbody tr")).toHaveCount(1);
  await expect(differing.locator("tbody tr")).toContainText("B in each order: billing as listed, shipping reversed");
  await page.getByText("Choose from 1 unanswered call", { exact: true }).click();
  await expect(page.locator("#compare-retry label")).toHaveText([
    /^Row 3 · Variant B · Choice options reversed · Failed/,
  ]);
  expect(errors).toEqual([]);
});

// Whether `after` is `before` as the rewrite `kind` sends it (jev/perturb.py).
function isRewrite(kind, before, after) {
  const keys = Object.keys(before);
  if (kind === "shuffle")
    return (
      Object.keys(after).length === keys.length &&
      Object.keys(after).join() !== keys.join() &&
      keys.every((key) => after[key] === before[key])
    );
  if (Object.keys(after).join() !== keys.join() || after.text === before.text) return false;
  const sorted = (word) => [...word].sort().join("");
  // A typo swaps two inner letters of a lowercase word of five or more letters; names and codes stay.
  const swapped = (b, a) => sorted(b) === sorted(a) && b[0] === a[0] && b.at(-1) === a.at(-1);
  const typo = (b, a) => {
    const [bw, aw] = [b.split(" "), a.split(" ")];
    return bw.length === aw.length && bw.every((w, i) => (/^[a-z]{5,}$/.test(w) ? swapped(w, aw[i]) : w === aw[i]));
  };
  return keys.every((key) => {
    const [b, a] = [before[key], after[key]];
    if (kind === "lowercase") return a === b.toLowerCase();
    if (kind === "typos") return typo(b, a);
    return a === b || (key === "text" && DISTRACTORS.some((sentence) => a === `${b} ${sentence}`));
  });
}

test("the Rows menu rewrites only B's rows, and after Copy A the agreement table becomes an input check", async ({
  page,
}) => {
  const { errors } = await openCompare(page);
  const questions = JSON.stringify({ urgent: URGENT }, null, 2);
  await editor(page, "A").fill(questions);
  await page.getByRole("button", { name: "Copy A" }).click();
  await expect(editor(page, "B")).toHaveValue(questions);
  const rows = [
    "Harbor order A-2210 never arrived yesterday",
    { text: "Please update the delivery address", channel: "email" },
    { text: "Refund the duplicate payment today", channel: "phone" },
  ];
  const source = JSON.stringify(rows);
  await rowsBox(page).fill(source);
  const states = rows.map((row) => (typeof row === "string" ? { text: row } : row));
  const written = new Set(states.map((state) => JSON.stringify(state)));
  // Only the refund row's answer moves when its row is rewritten.
  stub.noul = ({ state }) => (/refund/i.test(state.text) && !written.has(JSON.stringify(state)) ? 0.2 : 0.8);

  const rewrites = {
    typos: "with typos",
    lowercase: "in lowercase",
    distractor: "with an unrelated sentence added",
    shuffle: "with JSON fields shuffled",
  };
  for (const [kind, how] of Object.entries(rewrites)) {
    stub.calls = [];
    await page.getByLabel("Rows variant B is sent").selectOption({ label: `The rows, ${how}` });
    await page.locator("#cmp-run").click();
    const heading = `Input check: how often an answer changes when only the rows are rewritten ${how}`;
    await expect(page.getByRole("heading", { name: heading })).toBeVisible();

    // A sends every row as written. B sends each row the rewrite changes, rewritten; a text row has one field, so
    // shuffling leaves it as written.
    const changes = (state) => kind !== "shuffle" || Object.keys(state).length > 1;
    const sent = stub.calls.map(({ state }) => state);
    expect(sent).toHaveLength(6);
    for (const state of states) {
      expect(sent.filter((s) => JSON.stringify(s) === JSON.stringify(state))).toHaveLength(changes(state) ? 1 : 2);
      expect(sent.filter((s) => isRewrite(kind, state, s))).toHaveLength(changes(state) ? 1 : 0);
    }
    const rewritten = states.filter(changes).length;
    await expect(summaryCells(page, "rows sent")).toHaveText(["as written", `${how} · ${rewritten} of 3 rewritten`]);

    // The input check counts only rewritten rows, and the differing row shows what B was sent.
    await expect(tableWith(page, "rows both answered").locator("tbody td")).toHaveText([
      String(rewritten),
      new RegExp(`^1 · ${rewritten === 3 ? "33\\.3" : "50\\.0"}%`),
      "shown below",
    ]);
    if (kind === "shuffle") {
      await expect(page.getByText(/^1 of 3 rows came out of the rewrite unchanged/)).toBeVisible();
    }
    await expect(page.locator("#compare-rows tbody tr")).toHaveCount(1);
    await expect(page.locator("#compare-rows tbody tr")).toContainText("B saw:");
    await expect(page.locator("#compare-rows tbody tr")).not.toContainText("A saw:");
  }
  // The rows box and A stay as written.
  await expect(rowsBox(page)).toHaveValue(source);
  await expect(editor(page, "A")).toHaveValue(questions);
  expect(errors).toEqual([]);
});
