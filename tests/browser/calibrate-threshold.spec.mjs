import { expect, test } from "@playwright/test";
import { startBrowserApp } from "./app.mjs";

// docs/workbench.md, "Measure accuracy and choose a threshold", "Recalibrate probabilities", "Targets at 95% confidence"
// and "Choose a threshold by cost". Forty synthetic Harbor Coffee Co. messages with labels; the stub states each row's
// answer and confidence. Every expected number is computed here from the guide's formulas, independently of
// jev/calibrate.py, jev/recalibrate.py and jev/cost.py.
const OPTIONS = ["billing", "shipping", "returns"];
const QUESTIONS = {
  department: {
    type: "choice",
    instructions: "Which Harbor Coffee Co. team should answer `text`?",
    criteria: {
      billing: "Charges, refunds, invoices and gift cards",
      shipping: "Delivery, tracking and addresses",
      returns: "Damaged, faulty or unwanted items",
    },
  },
};
// [text, label, Jev's answer, confidence]. Twenty rows at 0.90 or above are all right; six lower rows are wrong.
const ROWS = [
  ["Refund the duplicate charge on order 2001", "billing", "billing", 0.99],
  ["Where is my parcel? Tracking stopped on Monday", "shipping", "shipping", 0.98],
  ["I want to return an unopened bag of beans", "returns", "returns", 0.98],
  ["Please send a copy of my March invoice", "billing", "billing", 0.97],
  ["Can you ship my order to my office instead?", "shipping", "shipping", 0.97],
  ["The grinder I received does not turn on", "returns", "returns", 0.96],
  ["My gift card balance looks wrong", "billing", "billing", 0.96],
  ["The courier left my box at the wrong door", "shipping", "shipping", 0.95],
  ["How do I send back the wrong mug size?", "returns", "returns", 0.95],
  ["Why was I billed twice for my bean subscription?", "billing", "billing", 0.94],
  ["Please hold my delivery while I am away", "shipping", "shipping", 0.94],
  ["My kettle arrived with a cracked lid", "returns", "returns", 0.93],
  ["Update the card on my Harbor subscription", "billing", "billing", 0.93],
  ["Change the delivery address to 12 Dock Lane", "shipping", "shipping", 0.92],
  ["The espresso cups came chipped", "returns", "returns", 0.92],
  ["My receipt shows the wrong tax amount", "billing", "billing", 0.91],
  ["When will my backordered filters ship?", "shipping", "shipping", 0.91],
  ["Return the decaf I ordered by mistake", "returns", "returns", 0.9],
  ["Cancel next month's subscription charge", "billing", "billing", 0.9],
  ["Track the second box of my split order", "shipping", "shipping", 0.9],
  ["The French press lid does not fit", "returns", "returns", 0.89],
  ["Apply my loyalty discount to the last order", "billing", "billing", 0.88],
  ["I was charged express shipping but it came late", "billing", "shipping", 0.87],
  ["Send the order to my neighbour's house", "shipping", "shipping", 0.86],
  ["My bag of beans was half empty", "returns", "returns", 0.85],
  ["Remove the old card from my account", "billing", "billing", 0.84],
  ["Can the courier deliver after six?", "shipping", "shipping", 0.82],
  ["The milk frother leaks", "returns", "returns", 0.81],
  ["Split the payment across two cards", "billing", "billing", 0.78],
  ["The tracking link says delivered but nothing came", "shipping", "returns", 0.77],
  ["The scale shows the wrong weight", "returns", "returns", 0.75],
  ["Do you ship to the islands?", "shipping", "shipping", 0.74],
  ["The grinder burrs wore out in a week", "returns", "billing", 0.72],
  ["Refund the gift wrap I did not ask for", "billing", "billing", 0.71],
  ["The tea sampler arrived crushed", "returns", "returns", 0.66],
  ["My parcel went to my old address and I paid again", "shipping", "billing", 0.62],
  ["Exchange the medium roast for a dark one", "returns", "returns", 0.58],
  ["The box was damaged and the courier will not pick it up", "returns", "shipping", 0.55],
  ["I returned the scale but have no refund yet", "billing", "returns", 0.48],
  ["The order was late; can I get the fee back?", "shipping", "shipping", 0.42],
];
const N = ROWS.length;
const byText = new Map(ROWS.map(([text, , answer, confidence]) => [text, { answer, confidence }]));
// The answer's probability is its confidence, so the reliability table and the gate read the same number.
function probabilities(answer, p) {
  const [first, second] = OPTIONS.filter((option) => option !== answer);
  return {
    ...Object.fromEntries(OPTIONS.map((o) => [o, 0])),
    [answer]: p,
    [first]: (1 - p) * 0.6,
    [second]: (1 - p) * 0.4,
  };
}

// Formatting as the panels show it.
const pct = (p, digits = 0) => `${(p * 100).toFixed(digits)}%`;
const money = (v) => `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// The 95% Wilson score interval, and the panel's "85% 74%–93%".
const Z = 1.959964;
function wilson(correct, n) {
  const p = correct / n;
  const centre = p + (Z * Z) / (2 * n);
  const spread = Z * Math.sqrt((p * (1 - p)) / n + (Z * Z) / (4 * n * n));
  const denom = 1 + (Z * Z) / n;
  return [correct === 0 ? 0 : Math.max(0, (centre - spread) / denom), correct === n ? 1 : (centre + spread) / denom];
}
const withCI = (value, correct, n) =>
  `${value} ${wilson(correct, n)
    .map((v) => pct(v))
    .join("–")}`;

// Rows at or above a threshold are automated. A row is right when the selected option equals its label.
const scored = ROWS.map(([, label, answer, signal]) => ({ label, answer, signal, right: label === answer }));
const at = (t) => scored.filter((r) => r.signal + 1e-9 >= t);
const steps = Array.from({ length: 101 }, (_, i) => i / 100);
const sweep = steps.map((t) => ({ t, rows: at(t), right: at(t).filter((r) => r.right).length }));
const rightAll = scored.filter((r) => r.right).length;

// Targets: the lowest threshold whose automated rows reach the target, by measured accuracy or its lower bound.
const reached = (target, lower) =>
  sweep.find(
    ({ rows, right }) => rows.length && (lower ? wilson(right, rows.length)[0] : right / rows.length) + 1e-9 >= target,
  );
// With every automated row right, the lower bound is n / (n + z²): the fewest such rows that show the target.
const rowsNeeded = (target) => {
  let n = 1;
  while (n / (n + Z * Z) + 1e-9 < target) n++;
  return n;
};
// The guide's plan: take accuracy as (right + 1) / (automated + 2), find the automated rows whose lower bound would
// reach the target at that accuracy, and the threshold that needs the fewest more labeled rows to get them.
function plan(target) {
  let best = null;
  for (const { t, rows, right } of sweep) {
    if (!rows.length) continue;
    const accuracy = (right + 1) / (rows.length + 2);
    if (accuracy <= target + 1e-9) continue;
    let need = 1;
    while (wilson(accuracy * need, need)[0] + 1e-9 < target) need++;
    const coverage = rows.length / N;
    const more = Math.max(1, Math.ceil(need / coverage - 1e-9) - N);
    if (!best || more < best.more || (more === best.more && coverage > best.coverage))
      best = { t, more, accuracy, coverage };
  }
  return best;
}

// Costs: a review costs `review`; an automated row costs nothing when right, else its mistake's price. The cheapest
// threshold maximizes reviews saved minus mistakes made; ties go to automating more rows, then the lower threshold.
function costs(review, error, priced = {}) {
  const price = (r) => (r.right ? 0 : (priced[`${r.label}>${r.answer}`] ?? error));
  const perK = (rows) => ((review * (N - rows.length) + rows.reduce((sum, r) => sum + price(r), 0)) / N) * 1000;
  let best = null;
  for (const { t, rows } of sweep) {
    const saved = rows.reduce((sum, r) => sum + review - price(r), 0);
    if (!best || saved > best.saved + 1e-9 || (Math.abs(saved - best.saved) < 1e-9 && rows.length > best.rows.length))
      best = { t, rows, saved };
  }
  const chip = `Lowest cost → ≥ ${best.t.toFixed(2)}, ${money(perK(best.rows))} per 1,000 rows, automates ${pct(best.rows.length / N)}`;
  return { perK, best, chip };
}
const versus = (cost, review) =>
  cost <= review * 1000
    ? `${money(cost)} saves ${money(review * 1000 - cost)} vs reviewing all`
    : `${money(cost)} ${money(cost - review * 1000)} more than reviewing all`;

// Reliability: ten bins of stated probability, the share right in each, and the expected calibration error.
function reliability(pairs) {
  const bins = Array.from({ length: 10 }, () => []);
  for (const [p, y] of pairs) bins[Math.min(Math.floor(p * 10), 9)].push([p, y]);
  let ece = 0;
  const rows = [];
  bins.forEach((members, i) => {
    if (!members.length) return;
    const stated = members.reduce((s, [p]) => s + p, 0) / members.length;
    const hits = members.filter(([, y]) => y).length;
    ece += (members.length / pairs.length) * Math.abs(stated - hits / members.length);
    rows.push([
      `${pct(i / 10)}–${pct((i + 1) / 10)}`,
      String(members.length),
      pct(stated),
      `${pct(hits / members.length)} (${hits}/${members.length})`,
    ]);
  });
  return { rows, ece };
}
const clip = (p) => Math.min(1 - 1e-6, Math.max(1e-6, p));
// ECE, Brier score and log loss, as the probability maps table shows them.
const metrics = (pairs) => [
  reliability(pairs).ece,
  pairs.reduce((s, [p, y]) => s + (p - y) ** 2, 0) / pairs.length,
  -pairs.reduce((s, [p, y]) => s + Math.log(y ? clip(p) : 1 - clip(p)), 0) / pairs.length,
];
// Isotonic regression by pooling adjacent violators over the distinct signals, as fitted on every row.
function isotonic(pairs) {
  const xs = [...new Set(pairs.map(([p]) => p))].sort((a, c) => a - c);
  const blocks = [];
  for (const x of xs) {
    const members = pairs.filter(([p]) => p === x);
    blocks.push({ xs: [x], hits: members.filter(([, y]) => y).length, n: members.length });
    while (blocks.length > 1 && blocks.at(-2).hits / blocks.at(-2).n > blocks.at(-1).hits / blocks.at(-1).n) {
      const last = blocks.pop();
      const prev = blocks.pop();
      blocks.push({ xs: [...prev.xs, ...last.xs], hits: prev.hits + last.hits, n: prev.n + last.n });
    }
  }
  const map = new Map(blocks.flatMap((b) => b.xs.map((x) => [x, clip(b.hits / b.n)])));
  return pairs.map(([p, y]) => [map.get(p), y]);
}

const calls = [];
let app;

test.beforeAll(async () => {
  app = await startBrowserApp((request) => {
    calls.push(request);
    const { answer, confidence } = byText.get(request.state.text);
    return [
      200,
      {
        model: "jev-1.14.0",
        answers: {
          department: { type: "choice", choice: answer, probabilities: probabilities(answer, confidence), confidence },
        },
        usage: { input_tokens: 100, output_tokens: 1 },
      },
    ];
  });
});

test.afterAll(async () => {
  await app?.close();
});

test("Calibrate measures accuracy, recalibrates, demands 95% confidence and prices thresholds as the guide says", async ({
  page,
}) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  const dialogs = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    return dialog.accept();
  });
  const stat = (scope, key) =>
    scope
      .locator(".stat")
      .filter({ hasText: new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) })
      .locator("b");

  await page.goto(`${app.base}/workbench#build`);
  await page.getByRole("button", { name: "Raw JSON", exact: true }).click();
  await page.getByRole("textbox", { name: "Questions as JSON" }).fill(JSON.stringify(QUESTIONS));
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await page.getByRole("tab", { name: "Bulk", exact: true }).click();
  const rowsBox = page.locator("#bulk-rows").getByRole("textbox");

  await test.step("Measure accuracy and choose a threshold", async () => {
    // Load sample rows: 40 support tickets labeled for the sample questions.
    await page.locator("#bulk-rows").getByRole("button", { name: "Load sample rows", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Rows · 40", exact: true })).toBeVisible();
    const sample = (await rowsBox.inputValue()).split("\n").filter(Boolean);
    expect(sample).toHaveLength(40);
    expect(sample.every((line) => "department" in JSON.parse(line)._expect)).toBe(true);

    // This spec's own rows, labeled under _expect; the labels never reach the model.
    await rowsBox.fill(
      ROWS.map(([text, label]) => JSON.stringify({ text, _expect: { department: label } })).join("\n"),
    );
    await page.locator("#bulk-run").click();
    await expect.poll(() => calls.length).toBe(N);
    const sorted = (states) => states.map((s) => JSON.stringify(s)).sort();
    expect(sorted(calls.map(({ state }) => state))).toEqual(sorted(ROWS.map(([text]) => ({ text }))));

    await page.getByRole("button", { name: "Advanced", exact: true }).click();
    const cal = page.locator("#calibrate");
    await expect(cal.getByRole("heading", { name: "Calibrate", exact: true })).toBeVisible();
    await expect(stat(cal, "labeled")).toHaveText(`${N} rows`);
    await expect(stat(cal, "accuracy, every row")).toHaveText(withCI(pct(rightAll / N), rightAll, N));
    const rel = reliability(scored.map((r) => [r.signal, r.right]));
    await expect(stat(cal, "calibration gap (ECE)")).toHaveText(`${(rel.ece * 100).toFixed(1)} pts`);

    // The confusion matrix, label down and answer across, and the reliability table.
    const confusion = cal.locator("table.confusion");
    for (const [i, label] of OPTIONS.entries()) {
      const counts = OPTIONS.map((answer) => scored.filter((r) => r.label === label && r.answer === answer).length);
      const row = confusion.locator("tbody tr").nth(i);
      await expect(row.locator("th")).toHaveText(label);
      await expect(row.locator("td")).toHaveText(counts.map((c) => (c ? String(c) : "·")));
    }
    const reliabilityTable = cal
      .getByRole("table")
      .filter({ has: page.getByRole("columnheader", { name: "average stated", exact: true }) })
      .first();
    const bins = reliabilityTable.locator("tbody tr");
    await expect(bins).toHaveCount(rel.rows.length);
    for (const [i, cells] of rel.rows.entries()) await expect(bins.nth(i).getByRole("cell")).toHaveText(cells);

    // The slider: rows at or above the threshold are automated.
    const slider = cal.getByRole("slider", { name: "Minimum confidence to act automatically" });
    const showsThreshold = async (t) => {
      const { rows, right } = sweep[Math.round(t * 100)];
      await expect(slider).toHaveValue(String(t));
      await expect(stat(cal.locator("#cal-stats"), "automated")).toHaveText(
        `${rows.length} of ${N} · ${pct(rows.length / N)}`,
      );
      await expect(stat(cal, "accuracy when automated")).toHaveText(
        withCI(pct(right / rows.length, 1), right, rows.length),
      );
      await expect(stat(cal, "wrong but automated")).toHaveText(String(rows.length - right));
      await expect(stat(cal, "sent to review")).toHaveText(String(N - rows.length));
      await expect(cal.locator("#cal-code")).toContainText(`if gate >= ${t.toFixed(2)}:`);
    };
    await slider.fill("0.75");
    await showsThreshold(0.75);

    // Shortcuts to the lowest threshold that reaches 90%, 95% and 99%.
    const chips = [];
    for (const target of [0.9, 0.95, 0.99]) {
      const hit = reached(target, false);
      chips.push(`${pct(target)} accurate → ≥ ${hit.t.toFixed(2)}, automates ${pct(hit.rows.length / N)}`);
    }
    await expect(cal.locator(".chips").first().getByRole("button")).toHaveText(chips);
    expect(reached(0.9, false).t).toBe(0.63); // the 0.62 row is wrong, so 0.63 is the lowest
    await cal.getByRole("button", { name: chips[0], exact: true }).click();
    await showsThreshold(0.63);
    await cal.getByRole("button", { name: chips[1], exact: true }).click();
    await showsThreshold(reached(0.95, false).t);
  });

  await test.step("Recalibrate probabilities", async () => {
    const maps = page.locator("#recalibrate");
    await expect(maps.getByRole("heading", { name: "Recalibrate probabilities", exact: true })).toBeVisible();
    await maps.getByRole("button", { name: "Fit and check probability maps", exact: true }).click();
    const pairs = scored.map((r) => [r.signal, r.right ? 1 : 0]);
    const raw = metrics(pairs).map((v) => v.toFixed(4));
    // Raw fits nothing, so its cross-validated numbers equal its fitting ones.
    await expect(maps.getByRole("row", { name: /^Raw / }).getByRole("cell")).toHaveText(["Raw", ...raw, ...raw]);
    const iso = metrics(isotonic(pairs)).map((v) => v.toFixed(4));
    await expect(maps.getByRole("row", { name: /^Isotonic / }).getByRole("cell")).toHaveText([
      "Isotonic",
      ...iso,
      /^\d\.\d{4}$/,
      /^\d\.\d{4}$/,
      /^\d\.\d{4}$/,
    ]);
    await expect(maps.getByRole("row", { name: /^Platt / })).toBeVisible();
    // A map must beat raw's cross-validated log loss by at least 0.01 and 1% of it.
    const margin = Math.max(0.01, metrics(pairs)[2] * 0.01).toFixed(3);
    await expect(
      maps.getByText(
        new RegExp(
          `^(Keep raw|Recommend (Platt|Isotonic)): lowest five-fold cross-validated log loss, requiring an improvement of at least ${margin.replace(".", "\\.")} over raw\\. ${N} labeled rows\\.`,
        ),
      ),
    ).toBeVisible();
    await expect(maps.getByRole("button", { name: "Copy Python", exact: true })).toBeVisible();
    await expect(maps.getByRole("button", { name: "Copy JavaScript", exact: true })).toBeVisible();
    await expect(maps.locator("pre").first()).toContainText("def calibrated(p):");
    await expect(maps.locator("pre").nth(1)).toContainText("function calibrated(p) {");
  });

  await test.step("Targets at 95% confidence", async () => {
    const cal = page.locator("#calibrate");
    // The guide's numbers: 35, 73 and 381 rows, all right, show 90%, 95% and 99%; twenty such rows give 84%–100%.
    expect([0.9, 0.95, 0.99].map(rowsNeeded)).toEqual([35, 73, 381]);
    expect(wilson(20, 20).map((v) => pct(v))).toEqual(["84%", "100%"]);

    await cal.getByRole("combobox", { name: "What must reach a target accuracy" }).selectOption({
      label: "targets at 95% confidence",
    });
    await expect(
      cal.getByText("Showing 90%, 95%, or 99% this way takes at least 35, 73, or 381 automated rows."),
    ).toBeVisible();
    // No threshold on 40 rows shows a target; each shortcut plans the labeling instead.
    const expected = [0.9, 0.95, 0.99].map((target) => {
      expect(reached(target, true)).toBeUndefined();
      const p = plan(target);
      return p
        ? `${pct(target)} at 95% confidence: label about ${p.more.toLocaleString("en-US")} more rows like these (if ≥ ${p.t.toFixed(2)} stays near ${pct(p.accuracy)} accurate, automating ${pct(p.coverage)})`
        : `${pct(target)} at 95% confidence: needs ${rowsNeeded(target)}+ automated rows, all right (${N} labeled)`;
    });
    expect(plan(0.99)).toBeNull(); // 21 of 22 smoothed is below 99%, so more rows like these never show it
    const chips = cal.locator(".chips").first().getByRole("button");
    await expect(chips).toHaveText(expected);
    for (const chip of await chips.all()) await expect(chip).toBeDisabled();

    // The twenty rows at 0.90 or above are all right, and still cannot show 95%.
    const slider = cal.getByRole("slider", { name: "Minimum confidence to act automatically" });
    await slider.fill("0.9");
    await expect(stat(cal, "accuracy when automated")).toHaveText("100.0% 84%–100%");
    await cal.getByRole("combobox", { name: "What must reach a target accuracy" }).selectOption({
      label: "targets on these rows",
    });
  });

  await test.step("Choose a threshold by cost", async () => {
    const panel = page.locator("#costs");
    const cal = page.locator("#calibrate");
    const cost = page.locator("#cal-cost");
    const policy = page.locator("#policy");
    // Costs, above Calibrate.
    expect(
      await page.evaluate(
        () =>
          document.querySelector("#costs").compareDocumentPosition(document.querySelector("#calibrate")) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBeTruthy();
    await expect(panel.getByRole("spinbutton", { name: "Cost of one review", exact: true })).toHaveValue("2");
    await expect(panel.getByRole("spinbutton", { name: "Cost of one wrong automated answer" })).toHaveValue("20");
    await expect(panel.locator("#costs-note")).toContainText(
      `Automating a row pays when it is right more than ${pct(1 - 2 / 20, 1)} of the time: 1 − $2.00 ÷ $20.00.`,
    );

    await cal.getByRole("slider", { name: "Minimum confidence to act automatically" }).fill("0.5");
    const at20 = costs(2, 20);
    await expect(
      cost.getByRole("heading", { name: "Cost at $2.00 a review and $20.00 a mistake", exact: true }),
    ).toBeVisible();
    await expect(stat(cost, "cost per 1,000 rows at ≥ 0.50")).toHaveText(versus(at20.perK(at(0.5)), 2));
    await expect(stat(cost, "review every row")).toHaveText(money(2000));
    await expect(stat(cost, "automate every row")).toHaveText(money(at20.perK(at(0))));
    await cost.getByRole("button", { name: at20.chip, exact: true }).click();
    await expect(cal.getByRole("slider", { name: "Minimum confidence to act automatically" })).toHaveValue(
      String(at20.best.t),
    );
    await expect(stat(cost, `cost per 1,000 rows at ≥ ${at20.best.t.toFixed(2)}`)).toHaveText(
      versus(at20.perK(at20.best.rows), 2),
    );

    // Cheaper mistakes move the lowest cost down to more automation.
    await panel.getByRole("spinbutton", { name: "Cost of one wrong automated answer" }).fill("5");
    await expect(panel.locator("#costs-note")).toContainText(`more than ${pct(1 - 2 / 5, 1)} of the time`);
    const at5 = costs(2, 5);
    expect(at5.best.t).toBe(0.63); // ties go to the lower threshold
    await expect(cost.getByRole("button", { name: at5.chip, exact: true })).toBeVisible();

    // Price specific mistakes: a billing message answered shipping costs $40, which brings the cut back up.
    await panel.getByText("Price specific mistakes", { exact: false }).click();
    await panel.getByRole("button", { name: "Add a priced mistake", exact: true }).click();
    await expect(panel.getByRole("combobox", { name: "Question for priced mistake 1" })).toHaveValue("department");
    await panel.getByRole("combobox", { name: "Label for priced mistake 1" }).selectOption("billing");
    await panel.getByRole("combobox", { name: "Answer for priced mistake 1" }).selectOption("shipping");
    await panel.getByRole("spinbutton", { name: "Price of mistake 1" }).fill("40");
    const priced = costs(2, 5, { "billing>shipping": 40 });
    expect(priced.best.t).not.toBe(at5.best.t);
    await expect(
      cost.getByRole("heading", {
        name: "Cost at $2.00 a review and $5.00 a mistake, 1 priced separately",
        exact: true,
      }),
    ).toBeVisible();
    await expect(cost.getByRole("button", { name: priced.chip, exact: true })).toBeVisible();

    // Policy's Lowest cost sets its gate to the same threshold.
    await policy.locator("#pol-tunes").getByRole("button", { name: priced.chip, exact: true }).click();
    await expect(policy.getByRole("slider", { name: "Minimum confidence for department" })).toHaveValue(
      String(priced.best.t),
    );
    await expect(stat(policy, "cost per 1,000 rows")).toHaveText(versus(priced.perK(priced.best.rows), 2));
  });

  await test.step("Label a row in the table and keep the labels in the rows", async () => {
    // The last row is right as labeled; relabel it as returns, which makes it wrong.
    await page
      .locator("#bulk-table")
      .getByRole("combobox", { name: `Label for row ${N}`, exact: true })
      .selectOption("returns");
    await expect(stat(page.locator("#calibrate"), "accuracy, every row")).toHaveText(
      withCI(pct((rightAll - 1) / N), rightAll - 1, N),
    );
    await page.getByRole("button", { name: "Keep labels in rows", exact: true }).click();
    const kept = (await rowsBox.inputValue()).split("\n").map((line) => JSON.parse(line));
    expect(kept.at(-1)).toEqual({ text: ROWS.at(-1)[0], _expect: { department: "returns" } });
  });

  // Every panel reuses the Bulk answers: no call beyond the run.
  expect(calls).toHaveLength(N);
  expect(dialogs).toEqual([]);
  expect(errors).toEqual([]);
});
