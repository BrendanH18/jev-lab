import assert from "node:assert/strict";
import { test } from "node:test";
import { workbenchSource } from "./workbench-source.mjs";
import {
  agreementEditsUnsaved,
  restoreAgreementEdits,
  restoredChoices,
  sessionItems,
  secondItems,
  sessionSettlements,
  settledItems,
  settleKey,
  unshownSettlements,
} from "../../static/js/agreement.js";

const body = (name) =>
  workbenchSource.match(new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n\\}`))[0];
const make = (name, deps) =>
  new Function(...Object.keys(deps), `${body(name)}; return ${name};`)(...Object.values(deps));
const nothing = () => {};
const context = (run) => JSON.stringify([run.sample?.session_context, run.labels, run.choices, run.pendingSettlements]);
const sample = {
  session_context: "snapshot",
  sample_size: 2,
  seed: 7,
  items: [{ row_id: "a", questions: ["urgent", "score"], row: { text: "Where is my order?" } }],
};

function setup({ approve = true, api: override } = {}) {
  const run = { sample, labels: { a: { urgent: false } }, choices: {}, pendingSettlements: [], sessionPreview: null };
  const W = { bulk: { agreeRuns: { coffee: run } } };
  const restored = {
    sample,
    items: [{ row_id: "a", labels: { urgent: false, score: 0 } }],
    settlements: [{ row_id: "a", question: "urgent", value: null }],
    counts: { rows: 1, labels: 2, settlements: 1 },
  };
  const calls = [];
  const deps = {
    W,
    agreeRun: () => run,
    agreementEditContext: context,
    render: nothing,
    toast: nothing,
    handleError: (e) => {
      throw e;
    },
    window: { confirm: () => approve },
    api: async (url, data) => {
      calls.push([url, data]);
      return override ? override(run, restored) : restored;
    },
    loadPictureUrls: async () => {},
    agreementEditsUnsaved,
    restoreAgreementEdits,
  };
  return { run, W, restored, calls, deps };
}

test("agreement preview keeps the current blind sample and edits; acceptance revalidates", async () => {
  const x = setup();
  const preview = make("previewAgreementSession", x.deps);
  await preview("coffee", { format: "session" });
  assert.equal(x.run.sample, sample);
  assert.deepEqual(x.run.labels, { a: { urgent: false } });
  assert.equal(x.calls.length, 1);
  await make("acceptAgreementSession", x.deps)("coffee");
  assert.equal(x.calls.length, 2);
  assert.equal(x.run.report, null, "saved labels remain hidden until the user presses Compare");
  assert.deepEqual(x.run.labels, { a: { urgent: false, score: 0 } });
  assert.deepEqual(x.run.choices, {});
  assert.deepEqual(x.run.pendingSettlements, x.restored.settlements);
});

test("canceling acceptance keeps human labels and makes no extra request", async () => {
  const x = setup({ approve: false });
  await make("previewAgreementSession", x.deps)("coffee", {});
  await make("acceptAgreementSession", x.deps)("coffee");
  assert.equal(x.calls.length, 1);
  assert.deepEqual(x.run.labels, { a: { urgent: false } });
  assert.notEqual(x.run.sessionPreview, null);
});

test("late previews cannot replace a changed session or newly edited labels", async () => {
  for (const replace of [false, true]) {
    let finish;
    const x = setup({
      api: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    const pending = make("previewAgreementSession", x.deps)("coffee", {});
    if (replace) x.W.bulk.agreeRuns.coffee = {};
    else x.run.labels.a.score = 0;
    finish(x.restored);
    await pending;
    assert.equal(x.run.sessionPreview, null);
  }
});

test("download sends human edits and sample identifiers without report values", async () => {
  const x = setup();
  let payload;
  const downloads = [];
  x.run.report = { answers: { hidden: "model" }, disagreements: [{ first: "saved" }] };
  const download = make("downloadAgreementSession", {
    ...x.deps,
    secondItems,
    sessionSettlements,
    sessionItems,
    api: async (_url, data) => {
      payload = data;
      return {};
    },
    downloadText: (filename, text, mime) => downloads.push({ filename, text, mime }),
  });
  await download("coffee");
  assert.deepEqual(payload, {
    id: "coffee",
    context: "snapshot",
    rows: 2,
    seed: 7,
    items: [{ row_id: "a", labels: { urgent: false } }],
    settlements: [],
  });
  assert.deepEqual(downloads, [{ filename: "coffee-agreement-session.json", text: "{}", mime: "application/json" }]);
  assert.equal(x.run.busy, false);
});

test("canceling a partial settlement save keeps recoverable edits and makes no write", async () => {
  const x = setup({ approve: false });
  x.run.report = {
    disagreements: [
      { row_id: "a", question: "urgent", first: true, second: false },
      { row_id: "a", question: "score", first: 2, second: 0 },
    ],
  };
  x.run.choices = { [settleKey("a", "urgent")]: false };
  await make("saveSettled", {
    ...x.deps,
    settledItems,
    settleKey,
    api: () => assert.fail("cancellation must happen before a dataset write"),
  })("coffee");
  assert.equal(x.run.sample.session_context, "snapshot");
  assert.deepEqual(x.run.choices, { [settleKey("a", "urgent")]: false });
});

test("mismatched CSV rows reach session validation and cannot be silently dropped from a download", async () => {
  const x = setup();
  x.run.labels.outside = { urgent: true };
  let payload, error;
  const download = make("downloadAgreementSession", {
    ...x.deps,
    sessionItems,
    sessionSettlements,
    api: async (_url, data) => {
      payload = data;
      throw new Error("unknown sampled row");
    },
    handleError: (e) => {
      error = e;
    },
    downloadText: () => assert.fail("invalid session must not download"),
  });
  await download("coffee");
  assert.deepEqual(
    payload.items.map((item) => item.row_id),
    ["a", "outside"],
  );
  assert.match(error.message, /unknown/);
  assert.equal(x.run.busy, false);
});

test("settling sends the compared revision, chains the next save, and keeps choices when another tab saved first", async () => {
  const x = setup();
  x.W.bulk.dataset = { id: null };
  const sent = [],
    toasts = [];
  let conflict = true;
  const save = make("saveSettled", {
    ...x.deps,
    settledItems,
    settleKey,
    sessionSettlements,
    refreshLabeledRows: () => assert.fail("the rows box holds another dataset"),
    toast: (message, kind) => toasts.push([message, kind]),
    api: async (url, data) => {
      if (url === "/api/workbench/datasets") return { datasets: [] };
      sent.push(data);
      if (conflict) throw Object.assign(new Error("changed"), { status: 400, reason: "dataset_changed" });
      const dataset = { id: "coffee", revision: `${data.expected_revision}+` };
      return { dataset, previous_revision: data.expected_revision, changed: 1, rows: 1 };
    },
  });
  const urgent = settleKey("a", "urgent"),
    score = settleKey("a", "score");
  x.run.report = {
    dataset: { revision: "r1" },
    disagreements: [
      { row_id: "a", question: "urgent", first: true, second: false },
      { row_id: "a", question: "score", first: 2, second: 0 },
    ],
    disagreements_total: 2,
  };
  x.run.choices = { [urgent]: false, [score]: 0 };
  await save("coffee");
  assert.equal(sent[0].expected_revision, "r1");
  assert.deepEqual(x.run.choices, {});
  assert.deepEqual(x.run.pendingSettlements, [
    { row_id: "a", question: "urgent", value: false },
    { row_id: "a", question: "score", value: 0 },
  ]);
  assert.equal(x.run.sample.session_context, "snapshot", "a refused save keeps the session downloadable");
  assert.equal(x.run.report.disagreements.length, 2);
  assert.match(toasts.at(-1)[0], /Select Compare/);
  assert.equal(toasts.at(-1)[1], "error");

  // Compare again (stubbed): a fresh revision, and the choices restored.
  conflict = false;
  x.run.report.dataset = { revision: "r2" };
  x.run.pendingSettlements = [];
  x.run.choices = { [urgent]: false };
  await save("coffee");
  x.run.choices = { [score]: 0 };
  await save("coffee");
  assert.deepEqual(
    sent.slice(1).map((data) => data.expected_revision),
    ["r2", "r2+"],
  );
  assert.equal(x.run.report.dataset.revision, "r2++");
  assert.deepEqual(x.run.report.disagreements, []);
});

test("a refused settlement queues only the labels it would have written, not choices that kept the saved label", async () => {
  const x = setup();
  x.W.bulk.dataset = { id: null };
  const save = make("saveSettled", {
    ...x.deps,
    settledItems,
    settleKey,
    sessionSettlements,
    api: async () => {
      throw Object.assign(new Error("changed"), { status: 400, reason: "dataset_changed" });
    },
  });
  x.run.report = {
    dataset: { revision: "r1" },
    disagreements: [
      { row_id: "a", question: "urgent", first: true, second: false },
      { row_id: "b", question: "urgent", first: true, second: false },
    ],
    disagreements_total: 2,
  };
  // Row b's choice re-selects the saved label: it sends nothing, so it must not come back as a write of `true`
  // over a label another tab has changed since.
  x.run.choices = { [settleKey("a", "urgent")]: false, [settleKey("b", "urgent")]: true };
  await save("coffee");
  assert.deepEqual(x.run.pendingSettlements, [{ row_id: "a", question: "urgent", value: false }]);
});

test("Compare drops pending choices that match no disagreement once every disagreement is shown", async () => {
  const toasts = [];
  const pending = [
    { row_id: "a", question: "urgent", value: false },
    { row_id: "a", question: "score", value: 0 },
  ];
  const compare = (report) => {
    const x = setup({ api: () => report });
    x.run.pendingSettlements = pending.map((item) => ({ ...item }));
    return make("compareAgreement", {
      ...x.deps,
      confirm: () => true,
      secondItems,
      restoredChoices,
      unshownSettlements,
      toast: (message) => toasts.push(message),
      $: () => null,
      CSS: { escape: (value) => value },
    })("coffee").then(() => x.run);
  };
  // Another tab settled the score row, so only the urgent disagreement remains.
  const disagreements = [{ row_id: "a", question: "urgent", first: true, second: false }];
  const run = await compare({ disagreements, disagreements_total: 1 });
  assert.deepEqual(run.choices, { [settleKey("a", "urgent")]: false });
  assert.deepEqual(run.pendingSettlements, []);
  assert.match(toasts.at(-1), /^Cleared 1 settlement choice that no longer matches a disagreement/);
  // With more disagreements than shown, the unshown choice may still appear after some are settled.
  const truncated = await compare({ disagreements, disagreements_total: 3 });
  assert.deepEqual(truncated.pendingSettlements, [pending[1]]);
  assert.equal(toasts.length, 1);
});
