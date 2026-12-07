import { expect, test } from "@playwright/test";
import { startBrowserApp } from "./app.mjs";

// docs/workbench.md, "Gate several questions at once", "Do the gates earn their place?" and "Accuracy by slice".
// Twenty-four synthetic Harbor Coffee Co. messages; the stub states each answer's confidence. Every expected number is
// computed here from the guide's definitions, independently of jev/policy.py, jev/prune.py and jev/slices.py.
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
  refund: { type: "noul", instructions: "Does the customer in `text` ask for money back?" },
  tone: { type: "noul", instructions: "Does `text` sound upset?" },
};
// [text, channel, department answered, its confidence, department label (null: unlabeled), P(refund)]. The refund
// answer always matches its label; only its confidence, |2p - 1|, varies. Tone is answered but never labeled.
const RAW = [
  ["Refund the duplicate charge on order 2101", "email", "billing", 0.9, "billing", 0.95],
  ["Where is my parcel? Tracking stopped on Monday", "email", "shipping", 0.9, "shipping", 0.05],
  ["I want my money back for the cracked mug", "email", "returns", 0.9, "returns", 0.95],
  ["Please send a copy of my March invoice", "email", "billing", 0.9, "billing", 0.05],
  ["Can you ship my order to my office instead?", "email", "shipping", 0.9, "shipping", 0.05],
  ["Refund the grinder that arrived broken", "email", "returns", 0.9, "returns", 0.95],
  ["Why was I billed twice for my beans?", "chat", "billing", 0.9, "billing", 0.95],
  ["The courier left my box at the wrong door", "chat", "shipping", 0.9, "shipping", 0.05],
  ["The kettle lid is cracked, I want a refund", "chat", "returns", 0.9, "returns", 0.95],
  ["My gift card balance looks wrong", "chat", "billing", 0.9, "billing", 0.05],
  // Unsure whether the customer wants money back, but right.
  ["Can the late delivery fee come back to my card?", "email", "billing", 0.9, "billing", 0.7],
  ["Please hold my delivery while I am away", "email", "shipping", 0.9, "shipping", 0.3],
  ["The beans were stale; can I swap them or get money back?", "chat", "returns", 0.9, "returns", 0.7],
  ["How do I send back the wrong filter size?", "chat", "returns", 0.9, "returns", 0.3],
  // Less sure of the department: three right, one wrong.
  ["I was charged for express but it came late", "email", "billing", 0.6, "billing", 0.95],
  ["My package came back to you, please resend it", "email", "shipping", 0.6, "shipping", 0.05],
  ["The scale I returned has not been credited", "email", "returns", 0.6, "returns", 0.95],
  ["Cancel the second machine I ordered by mistake", "chat", "shipping", 0.6, "billing", 0.95],
  // Unsure of the department and wrong, all on chat.
  ["Send a replacement filter; mine never arrived", "chat", "returns", 0.4, "shipping", 0.05],
  ["I paid for beans I never received", "chat", "shipping", 0.4, "billing", 0.95],
  ["The tamper in my bundle is missing", "chat", "billing", 0.4, "shipping", 0.05],
  ["My order shows delivered but the box was empty", "chat", "billing", 0.4, "returns", 0.95],
  // Labeled for refund only, so Policy routes them but does not score them.
  ["Do you sell decaf in larger bags?", "email", "shipping", 0.9, null, 0.05],
  ["Is there a discount for office orders?", "chat", "billing", 0.9, null, 0.05],
];
const EPS = 1e-9; // the guide's tie rule: a signal equal to its threshold clears it
const ROWS = RAW.map(([text, channel, answered, top, label, refund], i) => {
  const rest = { 0.9: [0.05, 0.05], 0.6: [0.25, 0.15], 0.4: [0.35, 0.25] }[top];
  const others = OPTIONS.filter((o) => o !== answered);
  return {
    n: i + 1,
    input: { text, channel, plan: i % 2 ? "gear" : "beans" },
    expect: label === null ? { refund: refund >= 0.5 } : { department: label, refund: refund >= 0.5 },
    answers: {
      department: {
        type: "choice",
        choice: answered,
        probabilities: { [answered]: top, [others[0]]: rest[0], [others[1]]: rest[1] },
        confidence: top,
      },
      refund: { type: "noul", noul: refund },
      tone: { type: "noul", noul: 0.5 },
    },
    answered,
    label,
    signals: { department: top, refund: Math.abs(2 * refund - 1) },
    right: label === answered, // refund is always right, so this is "every gated answer right"
  };
});
const SCORED = ROWS.filter((r) => r.label !== null); // labeled for every gated question
const clears = (r, gates) => Object.entries(gates).every(([q, t]) => r.signals[q] + EPS >= t);

const pct = (p, digits = 0) => `${(p * 100).toFixed(digits)}%`;
// The 95% Wilson interval as the panel shows it, "78%–100%".
function wilson(correct, n) {
  const z = 1.959964;
  const p = correct / n;
  const centre = p + (z * z) / (2 * n);
  const spread = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  const denom = 1 + (z * z) / n;
  const low = correct === 0 ? 0 : (centre - spread) / denom;
  const high = correct === n ? 1 : (centre + spread) / denom;
  return `${pct(low)}–${pct(high)}`;
}
const withCI = (correct, n, digits = 1) => (n ? `${pct(correct / n, digits)} ${wilson(correct, n)}` : "—");

// The best thresholds on the 0.01 grid for one target: the most rows automated at that accuracy, each threshold
// lowered as far as the target allows. Exhaustive, since this gate has two questions.
function bestGates(target, rows = SCORED) {
  let best = null;
  for (let d = 0; d <= 100; d++) {
    for (let f = 0; f <= 100; f++) {
      const gates = { department: d / 100, refund: f / 100 };
      const auto = rows.filter((r) => clears(r, gates));
      const good = auto.filter((r) => r.right).length;
      if (!auto.length || good / auto.length < target) continue;
      if (!best || auto.length > best.auto || (auto.length === best.auto && d + f < best.sum))
        best = { gates, auto: auto.length, good, sum: d + f };
    }
  }
  return best;
}

// One-sided Fisher exact test: the chance that n rows drawn from every row have `right` or fewer right rows. Marked
// when p < 0.05; never when the slice or the rest is empty.
function worse(right, n, totalRight, total) {
  if (!n || n === total) return false;
  const comb = (a, b) => {
    let c = 1;
    for (let i = 1; i <= b; i++) c = (c * (a - b + i)) / i;
    return c;
  };
  let tail = 0;
  for (let x = Math.max(0, n - (total - totalRight)); x <= right; x++)
    tail += comb(totalRight, x) * comb(total - totalRight, n - x);
  return tail / comb(total, n) < 0.05;
}
// The cells of a By slice table, largest slice first, then "all".
function sliceCells(automated, field = "channel") {
  const stats = (group) => {
    const auto = group.filter(automated);
    return {
      n: group.length,
      good: group.filter((r) => r.right).length,
      auto: auto.length,
      autoGood: auto.filter((r) => r.right).length,
    };
  };
  const all = stats(SCORED);
  const values = [...new Set(SCORED.map((r) => r.input[field]))].sort();
  const cells = (name, s, mark) => [
    name,
    String(s.n),
    withCI(s.good, s.n),
    `${s.auto} · ${pct(s.auto / s.n)}`,
    withCI(s.autoGood, s.auto),
    String(s.auto - s.autoGood),
    mark,
  ];
  const slices = values.map((value) => {
    const s = stats(SCORED.filter((r) => r.input[field] === value));
    const below = worse(s.autoGood, s.auto, all.autoGood, all.auto);
    const belowAll = worse(s.good, s.n, all.good, all.n);
    const mark =
      below && belowAll
        ? "Worse than the rest"
        : below
          ? "Worse when automated"
          : belowAll
            ? "Worse over every row"
            : "";
    return { value, s, cells: cells(value, s, mark) };
  });
  slices.sort((a, c) => c.s.n - a.s.n || a.value.localeCompare(c.value));
  return [...slices.map((x) => x.cells), cells("all", all, "")];
}

// Each question's share of the request's question text, in characters of JSON as Python writes it.
const pyJson = (v) =>
  v && typeof v === "object"
    ? `{${Object.entries(v)
        .map(([k, x]) => `${JSON.stringify(k)}: ${pyJson(x)}`)
        .join(", ")}}`
    : JSON.stringify(v);
const chars = Object.fromEntries(Object.keys(QUESTIONS).map((q) => [q, pyJson({ [q]: QUESTIONS[q] }).length]));
const share = (q) => pct(chars[q] / Object.values(chars).reduce((a, c) => a + c, 0));

const calls = [];
let app;

test.beforeAll(async () => {
  const byText = new Map(ROWS.map((r) => [r.input.text, r.answers]));
  app = await startBrowserApp((request) => {
    calls.push(request);
    return [
      200,
      {
        model: "jev-1.14.0",
        answers: byText.get(request.state.text),
        usage: { input_tokens: 100, output_tokens: 3 },
      },
    ];
  });
});

test.afterAll(async () => {
  await app?.close();
});

test("Policy gates two questions, tunes them, checks each gate, and slices accuracy by channel", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });

  await page.goto(`${app.base}/workbench#build`);
  await page.getByRole("button", { name: "Raw JSON", exact: true }).click();
  await page.getByRole("textbox", { name: "Questions as JSON" }).fill(JSON.stringify(QUESTIONS));
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await page.getByRole("tab", { name: "Bulk", exact: true }).click();
  const input = ROWS.map((r) => JSON.stringify({ ...r.input, _expect: r.expect }));
  await page.locator("#bulk-rows").getByRole("textbox").fill(input.join("\n"));
  await page.locator("#bulk-run").click();
  await expect.poll(() => calls.length).toBe(ROWS.length);

  // Gate several questions at once: the labeled questions start checked, each at 0.50 confidence.
  const policy = page.locator("#policy");
  await expect(policy.getByRole("heading", { name: "Policy", exact: true })).toBeVisible();
  await expect(policy.getByRole("checkbox", { name: "department choice", exact: true })).toBeChecked();
  await expect(policy.getByRole("checkbox", { name: "refund noul", exact: true })).toBeChecked();
  await expect(policy.getByRole("checkbox", { name: "tone noul, no labels", exact: true })).not.toBeChecked();
  await expect(policy.getByRole("combobox", { name: "Signal every gate reads" })).toHaveValue("confidence");

  const out = policy.locator("#pol-out");
  const stat = (label) =>
    out
      .locator(".stat")
      .filter({ hasText: new RegExp(`^${label}`) })
      .locator("b");
  const gateTable = out
    .getByRole("table")
    .filter({ has: page.getByRole("columnheader", { name: "holds alone", exact: true }) });
  async function expectPolicy(gates) {
    const auto = SCORED.filter((r) => clears(r, gates));
    const good = auto.filter((r) => r.right).length;
    const n = SCORED.length;
    await expect(stat("automated")).toHaveText(`${auto.length} of ${n} · ${pct(auto.length / n)}`);
    await expect(stat("accuracy when automated")).toHaveText(withCI(good, auto.length));
    // The accuracy with no gate.
    const allRight = SCORED.filter((r) => r.right).length;
    await expect(stat("all gated answers right, every row")).toHaveText(withCI(allRight, n, 0));
    await expect(stat("wrong but automated")).toHaveText(String(auto.length - good));
    // Unscored rows are still routed.
    const routed = ROWS.filter((r) => clears(r, gates)).length;
    await expect(stat("this run, all rows")).toHaveText(`${routed} of ${ROWS.length} automated`);
    for (const q of Object.keys(gates)) {
      const right = SCORED.filter((r) => (q === "department" ? r.right : true)).length;
      const holds = SCORED.filter((r) => r.signals[q] + EPS < gates[q]);
      const alone = holds.filter((r) => clears(r, { ...gates, [q]: 0 }));
      const wrong = auto.filter((r) => q === "department" && !r.right);
      await expect(gateTable.getByRole("row", { name: new RegExp(`^${q} `) }).getByRole("cell")).toHaveText([
        q,
        gates[q].toFixed(2),
        withCI(right, n, 0),
        String(holds.length),
        String(alone.length),
        String(wrong.length),
      ]);
    }
    return auto.filter((r) => !r.right);
  }

  const wrong = await expectPolicy({ department: 0.5, refund: 0.5 });
  const unscored = ROWS.length - SCORED.length;
  await expect(
    out.getByText(`${unscored} answered rows lack a label for at least one gated question and are not scored.`),
  ).toBeVisible();
  // The wrong automated rows, each wrong answer with its label and signal.
  const mistakes = out.locator("#pol-mistakes");
  await expect(mistakes.getByRole("heading")).toHaveText(
    `Automated but wrong · ${wrong.length}: your code would act on these with a wrong answer`,
  );
  expect(wrong).toHaveLength(1);
  const [miss] = wrong;
  await expect(mistakes.getByRole("row").nth(1).getByRole("cell")).toHaveText([
    String(miss.n),
    JSON.stringify(miss.input),
    `department: answered ${miss.answered}, label ${miss.label} (${miss.signals.department.toFixed(2)})`,
  ]);

  // Set a threshold: refund to 0.00 from the keyboard.
  const refundSlider = policy.getByRole("slider", { name: "Minimum confidence for refund" });
  await refundSlider.press("Home");
  await expect(refundSlider).toHaveValue("0");
  await expectPolicy({ department: 0.5, refund: 0 });

  // Tune: one chip per set of thresholds, and the chip installs them.
  const targets = [0.9, 0.95, 0.99].map((t) => ({ t, best: bestGates(t) }));
  const chips = [];
  for (const { t, best } of targets) {
    const same = chips.find((c) => JSON.stringify(c.best.gates) === JSON.stringify(best.gates));
    if (same) same.targets.push(t);
    else chips.push({ targets: [t], best });
  }
  expect(chips.map((c) => c.targets)).toEqual([[0.9], [0.95, 0.99]]);
  const tuneChips = policy.locator("#pol-tunes").getByRole("button", { name: /^Tune for / });
  await expect(tuneChips).toHaveText(
    chips.map(
      (c) => `Tune for ${c.targets.map((t) => pct(t)).join(", ")} → automates ${pct(c.best.auto / SCORED.length)}`,
    ),
  );
  const tuned = chips[1].best.gates;
  expect(tuned).toEqual({ department: 0.61, refund: 0 });
  await tuneChips.nth(1).click();
  await expect(policy.getByRole("slider", { name: "Minimum confidence for department" })).toHaveValue("0.61");
  await expect(refundSlider).toHaveValue("0");
  await expectPolicy(tuned);
  // held_by(result) returns the unsure gated questions.
  await expect(out.locator("#pol-code")).toContainText(
    [
      "def held_by(result):",
      '    """The gated questions that are unsure about this result. An empty list means act on it."""',
      "    # 1e-9 absorbs float rounding, so a signal equal to its threshold clears it, as in the Workbench.",
      "    held = []",
      '    if result.choices["department"].confidence + 1e-9 < 0.61:',
      '        held.append("department")',
      '    if abs(2 * result.nouls["refund"].noul - 1) + 1e-9 < 0.00:',
      '        held.append("refund")',
      "    return held",
    ].join("\n"),
  );

  // Do the gates earn their place? At 95%, the baseline is the tuned gate above.
  const prune = policy.locator("#pol-prune");
  await expect(prune.getByRole("heading", { name: "Do the gates earn their place?" })).toBeVisible();
  const target = prune.getByRole("combobox", { name: "Target the gate is tuned for" });
  await expect(target.getByRole("option")).toHaveText(["90% accurate", "95% accurate", "99% accurate"]);
  await expect(target).toHaveValue("0.95");
  await prune.getByRole("button", { name: "Check each gate", exact: true }).click();
  const base = bestGates(0.95);
  const baseText = `${base.auto} rows`;
  const baseAcc = `${pct(base.good / base.auto, 1)} accurate ${wilson(base.good, base.auto)}`;
  await expect(prune.locator("p").filter({ hasText: /^All 2 gates/ })).toHaveText(
    `All 2 gates, tuned for 95% accurate: automates ${base.auto} of ${SCORED.length} · ${pct(base.auto / SCORED.length)}, ${baseAcc}.`,
  );
  // A signal of 1 clears every threshold, so the search leaves that question's threshold off.
  const off = (rows, q) => rows.map((r) => ({ ...r, signals: { ...r.signals, [q]: 1 } }));
  // Department's threshold off: refund's threshold alone cannot reach 95% on rows with wrong departments.
  expect(bestGates(0.95, off(SCORED, "department"))).toBeNull();
  // Department dropped: only refund is gated and scored, so the rows labeled for refund alone count too.
  const dropped = bestGates(
    0.95,
    off(ROWS, "department").map((r) => ({ ...r, right: true })),
  );
  const pts = Math.round((dropped.auto / ROWS.length - base.auto / SCORED.length) * 1000) / 10;
  // Refund's threshold off, or refund dropped: tuning department alone automates the same rows.
  expect(bestGates(0.95, off(SCORED, "refund")).auto).toBe(base.auto);
  const pruneRows = prune.locator("tbody tr");
  await expect(pruneRows.nth(0).getByRole("cell")).toHaveText(
    [
      "department choice",
      share("department"),
      "95% accurate: not reached",
      `${dropped.auto} rows · +${pts.toFixed(1)} pts automated ${pct(1, 1)} accurate ${wilson(dropped.auto, dropped.auto)} of ${ROWS.length} labeled rows, not ${SCORED.length}`,
      "",
    ],
    { useInnerText: true },
  );
  await expect(pruneRows.nth(1).getByRole("cell")).toHaveText(
    [
      "refund noul",
      share("refund"),
      `${baseText} · no loss ${baseAcc} holds back nothing at this target`,
      `${baseText} · no loss ${baseAcc}`,
      "",
    ],
    { useInnerText: true },
  );
  await expect(
    prune.getByText(
      "With refund ungated, tuning automates as many rows at 95% accurate: its threshold holds back nothing here, so it is a candidate to stop gating.",
    ),
  ).toBeVisible();
  // The question no gate or rule reads, with its share of the question text.
  await expect(
    prune.getByText(
      `No gate or rule reads this question: ${share("tone")} of the question text. If your code does not read its answer either, a request without it is shorter.`,
    ),
  ).toBeVisible();
  await expect(prune.getByRole("checkbox", { name: "Leave tone out of variant B" })).toBeChecked();
  await expect(prune.getByRole("checkbox", { name: "Leave department out of variant B" })).not.toBeChecked();

  // Accuracy by slice, in Policy at the tuned gates. Text has more than 20 values, so channel and plan are offered.
  const polSlices = out.locator("#pol-slices");
  await expect(polSlices.getByRole("heading", { name: "By slice, at these gates" })).toBeVisible();
  const polField = polSlices.getByRole("combobox", { name: "Field to slice by" });
  await expect(polField.getByRole("option")).toHaveText(["channel (2 values)", "plan (2 values)"]);
  await expect(polField).toHaveValue("channel");
  const polExpected = sliceCells((r) => clears(r, tuned));
  expect(polExpected[0]).toEqual(expect.arrayContaining(["chat", "Worse over every row"]));
  for (const cells of polExpected)
    await expect(polSlices.getByRole("row", { name: new RegExp(`^${cells[0]} `) }).getByRole("cell")).toHaveText(cells);

  // And in Calibrate, at its threshold for department.
  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  const calibrate = page.locator("#calibrate");
  await expect(calibrate.getByRole("combobox", { name: "Question to calibrate" })).toHaveValue("department");
  const calSlices = calibrate.locator("#cal-slices");
  await expect(calSlices.getByRole("heading", { name: "By slice, at this threshold" })).toBeVisible();
  for (const cells of sliceCells((r) => r.signals.department + EPS >= 0.5))
    await expect(calSlices.getByRole("row", { name: new RegExp(`^${cells[0]} `) }).getByRole("cell")).toHaveText(cells);
  // Calibrate and Policy share the chosen field.
  await polField.selectOption("plan");
  await expect(calSlices.getByRole("combobox", { name: "Field to slice by" })).toHaveValue("plan");
  for (const cells of sliceCells((r) => r.signals.department + EPS >= 0.5, "plan"))
    await expect(calSlices.getByRole("row", { name: new RegExp(`^${cells[0]} `) }).getByRole("cell")).toHaveText(cells);

  // Compare without these: A is the request Bulk ran, B leaves out tone.
  await prune.getByRole("button", { name: "Compare without these", exact: true }).click();
  const variant = (name) => page.getByRole("textbox", { name: `Variant ${name} questions as JSON` });
  await expect(variant("B")).toBeVisible();
  expect(JSON.parse(await variant("A").inputValue())).toEqual(QUESTIONS);
  const withoutTone = Object.fromEntries(Object.entries(QUESTIONS).filter(([q]) => q !== "tone"));
  expect(JSON.parse(await variant("B").inputValue())).toEqual(withoutTone);

  // Policy, its check, and the slices reuse the Bulk answers: no call beyond the run.
  expect(calls).toHaveLength(ROWS.length);
  expect(errors).toEqual([]);
});
