import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { startBrowserApp } from "./app.mjs";

// docs/workbench.md, "Label the rows a gate routed". A saved check with an attached answer set routes synthetic
// Harbor Coffee Co. traffic through its exported gate.py; the decisions go through Review queue into the dataset.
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
  urgent: { type: "noul", instructions: "Does the customer need a reply today?" },
  tone: { type: "noul", instructions: "Does `text` sound upset?" },
};
const SAVED = { text: "Please cancel my bean subscription", channel: "email" };
// Traffic: [row, P(billing), P(shipping), P(returns), P(urgent)]. The gate holds department below 0.8 confidence and
// urgent below 0.8 (|2p - 1|), so lines 2 and 4 go to review; line 5 is already in the dataset.
const TRAFFIC = [
  // A label in the routed file must not reach the model or the decision.
  [
    { text: "Refund the duplicate charge on order 1042", channel: "email", _expect: { department: "shipping" } },
    0.95,
    0.03,
    0.02,
    0.95,
  ],
  [{ text: "My grinder arrived cracked", channel: "chat" }, 0.05, 0.4, 0.55, 0.05],
  [{ text: "Change the delivery address for order 1043", channel: "chat" }, 0.02, 0.96, 0.02, 0.05],
  [{ text: "Where is my order 1044?", channel: "email" }, 0.04, 0.93, 0.03, 0.6],
  [SAVED, 0.9, 0.05, 0.05, 0.05],
];
const answersFor = new Map(
  TRAFFIC.map(([row, billing, shipping, returns, urgent]) => {
    const probabilities = { billing, shipping, returns };
    const choice = Object.keys(probabilities).reduce((a, c) => (probabilities[c] > probabilities[a] ? c : a));
    return [
      row.text,
      {
        department: { type: "choice", choice, probabilities, confidence: probabilities[choice] },
        urgent: { type: "noul", noul: urgent },
        tone: { type: "noul", noul: 0.7 },
      },
    ];
  }),
);
const inputOf = ({ _expect, ...row }) => row;

const pct = (p, digits = 0) => `${(p * 100).toFixed(digits)}%`;
// The 95% Wilson interval as the queue shows it, "9%–91%".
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

const calls = [];
let app;

function routeWithGate(gatePath, input) {
  const noProxy = "127.0.0.1";
  return new Promise((resolve, reject) => {
    const child = execFile(
      "uv",
      ["run", "--offline", "--locked", "python", gatePath],
      {
        env: {
          ...process.env,
          TYPESAFE_API_KEY: "sk-browser-test",
          TYPESAFE_BASE_URL: app.stubUrl,
          NO_PROXY: noProxy,
          no_proxy: noProxy,
        },
        timeout: 30_000,
      },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") reject(error);
        else resolve({ code: error?.code ?? 0, stdout, stderr });
      },
    );
    child.stdin.on("error", reject);
    child.stdin.end(input);
  });
}

test.beforeAll(async () => {
  app = await startBrowserApp((request) => {
    calls.push(request);
    return [
      200,
      {
        model: "jev-1.14.0",
        answers: answersFor.get(request.state.text),
        usage: { input_tokens: 100, output_tokens: 6 },
      },
    ];
  });
});

test.afterAll(async () => {
  await app?.close();
});

test("Review queue turns a gate's decisions into labeled rows and scores the blind audit", async ({
  page,
  request,
}, testInfo) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });

  // A saved dataset and check: department and urgent are gated, tone is not, and department has an answer set.
  const workbench = `${app.base}/workbench#bulk`;
  const html = await request.get(workbench);
  const csrf = (await html.text()).match(/<meta name="jev-csrf" content="([^"]+)">/)[1];
  const post = async (path, data) => {
    const response = await request.post(`${app.base}/api/workbench/${path}`, {
      headers: { "X-Jev-Token": csrf },
      data,
    });
    await expect(response).toBeOK();
    return response.json();
  };
  const id = "harbor-support-queue";
  const savedRow = { ...SAVED, _expect: { department: "billing", urgent: false } };
  await post("datasets", { name: "Harbor support queue", questions: QUESTIONS, rows: [savedRow] });
  await post("checks", {
    id,
    check: {
      gates: { department: 0.8, urgent: 0.8 },
      model: "jev-1.14.0",
      min_accuracy: 0.8,
      answer_sets: { department: { cut: 0.3, coverage: 0.9 } },
    },
  });

  // Step 1: export the saved check's gate and route the rows with it.
  await page.goto(workbench);
  const card = page.locator(`[data-dataset-id="${id}"]`);
  await card.getByRole("button", { name: "Export as code", exact: true }).click();
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download gate.py", exact: true }).click();
  const gatePath = testInfo.outputPath("gate.py");
  await (await downloading).saveAs(gatePath);
  const routed = await routeWithGate(gatePath, `${TRAFFIC.map(([row]) => JSON.stringify(row)).join("\n")}\n`);
  expect(routed.code, routed.stderr).toBe(0);
  const decisions = routed.stdout.trim().split("\n");
  const parsed = decisions.map((line) => JSON.parse(line));
  expect(parsed.map((d) => d.route)).toEqual(["auto", "review", "auto", "review", "auto"]);
  expect(parsed[1].candidates).toEqual({ department: ["returns", "shipping"] });
  // Labels never reach the model request or the printed row.
  expect(calls.map(({ state }) => state)).toEqual(TRAFFIC.map(([row]) => inputOf(row)));
  expect(parsed.map((d) => d.row)).toEqual(TRAFFIC.map(([row]) => inputOf(row)));
  const routedCalls = calls.length;

  // Step 2: paste the lines, audit two automated rows, and read them. A line without its row is listed and skipped.
  await card.getByRole("button", { name: "Review queue", exact: true }).click();
  await card
    .getByRole("textbox", { name: `Gate decisions for ${id}` })
    .fill([...decisions, JSON.stringify({ route: "auto", answers: {} })].join("\n"));
  await card.getByRole("spinbutton", { name: "Automated rows to audit" }).fill("2");
  await card.getByRole("button", { name: "Read decisions", exact: true }).click();
  await expect(
    card.getByText(
      "5 decisions: 2 to review, 3 automated · 1 already in the dataset · queued 2 to review and 2 to audit",
      { exact: true },
    ),
  ).toBeVisible();
  await card.getByText("1 line not read", { exact: true }).click();
  await expect(
    card.getByText("Line 6 has no row. Export the gate again: its script prints each row with its decision"),
  ).toBeVisible();

  // Every review row in file order, then the audit sample.
  const items = card.locator(".queue-item");
  await expect(items.getByText(/^line \d+$/)).toHaveText(["line 2", "line 4", "line 1", "line 3"]);
  const item = (line) => items.filter({ has: page.getByText(`line ${line}`, { exact: true }) });
  const label = (line, qid) => item(line).getByRole("combobox", { name: `Label ${qid} for line ${line}` });

  // Review rows: the cleared gated answers start as labels; held and ungated questions start empty.
  await expect(item(2).getByText("held: department", { exact: true })).toBeVisible();
  await expect(label(2, "department")).toHaveValue("");
  await expect(label(2, "urgent")).toHaveValue("no");
  await expect(label(2, "tone")).toHaveValue("");
  await expect(
    item(2).getByText("Suggested shortlist: returns, shipping. All options remain available.", { exact: true }),
  ).toBeVisible();
  await expect(label(2, "department").getByRole("option")).toHaveText(["—", "billing", "shipping", "returns"]);
  await expect(item(4).getByText("held: urgent", { exact: true })).toBeVisible();
  await expect(label(4, "department")).toHaveValue("shipping");
  await expect(label(4, "urgent")).toHaveValue("");
  await expect(label(4, "tone")).toHaveValue("");

  // Audit rows: no labels, and neither the gate's answers nor its shortlist until every gated question is labeled.
  for (const line of [1, 3]) {
    await expect(item(line).getByText("audit · label blind", { exact: true })).toBeVisible();
    for (const qid of Object.keys(QUESTIONS)) await expect(label(line, qid)).toHaveValue("");
    await expect(item(line).getByText(/^gate: /)).toHaveCount(0);
    await expect(item(line).getByText(/^Suggested shortlist/)).toHaveCount(0);
  }
  await expect(card.getByRole("status")).toHaveText("0 of 4 rows ready · 4 incomplete · showing 4");

  // Step 3: label the queue. Next incomplete row moves to the first held label; the filter it sets keeps labels.
  await card.getByRole("button", { name: "Next incomplete row", exact: true }).click();
  await expect(label(2, "department")).toBeFocused();
  await label(2, "department").selectOption("returns");
  await expect(card.getByRole("status")).toHaveText("1 of 4 rows ready · 3 incomplete · showing 3");
  await card.getByRole("combobox", { name: "Labeling status" }).selectOption("all");
  await expect(label(2, "department")).toHaveValue("returns");
  // The queue redraws on each label; the select keeps keyboard focus, so labeling can go on from the keyboard.
  await label(4, "urgent").focus();
  await label(4, "urgent").selectOption("yes");
  await expect(card.getByRole("status")).toHaveText("2 of 4 rows ready · 2 incomplete · showing 4");
  await expect(label(4, "urgent")).toBeFocused();
  await label(1, "department").selectOption("billing");
  await expect(item(1).getByText(/^gate: /)).toHaveCount(0);
  await label(1, "urgent").selectOption("yes");
  await expect(item(1).getByText("gate: billing", { exact: true })).toBeVisible();
  await expect(item(1).getByText("Suggested shortlist: billing. All options remain available.")).toBeVisible();
  // The auditor disagrees with the gate's urgent answer on line 3.
  await label(3, "department").selectOption("shipping");
  await label(3, "urgent").selectOption("yes");
  await expect(item(3).getByText("gate: no", { exact: true })).toBeVisible();
  await expect(card.getByRole("status")).toHaveText("4 of 4 rows ready · 0 incomplete · showing 4");

  // Step 4: add the ready rows. The audit is scored against the check's 80% target.
  await card.getByRole("button", { name: "Add 4 labeled rows to “Harbor support queue”", exact: true }).click();
  await expect(
    page.getByText(`Added 4 rows to data/workbench/datasets/${id}.json. Run the check to see the gate on them.`, {
      exact: true,
    }),
  ).toBeVisible();
  await expect(card.locator(".stat").filter({ hasText: "automated decisions right, audited" }).locator("b")).toHaveText(
    `1 of 2 · ${pct(0.5, 1)} ${wilson(1, 2)} misses`,
  );
  await expect(
    card
      .locator(".stat")
      .filter({ hasText: /^target/ })
      .locator("b"),
  ).toHaveText("80.0%");
  await expect(card.getByText("urgent: gate no, label yes", { exact: true })).toBeVisible();
  await card.getByRole("combobox", { name: "Audit slice field" }).selectOption("channel");
  const slices = card.getByRole("table").filter({ has: page.getByRole("columnheader", { name: "Audited" }) });
  await expect(slices.getByRole("row", { name: /^chat / }).getByRole("cell")).toHaveText([
    "chat",
    "1",
    "0",
    `${pct(0, 1)} ${wilson(0, 1)}`,
  ]);
  await expect(slices.getByRole("row", { name: /^email / }).getByRole("cell")).toHaveText([
    "email",
    "1",
    "1",
    `${pct(1, 1)} ${wilson(1, 1)}`,
  ]);

  // Rows and human labels only: no answers, shortlists, provenance, or the ungated tone the gate answered.
  const text = await readFile(`${app.workbenchDir}/datasets/${id}.json`, "utf8");
  expect(JSON.parse(text).rows).toEqual([
    savedRow,
    { text: "My grinder arrived cracked", channel: "chat", _expect: { department: "returns", urgent: false } },
    { text: "Where is my order 1044?", channel: "email", _expect: { department: "shipping", urgent: true } },
    { ...inputOf(TRAFFIC[0][0]), _expect: { department: "billing", urgent: true } },
    { ...inputOf(TRAFFIC[2][0]), _expect: { department: "shipping", urgent: true } },
  ]);
  for (const kept of ["candidates", "provenance", "probabilities", '"answers"']) expect(text).not.toContain(kept);
  // Reading, labeling, and adding make no model call.
  expect(calls).toHaveLength(routedCalls);
  expect(errors).toEqual([]);
});
