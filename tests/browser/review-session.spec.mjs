import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { openMore, servedPath, startBrowserApp, watchErrors } from "./app.mjs";

const calls = [];
let app;

test.beforeAll(async () => {
  app = await startBrowserApp((request) => {
    calls.push(request);
    return [422, { detail: { message: "Review recovery should never ask the model" } }];
  });
});

test.afterAll(async () => {
  await app?.close();
});

test("restoring a downloaded Review session recovers drafts and the original blind audit sample", async ({
  context,
  page,
  request,
}) => {
  const errors = watchErrors(page);
  context.on("page", (tab) => watchErrors(tab, errors));
  const copiesModule = "/js/workbench-review-copies.js";
  const requests = [];
  page.on("request", (request) => requests.push(servedPath(request.url())));

  // Set up the saved check and use its exported provenance in the synthetic decisions file.
  const workbench = `${app.base}/workbench#bulk`;
  const html = await request.get(workbench);
  await expect(html).toBeOK();
  const csrf = (await html.text()).match(/<meta name="jev-csrf" content="([^"]+)">/);
  expect(csrf).not.toBeNull();
  const post = async (path, data) => {
    const response = await request.post(`${app.base}/api/workbench/${path}`, {
      headers: { "X-Jev-Token": csrf[1] },
      data,
    });
    await expect(response).toBeOK();
    return response.json();
  };
  const { dataset } = await post("datasets", {
    name: "Review Recovery",
    questions: {
      urgent: { type: "noul", instructions: "Does the message need a reply today?" },
      refund: { type: "noul", instructions: "Does the customer ask for a refund?" },
    },
    rows: [{ text: "Where can I buy filters?", _expect: { urgent: false, refund: false } }],
  });
  const { id } = dataset;
  await post("checks", { id, check: { gates: { urgent: 0.8, refund: 0.8 }, model: "jev-1.14.0", min_accuracy: 0.8 } });
  const before = await post("datasets/load", { id });
  const exported = await post("gate/export", { dataset: id });
  const identity = exported.javascript.match(/export const PROVENANCE = (\{[^}]+\});/);
  expect(identity).not.toBeNull();
  const provenance = JSON.parse(identity[1]);
  const decision = (text, held) =>
    JSON.stringify({
      row: { text },
      route: held.length ? "review" : "auto",
      held,
      rules: [],
      answers: { urgent: held.length > 0, refund: false },
      provenance,
    });
  const decisions = [
    decision("Can I change my order?", ["urgent"]),
    decision("Please confirm today's pickup", []),
    decision("Do you have my order today?", []),
  ].join("\n");

  const openQueue = async (tab) => {
    await tab.goto(workbench);
    await openMore(tab.getByText("More check actions", { exact: true }));
    await tab.getByRole("button", { name: "Review queue", exact: true }).click();
    await openMore(tab.getByText("Save or restore this review", { exact: true }));
    await tab.getByRole("textbox", { name: `Gate decisions for ${id}` }).fill(decisions);
  };
  const reviewRow = (tab) => tab.locator(".queue-item").filter({ hasText: "Can I change my order?" });
  const auditRow = (tab) =>
    tab.locator(".queue-item").filter({ has: tab.getByText("audit · label blind", { exact: true }) });
  const urgentLabel = (row) => row.getByRole("combobox", { name: /^Label urgent for line / });
  const refundLabel = (row) => row.getByRole("combobox", { name: /^Label refund for line / });

  await openQueue(page);
  await page.getByRole("spinbutton", { name: "Automated rows to audit" }).fill("1");
  await page.getByRole("button", { name: "Read decisions", exact: true }).click();
  await expect(reviewRow(page).getByText("held: urgent")).toBeVisible();
  await expect(auditRow(page)).toHaveCount(1);
  expect(requests).not.toContain(copiesModule);
  await page.getByText("Identical inputs", { exact: true }).click();
  await expect(page.getByText("No inputs are repeated in this queue.")).toBeVisible();
  expect(requests.filter((path) => path === copiesModule)).toHaveLength(1);
  const sampledLine = await auditRow(page)
    .getByText(/^line [23]$/)
    .textContent();
  await expect(urgentLabel(auditRow(page))).toHaveValue("");
  await urgentLabel(reviewRow(page)).selectOption("no");
  await urgentLabel(auditRow(page)).selectOption("yes");
  await expect(refundLabel(auditRow(page))).toHaveValue("");

  const expectSavedEdits = async () => {
    const downloading = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download Review session", exact: true }).click();
    const saved = JSON.parse(await readFile(await (await downloading).path(), "utf8"));
    expect(saved.edits).toHaveLength(2);
    expect(saved.edits).toEqual(
      expect.arrayContaining([
        { line: 1, labels: { urgent: false } },
        { line: Number(sampledLine.split(" ")[1]), labels: { urgent: true } },
      ]),
    );
  };

  // A declined source replacement must leave the edited queue downloadable.
  const choosing = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Choose file", exact: true }).click();
  page.once("dialog", (dialog) => dialog.dismiss());
  await (await choosing).setFiles({ name: "other.jsonl", mimeType: "text/plain", buffer: Buffer.from("other") });
  await expect(page.getByRole("textbox", { name: `Gate decisions for ${id}` })).toHaveValue(decisions);
  await expectSavedEdits();

  const invalid = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Choose file", exact: true }).click();
  page.once("dialog", (dialog) => dialog.accept());
  await (await invalid).setFiles({ name: "invalid.jsonl", mimeType: "text/plain", buffer: Buffer.from("other") });
  await expect(page.getByText(/Kept the current queue\. Line 1/)).toBeVisible();
  await expect(page.getByRole("textbox", { name: `Gate decisions for ${id}` })).toHaveValue(decisions);
  await expect(urgentLabel(reviewRow(page))).toHaveValue("no");
  await expectSavedEdits();

  for (const contents of ["", "  \r\n\t"]) {
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Choose file", exact: true }).click();
    await (await chooser).setFiles({ name: "empty.jsonl", mimeType: "text/plain", buffer: Buffer.from(contents) });
    await expect(page.getByText(/The decisions file is empty/).last()).toBeVisible();
    await expect(page.getByRole("textbox", { name: `Gate decisions for ${id}` })).toHaveValue(decisions);
    await expectSavedEdits();
  }

  // The spreadsheet reviewer independently enters the same refund label as the gate.
  await openMore(page.getByText("Label in a spreadsheet", { exact: true }));
  const labeling = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download labeling CSV", exact: true }).click();
  const [header, firstRow] = (await readFile(await (await labeling).path(), "utf8")).trimEnd().split("\n");
  expect(firstRow).toMatch(/,,$/);
  const upload = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Import labeling CSV", exact: true }).click();
  await (await upload).setFiles({
    name: "labels.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(`${header}\n${firstRow.slice(0, -2)},no,no\n`),
  });
  await page.getByRole("button", { name: "Apply imported labels" }).click();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Download Review session", exact: true }).click(),
  ]);
  const buffer = await readFile(await download.path());
  const session = JSON.parse(buffer.toString());
  expect(session.edits.find((item) => item.line === 1).labels).toEqual({ urgent: false, refund: false });

  // A label made while a restore is previewed takes the preview away: it no longer describes the queue.
  const again = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Restore Review session", exact: true }).click();
  await (await again).setFiles({ name: download.suggestedFilename(), mimeType: "application/json", buffer });
  await expect(page.getByText(/^Restore preview: /)).toBeVisible();
  await refundLabel(auditRow(page)).selectOption("no");
  await expect(page.getByText(/^Restore preview: /)).toHaveCount(0);
  await expect(refundLabel(auditRow(page))).toHaveValue("no");
  await page.close();

  const restored = await context.newPage();
  await openQueue(restored);
  const [chooser] = await Promise.all([
    restored.waitForEvent("filechooser"),
    restored.getByRole("button", { name: "Restore Review session", exact: true }).click(),
  ]);
  await chooser.setFiles({ name: download.suggestedFilename(), mimeType: "application/json", buffer });
  await expect(
    restored.getByText(
      /^Restore preview: 2 queued rows, including 1 in the original audit sample; 3 human label edits\./,
    ),
  ).toBeVisible();
  await expect(restored.locator(".queue-item")).toHaveCount(0);
  await restored.getByRole("button", { name: "Accept restored Review session", exact: true }).click();

  await expect(reviewRow(restored).getByText("held: urgent")).toBeVisible();
  await expect(urgentLabel(reviewRow(restored))).toHaveValue("no");
  await expect(auditRow(restored)).toHaveCount(1);
  await expect(auditRow(restored).getByText(sampledLine, { exact: true })).toBeVisible();
  await expect(urgentLabel(auditRow(restored))).toHaveValue("yes");
  await expect(refundLabel(auditRow(restored))).toHaveValue("");
  await expect(auditRow(restored).getByText(/^gate:/)).toHaveCount(0);
  expect(await post("datasets/load", { id })).toEqual(before);
  expect(calls).toEqual([]);
  expect(errors).toEqual([]);
});
