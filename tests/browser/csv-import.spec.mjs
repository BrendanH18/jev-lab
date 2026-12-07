import { expect, test } from "@playwright/test";
import { startBrowserApp } from "./app.mjs";

// docs/workbench.md, "Import a CSV": new rows and labels from a spreadsheet, as a user follows the guide. The labeling
// CSV round trip (Download CSV and back) is covered in review-session.spec.mjs.

// Synthetic Harbor Coffee Co. tickets, separated by semicolons. Department is named like a question in another case,
// label:wants_refund labels wants_refund, so the wants_refund column (the download's answer column) is skipped, and
// expect:frustration labels frustration. The fourth row has nothing for the model to read.
const CSV = [
  "ticket_id;text;channel;Department;label:wants_refund;wants_refund;expect:frustration",
  "HC-1001;I was charged twice for my Harbor Coffee subscription. Please refund it.;email; Billing ;Y;0.97;2",
  "HC-1002;Where is my order of Harbor house blend?;chat;shipping;n;0.10;",
  "HC-1003;Can I get a refund for the grinder?;email;refunds;yes;0.88;1",
  ";;;billing;no;;0",
  "HC-1005;Thanks for the great espresso!;web;;0;0.02;0",
].join("\n");

const IMPORTED = [
  {
    text: "I was charged twice for my Harbor Coffee subscription. Please refund it.",
    channel: "email",
    _expect: { department: "billing", wants_refund: true, frustration: 2 },
  },
  {
    text: "Where is my order of Harbor house blend?",
    channel: "chat",
    _expect: { department: "shipping", wants_refund: false },
  },
  { text: "Can I get a refund for the grinder?", channel: "email", _expect: { wants_refund: true, frustration: 1 } },
  { text: "Thanks for the great espresso!", channel: "web", _expect: { wants_refund: false, frustration: 0 } },
];

const calls = [];
let app;

test.beforeAll(async () => {
  app = await startBrowserApp(({ state, questions }) => {
    calls.push(state);
    const answers = {};
    for (const [id, q] of Object.entries(questions)) {
      if (q.type === "choice") {
        const choice = Object.keys(q.criteria)[0];
        answers[id] = { type: "choice", choice, probabilities: { [choice]: 1 }, confidence: 1 };
      } else if (q.type === "score") {
        const legend = Object.fromEntries(q.criteria.entries());
        answers[id] = { type: "score", score: 0, probabilities: { 0: 1 }, legend, confidence: 1 };
      } else answers[id] = { type: "noul", noul: 0.9 };
    }
    return [200, { model: "jev-1.14.0", answers, usage: { input_tokens: 100, output_tokens: 4 } }];
  });
});

test.afterAll(async () => {
  await app?.close();
});

test.beforeEach(() => {
  calls.length = 0;
});

test("a CSV file becomes labeled rows, and the labels never reach the model", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const dialogs = [];
  let acceptDialogs = true;
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    return acceptDialogs ? dialog.accept() : dialog.dismiss();
  });
  await page.goto(`${app.base}/workbench#bulk`);
  const rowsBox = page.locator("#bulk-rows").getByRole("textbox");
  await rowsBox.fill("A draft row I have not saved");

  await page.getByRole("button", { name: "Import CSV", exact: true }).click();
  const panel = page.locator("#csv-import");
  const chooser = page.waitForEvent("filechooser");
  await panel.getByRole("button", { name: "Choose a file…", exact: true }).click();
  await (await chooser).setFiles({ name: "harbor-tickets.csv", mimeType: "text/csv", buffer: Buffer.from(CSV) });
  const use = (column) => panel.getByRole("combobox", { name: `Use for column ${column}`, exact: true });

  await test.step("Label columns are checked against the questions selected to run", async () => {
    // Build starts with the support-triage example: department (billing, technical, sales), frustration, is_urgent.
    await expect(page.getByText(/^Current Build questions/)).toBeVisible();
    await expect(use("Department")).toHaveValue("label:department");
    await expect(use("label:wants_refund")).toHaveValue("state"); // no wants_refund question to label
    await expect(use("Department").getByRole("option", { name: "Label for wants_refund" })).toHaveCount(0);
    await expect(
      panel.getByText("shipping in Department is not one of its options (billing, technical, sales)."),
    ).toBeVisible();
  });

  await test.step("Picking the questions checks label columns against them", async () => {
    await page.getByText(/^Sample: support triage/).click();
    await expect(use("Department")).toHaveValue("label:department");
    await expect(panel.locator(".stat-row")).toContainText("semicolon");
    const uses = {
      ticket_id: "state",
      text: "state",
      channel: "state",
      Department: "label:department",
      "label:wants_refund": "label:wants_refund",
      wants_refund: "skip",
      "expect:frustration": "label:frustration",
    };
    for (const [column, value] of Object.entries(uses)) await expect(use(column)).toHaveValue(value);
    await expect(use("Department").getByRole("option", { name: "Label for department" })).toHaveCount(1);
  });

  await test.step("Each column's use can change, and one column labels each question", async () => {
    await use("ticket_id").selectOption({ label: "Skip" });
    await expect(use("ticket_id")).toHaveValue("skip");
    await use("wants_refund").selectOption({ label: "Label for wants_refund" });
    await expect(use("wants_refund")).toHaveValue("label:wants_refund");
    await expect(use("label:wants_refund")).toHaveValue("skip");
    await expect(panel.getByText("0.97 in wants_refund is not yes or no.")).toBeVisible();
    await use("label:wants_refund").selectOption({ label: "Label for wants_refund" });
    await expect(use("label:wants_refund")).toHaveValue("label:wants_refund");
    await expect(use("wants_refund")).toHaveValue("skip");
    await expect(use("ticket_id")).toHaveValue("skip");
  });

  await test.step("Values that fit no answer and rows with nothing to read are left out and listed", async () => {
    const stats = panel.locator(".stat-row");
    await expect(stats).toContainText("Labels: department 2, wants_refund 4, frustration 3");
    await expect(stats.locator(".stat").filter({ hasText: "rows" })).toHaveText(/4$/);
    await expect(stats.locator(".stat").filter({ hasText: "labeled" })).toHaveText(/4$/);
    await expect(panel.getByText("1 row with nothing for the model to read left out.")).toBeVisible();
    await expect(panel.getByText("1 label fit no answer and was left out")).toBeVisible();
    await expect(
      panel.getByText(
        "refunds in Department is not one of its options (billing, shipping, technical, product, wholesale, none).",
      ),
    ).toBeVisible();
    await expect(panel.getByText(/in wants_refund is not yes or no/)).toHaveCount(0);
  });

  await test.step("Put rows in the rows box asks before it loses unsaved rows", async () => {
    const put = panel.getByRole("button", { name: "Put 4 rows in the rows box", exact: true });
    acceptDialogs = false;
    await put.click();
    expect(dialogs).toEqual([
      "Replace the rows box with 4 rows from harbor-tickets.csv? Rows and labels you have not saved will be lost.",
    ]);
    await expect(rowsBox).toHaveValue("A draft row I have not saved");
    await expect(panel).toBeVisible();
    acceptDialogs = true;
    await put.click();
    await expect(panel).toHaveCount(0);
    await expect(page.getByText("4 rows in the rows box, 4 labeled. Run them to get answers.")).toBeVisible();
    const lines = (await rowsBox.inputValue()).split("\n");
    expect(lines.map((line) => JSON.parse(line))).toEqual(IMPORTED);
    expect(calls).toEqual([]); // importing makes no model calls
  });

  await test.step("Running the rows sends what the model reads, never the labels", async () => {
    await page.locator("#bulk-run").click();
    await expect.poll(() => calls.length).toBe(IMPORTED.length);
    await expect(page.locator("#bulk-table").getByRole("heading", { name: "4 of 4 rows" })).toBeVisible();
    const sent = [...calls].sort((a, b) => a.text.localeCompare(b.text));
    const expected = IMPORTED.map(({ _expect, ...state }) => state).sort((a, b) => a.text.localeCompare(b.text));
    expect(sent).toEqual(expected);
  });
  expect(errors).toEqual([]);
});

test("pasted text keeps the first 200 rows, unreadable text is rejected, and the endpoint checks column uses", async ({
  page,
  request,
}) => {
  await page.goto(`${app.base}/workbench#bulk`);
  await page.getByText(/^Sample: support triage/).click();
  await page.getByRole("button", { name: "Import CSV", exact: true }).click();
  const panel = page.locator("#csv-import");
  const text = panel.getByRole("textbox", { name: "CSV text", exact: true });

  const lines = Array.from(
    { length: 202 },
    (_, i) => `Harbor order HC-${2000 + i} has not arrived\t${i % 2 ? "yes" : "no"}`,
  );
  await text.fill(["text\tis_urgent", ...lines].join("\n"));
  await expect(panel.locator(".stat-row")).toContainText("tab");
  await expect(
    panel.getByText("2 more rows left out: a run takes 200 at most. Split the file to use the rest."),
  ).toBeVisible();
  await expect(panel.getByRole("combobox", { name: "Use for column is_urgent" })).toHaveValue("label:is_urgent");
  const put = panel.getByRole("button", { name: "Put 200 rows in the rows box", exact: true });
  await expect(put).toBeEnabled();

  await text.fill('text,is_urgent\n"Harbor order HC-3001 is late,yes\nHarbor order HC-3002 is late,no');
  const failed = panel.getByRole("alert").filter({ hasText: "Could not import" });
  await expect(failed).toContainText("line 3");
  await expect(panel.getByRole("button", { name: /^Put \d+ rows? in the rows box$/ })).toBeDisabled();

  const token = await page.locator('meta[name="jev-csrf"]').getAttribute("content");
  const post = (data) => request.post(`${app.base}/api/workbench/import`, { data, headers: { "X-Jev-Token": token } });
  const questions = { is_urgent: { type: "noul", instructions: "Does the customer need an answer today?" } };
  const csv = "text,is_urgent,priority\nHarbor order HC-3003 is late,maybe,high\nHarbor order HC-3004 is late,yes,low";

  const ok = await post({ text: csv, questions });
  await expect(ok).toBeOK();
  const report = await ok.json();
  expect(Object.keys(report).sort()).toEqual([
    "columns",
    "delimiter",
    "dropped",
    "empty",
    "labeled",
    "labels",
    "problems",
    "rows",
  ]);
  expect(report).toMatchObject({ delimiter: "comma", dropped: 0, empty: 0, labeled: 1, labels: { is_urgent: 1 } });
  expect(report.columns.map((c) => [c.name, c.use])).toEqual([
    ["text", "state"],
    ["is_urgent", "label:is_urgent"],
    ["priority", "state"],
  ]);
  expect(Object.keys(report.columns[0]).sort()).toEqual(["name", "samples", "use"]);
  expect(report.problems).toEqual([{ column: "is_urgent", question: "is_urgent", value: "maybe", rows: 1 }]);
  expect(report.rows).toEqual([
    { text: "Harbor order HC-3003 is late", priority: "high" },
    { text: "Harbor order HC-3004 is late", priority: "low", _expect: { is_urgent: true } },
  ]);

  for (const [columns, message] of [
    [{ priority: "model" }, "Column 'priority': use must be state, skip, or label:<question id>"],
    [{ priority: "label:is_urgent", is_urgent: "label:is_urgent" }, "Two columns label 'is_urgent'; choose one"],
  ]) {
    const rejected = await post({ text: csv, questions, columns });
    expect(rejected.status()).toBe(400);
    expect((await rejected.json()).error).toBe(message);
  }
  expect(calls).toEqual([]);
});
