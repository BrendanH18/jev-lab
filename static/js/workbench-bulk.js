// Bulk tab: the rows box and its pictures, running the questions over every row, the results table with its
// label controls, and the order of the panels below it.
import { api, currentStatus, handleError } from "./api.js";
import { $, debounce, h, mount, place } from "./dom.js";
import { downloadText } from "./download.js";
import { ms, num, pct, usd } from "./format.js";
import { icon, statusBadge } from "./icons.js";
import { keepBox } from "./keep.js";
import { prepareImage } from "./photos.js";
import { toast } from "./toast.js";
import { bulkPreflightBody, checkBulkPreflight } from "./bulk-preflight.js";
import { bulkRetryContext, bulkRetryRows, bulkRetryPlan, mergeBulkRetry, clearBulkRetryReports } from "./bulk-retry.js";
import { datasetEditsBody, confirmDatasetEditsDiscard, datasetEditsUnsaved } from "./dataset-edits.js";
import { confirmSpend, estimateLine } from "./estimate.js";
import { createGuidelines } from "./guidelines.js";
import { W, advanceDatasetRevision } from "./workbench-state.js";
import { questionEditorError, toQuestions } from "./workbench-build.js";
import {
  bulkQuestions,
  bulkUnsaved,
  countRows,
  loadPictureUrls,
  rowsWithBulkLabels,
  rowsPayload,
  rowsText,
  rowText,
  setFitContext,
  syncAttachedSets,
} from "./workbench-bulk-inputs.js";
import { renderGuide, render, skipOffscreen } from "./workbench.js";
import { labelSelect } from "./workbench-bulk-labels.js";
import { renderDatasets } from "./workbench-datasets.js";
import { renderGateExport } from "./workbench-checks.js";
import { renderImport, healthBody } from "./workbench-import.js";
import { drawPrelabel, prelabelBody, preparedLabelsUnsaved, renderReview } from "./workbench-labeling.js";
import { agreementSessionsUnsaved } from "./workbench-dataset-agreement.js";
import { confirmReviewDiscard, reviewQueuesUnsaved } from "./workbench-review.js";
import { driftQueuesUnsaved } from "./workbench-drift.js";
import {
  answerClasses,
  labelText,
  chooseCalQuestion,
  recalibrate,
  renderCalibrate,
  renderAnswerSets,
  updateCal,
} from "./workbench-calibrate.js";
import { renderCosts } from "./workbench-costs.js";
import { renderRules, GATEABLE, resetPolicy, repolicy, renderPolicy, updatePolicy } from "./workbench-policy.js";

export function bulkPanel() {
  // Human-only guidance for datasets and their label controls.
  W.guides = createGuidelines({
    h,
    api,
    handleError,
    toast,
    rerender: render,
    refreshCatalog: async () => {
      W.bulk.datasets = (await api("/api/workbench/datasets")).datasets;
    },
    beforeSave: confirmReviewDiscard,
    afterSave: advanceDatasetRevision,
  });
  const resize = () => {
    if (W.advanced) updateCal();
  };
  return {
    render: renderBulk,
    update: () => {
      resize();
      updatePolicy();
    },
    resize,
    drafts: bulkPanelDrafts,
  };
}

function bulkPanelDrafts() {
  return {
    labeling: preparedLabelsUnsaved(),
    review: reviewQueuesUnsaved(),
    drift: driftQueuesUnsaved(),
    datasetEdits: datasetEditsUnsaved(),
    agreement: agreementSessionsUnsaved(),
  };
}

// ---------- Bulk ----------
function markUnsaved() {
  const { fitted } = W.bulk.sets;
  syncAttachedSets();
  if (fitted !== W.bulk.sets.fitted) $("#answer-sets")?.replaceWith(renderAnswerSets());
  updateBulkRetry();
  renderGuide();
  const healthPanel = $("#dataset-health");
  if (healthPanel) mount(healthPanel, healthBody());
  // An input check or an edit preview describes the rows it read: take it off the screen once they change.
  $("#bulk-preflight")?.replaceWith(bulkPreflightBody());
  $("#dataset-edits")?.replaceWith(datasetEditsBody());
  if ($("#prelabel-panel")) drawPrelabel();
  const el = $("#ds-unsaved");
  if (el) el.hidden = !bulkUnsaved();
}

// Replace the rows box, after a confirm when that would lose unsaved rows or labels.
export function replaceRows(text, what) {
  const b = W.bulk;
  if (bulkUnsaved() && !confirm(`Replace the rows box with ${what}? Rows and labels you have not saved will be lost.`))
    return false;
  if (!confirmDatasetEditsDiscard()) return false;
  // A pending label refresh belongs to the previous editor, even if the new rows are identical.
  b.dataset = { ...b.dataset, id: null, revision: null };
  b.rowsText = b.savedText = text;
  b.labelsDirty = false;
  return true;
}

// Store chosen pictures under data/workbench/images (resized as Build resizes them) and add a row for each.
async function addPictures(input) {
  const files = [...input.files];
  input.value = "";
  if (!files.length) return;
  try {
    // One picture per request: a few detailed photos together could pass the server's request size limit.
    const names = [];
    for (const file of files.slice(0, 20)) {
      const picture = await prepareImage(file);
      const [name] = (await api("/api/workbench/pictures", { pictures: [{ data_base64: picture.data_base64 }] })).names;
      W.bulk.pictures[name] = picture.url;
      names.push(name);
    }
    const b = W.bulk;
    const added = names.map((name) => ({ note: "", _image: name }));
    const current = rowsPayload(); // a JSON array stays an array of rows; lines stay lines
    b.rowsText = Array.isArray(current)
      ? rowsText([...current, ...added])
      : [b.rowsText.trim(), ...added.map((x) => JSON.stringify(x))].filter(Boolean).join("\n");
    markUnsaved();
    if (files.length > 20) toast("Added the first 20 pictures; add the rest in another batch.", "error");
    else toast(`Added ${names.length} picture row${names.length > 1 ? "s" : ""}. Saved under data/workbench/images.`);
    render();
  } catch (e) {
    handleError(e);
  }
}
export async function loadSampleRows() {
  try {
    const s = await api("/api/workbench/bulk/sample");
    if (!replaceRows(rowsText(s.rows), "the sample rows")) return;
    render();
  } catch (e) {
    handleError(e);
  }
}

async function loadReviewRows() {
  const b = W.bulk;
  if (b.running) return toast("Wait for the Bulk run to finish before loading the review rows.", "error");
  const previousResult = b.result;
  try {
    const { rows } = await api("/api/workbench/bulk/sample/reviews");
    if (b.running || b.result !== previousResult)
      return toast("Bulk ran while the review rows were loading. Load the review rows again when ready.", "error");
    if (
      preparedLabelsUnsaved() &&
      !confirm("Replace the rows with unapplied labeling drafts? Apply or download the drafts first to keep them.")
    )
      return;
    if (
      (b.rules.text.trim() || b.rules.applied) &&
      !confirm("Load the labeled review rows and clear the current consistency rules from the editor?")
    )
      return;
    if (!replaceRows(rowsText(rows), "the labeled review rows")) return;
    b.dataset.questions = null;
    b.dataset.withQuestions = true;
    b.checkSlices = { datasetId: null, targets: null };
    if (b.source !== "current") b.csv.columns = {};
    b.source = "current";
    b.rules = { ...b.rules, text: "", applied: "", checked: "", report: null, error: null };
    b.result = null;
    b.runText = null;
    b.ranQuestions = null;
    b.runModel = null;
    b.runRequest = null;
    b.labels = {};
    b.testScore = null;
    b.gateExport = null;
    render();
  } catch (e) {
    handleError(e);
  }
}

// Put labels chosen in the results table into the rows box before the box is saved or run, so they are
// not lost. They fit only the rows that were run; when the box has changed since, ask before dropping them.
export function settleLabels(action) {
  const b = W.bulk;
  if (!b.labelsDirty || !b.result) return true;
  if (b.rowsText === b.runText) return keepLabels(true);
  return confirm(
    `The rows box has changed since the run, so the labels chosen in the results table cannot be put back in it. ${action} without them?`,
  );
}

// What a label for a question has to be, for the import's warnings.
export function expectedText(q) {
  if (!q) return "a label";
  if (q.type === "noul") return "yes or no";
  if (q.type === "score") return `a level from 0 to ${(q.criteria || []).length - 1}`;
  return `one of its options (${Object.keys(q.criteria || {}).join(", ")})`;
}

function bulkRequestSnapshot() {
  const b = W.bulk;
  return {
    rowsText: b.rowsText,
    rows: structuredClone(rowsPayload()),
    questions: structuredClone(bulkQuestions()),
    model: currentStatus()?.model || "",
    source: b.source,
    datasetId: b.dataset.id,
  };
}

// Selection belongs to the original page-session run, including after sparse retry merges.
const bulkRetrySelections = new WeakMap();

function bulkRetrySelection() {
  const request = W.bulk.runRequest;
  if (!request) return null;
  const pending = new Set(bulkRetryRows(W.bulk.result).map((row) => row.index));
  if (!bulkRetrySelections.has(request))
    bulkRetrySelections.set(request, { selected: pending, filter: "all", open: false });
  const selection = bulkRetrySelections.get(request);
  selection.selected = new Set([...selection.selected].filter((index) => pending.has(index)));
  return selection;
}

function currentBulkRetryPlan() {
  const selection = bulkRetrySelection();
  return bulkRetryPlan(
    W.bulk.result,
    W.bulk.runRequest,
    {
      ...bulkRequestSnapshot(),
      error: W.bulk.source === "current" ? questionEditorError() : null,
    },
    selection ? [...selection.selected] : undefined,
  );
}

let bulkRetryListening = false;
// Every request refreshes the status a moment later (api.js), and the retry plan reads only its model. Redraw the
// chooser only when that changes: a redraw while the mouse button is down on one of its controls drops the click.
let bulkRetryModel;
function onBulkRetryStatus() {
  const model = currentStatus()?.model;
  if (model === bulkRetryModel) return;
  bulkRetryModel = model;
  updateBulkRetry();
}

function updateBulkRetry() {
  const host = $("#bulk-retry");
  if (!host) return;
  const active = document.activeElement;
  const focusedId = active !== host && host.contains(active) ? active.id : null;
  const scrollTop = $("#bulk-retry-list")?.scrollTop || 0;
  // The new spend line is blank until its preview arrives. It keeps the old line's space meanwhile (workbench.css),
  // so the rows below it hold still. With nothing selected there is no preview to wait for, and no space to keep.
  const spend = $("#bulk-retry-spend");
  const held = spend?.textContent || spend?.dataset.held;
  mount(host, ...bulkRetryControls());
  if (held && currentBulkRetryPlan().body) $("#bulk-retry-spend")?.setAttribute("data-held", held);
  const list = $("#bulk-retry-list");
  if (list) list.scrollTop = scrollTop;
  if (focusedId) document.getElementById(focusedId)?.focus({ preventScroll: true });
}

function bulkRetryControls() {
  const plan = currentBulkRetryPlan();
  if (!bulkRetryRows(W.bulk.result).length) return [];
  const selection = bulkRetrySelection();
  // A click on the summary opens or closes the chooser at once, but its toggle event comes a task later. A redraw in
  // between keeps the chooser as the page shows it instead of undoing the click.
  if (selection?.details?.isConnected) selection.open = selection.details.open;
  const visible = bulkRetryRows(W.bulk.result, selection?.filter);
  const changeShown = (checked) => {
    for (const row of visible)
      if (checked) selection.selected.add(row.index);
      else selection.selected.delete(row.index);
    updateBulkRetry();
  };
  const chooser = selection
    ? h(
        "details",
        {
          class: "more",
          open: selection.open,
          ontoggle: (e) => {
            if (e.target.isConnected) selection.open = e.target.open;
          },
        },
        h("summary", { id: "bulk-retry-summary" }, `Choose retry rows · ${plan.indices.length} selected`),
        h(
          "div",
          { class: "stack" },
          h(
            "div",
            { class: "cluster" },
            h(
              "label",
              {},
              "Show ",
              h(
                "select",
                {
                  class: "input",
                  id: "bulk-retry-filter",
                  "aria-label": "Retry row filter",
                  disabled: W.bulk.running,
                  onchange: (e) => {
                    selection.filter = e.target.value;
                    updateBulkRetry();
                  },
                },
                [
                  ["all", "All unanswered"],
                  ["failed", "Failed"],
                  ["skipped", "Skipped"],
                ].map(([value, label]) => h("option", { value, selected: selection.filter === value }, label)),
              ),
            ),
            h(
              "button",
              {
                class: "btn sm ghost",
                id: "bulk-retry-select-shown",
                disabled: W.bulk.running || !visible.length,
                onclick: () => changeShown(true),
              },
              "Select shown",
            ),
            h(
              "button",
              {
                class: "btn sm ghost",
                id: "bulk-retry-clear-shown",
                disabled: W.bulk.running || !visible.length,
                onclick: () => changeShown(false),
              },
              "Clear shown",
            ),
            h(
              "span",
              { class: "faint text-xs" },
              "Filters keep your selection; the retry includes selected rows in every filter.",
            ),
          ),
          h(
            "div",
            { class: "stack", id: "bulk-retry-list" },
            visible.length
              ? visible.map((row) =>
                  h(
                    "label",
                    { class: "retry-row" },
                    h("input", {
                      type: "checkbox",
                      id: `bulk-retry-row-${row.index}`,
                      checked: selection.selected.has(row.index),
                      disabled: W.bulk.running,
                      "aria-label": `Retry row ${row.index + 1}`,
                      onchange: (e) => {
                        if (e.target.checked) selection.selected.add(row.index);
                        else selection.selected.delete(row.index);
                        updateBulkRetry();
                      },
                    }),
                    h(
                      "span",
                      {},
                      `Row ${row.index + 1} · ${row.error ? "Failed" : "Skipped"}${isTest(row) ? " · test" : ""} · ${rowText(row.row)}`,
                    ),
                  ),
                )
              : h("span", { class: "faint" }, "No unanswered rows match this filter."),
          ),
        ),
      )
    : null;
  if (selection) selection.details = chooser;
  // The chooser comes first, so lines that change length as rows are ticked never move the rows being ticked.
  return [
    chooser,
    h(
      "button",
      { class: "btn sm", id: "bulk-retry-run", disabled: W.bulk.running || !plan.body, onclick: retryBulk },
      W.bulk.running ? "Running…" : `Retry ${plan.indices.length} selected row${plan.indices.length === 1 ? "" : "s"}`,
    ),
    Object.assign(
      estimateLine(h, api, "bulk", () => currentBulkRetryPlan().body),
      { id: "bulk-retry-spend" },
    ),
    h(
      "span",
      { class: "faint text-xs" },
      plan.reason ||
        "Only selected unanswered rows make new calls. Successful answers and your labels stay in this page; totals include every attempt.",
    ),
  ];
}

function renderBulk() {
  if (!bulkRetryListening) {
    bulkRetryModel = currentStatus()?.model;
    window.addEventListener("jev:status", onBulkRetryStatus);
    bulkRetryListening = true;
  }
  const b = W.bulk;
  const nRows = countRows(b.rowsText);
  const current = toQuestions(W.questions);
  const src = (value, label) => {
    const r = h("input", { type: "radio", name: "src", checked: b.source === value });
    r.addEventListener("change", () => {
      b.source = value;
      b.csv.columns = {};
      render();
    });
    return h("label", { class: "toggle" }, r, h("span", { class: "track" }), label);
  };
  const runBtn = h(
    "button",
    { class: "btn primary", id: "bulk-run", disabled: !!b.running || b.datasetSaveBusy || !nRows, onclick: runBulk },
    icon("layers"),
    `Run ${Math.min(nRows, 200)} rows`,
  );
  bulkView ||= { root: h("div", { class: "grid" }), inputs: h("div", { class: "grid wb-grid" }), box: null };
  place(bulkView.inputs, [
    bulkRowsBox(nRows),
    h(
      "div",
      { class: "panel" },
      h("div", { class: "panel-head" }, h("h2", {}, "Questions to run on every row")),
      h(
        "div",
        { class: "panel-body stack gap-3" },
        src(
          "current",
          questionEditorError()
            ? "Current Build questions (invalid)"
            : `Current Build questions (${Object.keys(current).length})`,
        ),
        b.source === "current" && questionEditorError()
          ? h("p", { class: "text-critical", role: "alert" }, questionEditorError())
          : null,
        src("sample", `Sample: support triage (${Object.keys(b.sampleQuestions || {}).length})`),
        b.dataset.questions
          ? src("dataset", `Saved with “${b.dataset.name}” (${Object.keys(b.dataset.questions).length})`)
          : null,
        // Run and its spend preview become a bar at the foot of a narrow window, as Build's Run does.
        sizeRunBar(
          h(
            "div",
            { class: "cluster bulk-run" },
            runBtn,
            estimateLine(h, api, "bulk", () =>
              Object.keys(bulkQuestions()).length ? { rows: rowsPayload(), questions: bulkQuestions() } : null,
            ),
          ),
        ),
        h(
          "p",
          { class: "faint text-xs" },
          "Each row is one live request that counts against the session budget, up to 200 rows a run.",
        ),
        h("div", { class: "divider" }),
        h("div", { id: "dataset-health" }, healthBody()),
        bulkPreflightBody(),
      ),
    ),
  ]);
  if (!b.result) bulkTable = null;
  const panels = [
    b.csv.open ? renderImport() : null,
    renderDatasets(),
    keepBox(b, "prelabel", "div", { id: "prelabel-panel" }, prelabelBody()),
    datasetEditsBody(),
    b.gateExport ? renderGateExport() : null,
    b.result && W.advanced ? renderCosts() : null,
    b.result && W.advanced ? renderCalibrate() : null,
    b.result && W.advanced ? renderAnswerSets() : null,
    b.result && W.advanced ? renderReview() : null,
    b.result && W.advanced ? renderRules() : null,
    b.result ? renderPolicy() : null,
  ].filter(Boolean);
  for (const panel of panels) skipOffscreen(panel);
  // Nothing sits below the table to move when it comes into view with another height.
  if (b.result) panels.push(skipOffscreen(renderBulkTable(), bulkTable.name));
  // The first grid stays drawn: its Run bar is fixed to the window on a phone.
  place(bulkView.root, [bulkView.inputs, ...panels]);
  return bulkView.root;
}

// The view and the rows box stay in the page while Bulk redraws around them, so a change below costs no layout of
// 200 rows of text and the box keeps its scroll position. Replaced rows get a new box.
let bulkView = null;
function bulkRowsBox(count) {
  const b = W.bulk;
  const reviews = W.handoff?.source === "Reviews";
  const box = bulkView.box;
  if (box?.rows.value === b.rowsText && box.reviews === reviews) {
    box.title.textContent = `Rows · ${count}`;
    return box.panel;
  }
  const rows = h(
    "textarea",
    {
      class: "input",
      spellcheck: "false",
      placeholder:
        'One item per line. A text line becomes the state {"text": line}; a JSON object line is sent as it is. Or paste a JSON array of objects.',
    },
    b.rowsText,
  );
  const refreshCount = debounce(() => {
    if (!rows.isConnected) return;
    const count = countRows(b.rowsText);
    title.textContent = `Rows · ${count}`;
    const run = $("#bulk-run");
    if (!b.running) {
      run.disabled = b.datasetSaveBusy || !count;
      mount(run, icon("layers"), `Run ${Math.min(count, 200)} rows`);
    }
  }, 150);
  rows.addEventListener("input", () => {
    b.rowsText = rows.value;
    $("#bulk-run").disabled = true;
    markUnsaved();
    refreshCount();
  });
  const title = h("h2", { id: "bulk-row-count" }, `Rows · ${count}`);
  const panel = h(
    "div",
    { class: "panel bulk", id: "bulk-rows" },
    h(
      "div",
      { class: "panel-head" },
      title,
      h("div", { class: "spacer" }),
      h(
        "button",
        {
          class: "btn sm ghost",
          onclick: () => {
            b.csv.open = !b.csv.open;
            render();
            if (b.csv.open) $("#csv-import")?.scrollIntoView({ block: "start" });
          },
        },
        "Import CSV",
      ),
      h(
        "button",
        {
          class: "btn sm ghost",
          onclick: () => $("#bulk-pictures").click(),
          title: "Each picture becomes a row whose state names it as photo",
        },
        "Add pictures",
      ),
      h("input", {
        type: "file",
        id: "bulk-pictures",
        accept: "image/png,image/jpeg",
        multiple: true,
        hidden: true,
        onchange: (e) => addPictures(e.target),
      }),
      h("button", { class: "btn sm ghost", onclick: loadSampleRows }, "Load sample rows"),
      reviews ? h("button", { class: "btn sm ghost", onclick: loadReviewRows }, "Load labeled review rows") : null,
    ),
    h(
      "div",
      { class: "panel-body" },
      rows,
      h(
        "p",
        { class: "faint text-xs mt-2" },
        "Put human labels in a JSON row's ",
        h("code", {}, '"_expect"'),
        ", keyed by question id: ",
        h("code", {}, '{"text": "…", "_expect": {"department": "billing"}}'),
        ". Labels never reach the model.",
      ),
    ),
  );
  bulkView.box = { panel, rows, title, reviews };
  return panel;
}

async function runBulk() {
  if (W.bulk.running || W.bulk.datasetSaveBusy) return;
  W.bulk.running = true;
  try {
    const error = W.bulk.source === "current" ? questionEditorError() : null;
    if (error) return toast(error, "error");
    const questions = bulkQuestions();
    if (!Object.keys(questions).length) return toast("No questions. Build some first or pick the sample.", "error");
    if (!settleLabels("Run the rows box")) return;
    const b = W.bulk;
    const before = b.result;
    const labels = b.labels;
    const request = bulkRequestSnapshot();
    const snapshot = bulkRetryContext(request);
    const current = () => b.result === before && snapshot === bulkRetryContext(bulkRequestSnapshot());
    try {
      const checked = await checkBulkPreflight(false);
      if (
        checked.findings.length &&
        !confirm(
          `Bulk input checks found ${checked.findings.length} issues. Review Check Bulk inputs before spending, or continue anyway?`,
        )
      ) {
        render();
        return;
      }
      if (
        !(await confirmSpend(api, "bulk", { rows: request.rows, questions: request.questions, model: request.model }))
      )
        return;
      if (b.labels !== labels || !current())
        return toast("Rows, labels, questions, or model changed. Run again with the current inputs.", "error");
    } catch (e) {
      handleError(e);
      render();
      return;
    }
    const btn = $("#bulk-run");
    if (btn) {
      btn.disabled = true;
      mount(btn, h("span", { class: "spin" }), " Running…");
    }
    updateBulkRetry();
    try {
      const result = await api("/api/workbench/bulk", {
        rows: request.rows,
        questions: request.questions,
        model: request.model,
      });
      // An edit made after spending started belongs to the rows and questions in the previous table.
      const edited = b.labelsDirty && b.labels !== labels;
      const sameRowsAndQuestions =
        b.runText === request.rowsText && JSON.stringify(b.ranQuestions) === JSON.stringify(request.questions);
      if (!current() || (edited && !sameRowsAndQuestions)) {
        return toast(
          "Bulk finished for an earlier request. The current editor and results were kept; run the current inputs again.",
          "error",
        );
      }
      b.result = result;
      b.runText = request.rowsText;
      b.ranQuestions = request.questions;
      b.runModel = result.model || request.model;
      b.runRequest = { ...request, model: b.runModel };
      b.pin = true;
      b.checkForm = { accuracy: null, coverage: null };
      b.testScore = null;
      b.sortKey = null;
      if (!edited) {
        b.labelsDirty = false;
        b.labels = {};
        for (const r of b.result.results) if (r.expect) b.labels[r.index] = { ...r.expect };
      }
      b.review = { report: null, kept: new Set(), all: { suspects: false, next: false } };
      // Keep priced mistakes that still name a question and two of its answers; the new run may ask other questions.
      const asked = bulkQuestionsForResult(b.result);
      b.costs.mistakes = b.costs.mistakes.filter(
        (m) =>
          GATEABLE.has(asked[m.question]?.type) &&
          answerClasses(asked[m.question]).includes(m.label) &&
          answerClasses(asked[m.question]).includes(m.answer),
      );
      b.cal.qid = chooseCalQuestion();
      resetPolicy();
      await Promise.all([recalibrate(), repolicy(), loadPictureUrls(b.result.results)]);
      if (b.result.stopped) toast(b.result.stopped, "error");
      render();
      ($(W.advanced ? "#calibrate" : "#policy") || $("#bulk-table"))?.scrollIntoView({ block: "start" });
    } catch (e) {
      handleError(e);
      render();
    }
  } finally {
    W.bulk.running = false;
    const runButton = $("#bulk-run");
    if (runButton) {
      runButton.disabled = W.bulk.datasetSaveBusy || !countRows(W.bulk.rowsText);
      mount(runButton, icon("layers"), `Run ${Math.min(countRows(W.bulk.rowsText), 200)} rows`);
    }
    updateBulkRetry();
  }
}

async function retryBulk() {
  const b = W.bulk;
  if (b.running) return;
  const plan = currentBulkRetryPlan();
  if (!plan.body) return toast(plan.reason || "Every row already has an answer.", "error");
  const previous = b.result;
  const request = b.runRequest;
  b.running = true;
  updateBulkRetry();
  const runButton = $("#bulk-run");
  if (runButton) runButton.disabled = true;
  try {
    if (!(await confirmSpend(api, "bulk", plan.body))) return;
    // An estimate can take time. Recheck the editor, model, and exact batch before spending.
    const ready = currentBulkRetryPlan();
    if (b.result !== previous || b.runRequest !== request || JSON.stringify(ready.body) !== JSON.stringify(plan.body)) {
      return toast("The batch changed. Retry again with the current inputs.", "error");
    }
    const attempt = await api("/api/workbench/bulk", plan.body);
    const now = currentBulkRetryPlan();
    if (b.result !== previous || b.runRequest !== request || JSON.stringify(now.body) !== JSON.stringify(plan.body)) {
      // The calls were paid even when their answers are stale. Charge the original batch only.
      previous.cost_usd += attempt.cost_usd;
      previous.input_tokens += attempt.input_tokens;
      previous.wall_ms += attempt.wall_ms;
      if (b.result === previous) render();
      return toast(
        "Retry finished for an earlier request. Its spend was counted for that batch; the current editor and answers were kept. Run the current inputs again.",
        "error",
      );
    }
    b.result = mergeBulkRetry(previous, attempt, plan.indices, plan.body.model);
    clearBulkRetryReports(b);
    b.cal.qid = chooseCalQuestion();
    // A batch with no successful first call has no gates yet. Otherwise keep the user's choices.
    if (!Object.keys(b.policy.gates).length) resetPolicy();
    await Promise.all([recalibrate(), repolicy(), loadPictureUrls(b.result.results)]);
    if (b.result.stopped) toast(b.result.stopped, "error");
    if (b.result.retry_error) toast(b.result.retry_error, "error");
    render();
  } catch (e) {
    handleError(e);
  } finally {
    b.running = false;
    const button = $("#bulk-run");
    if (button) button.disabled = b.datasetSaveBusy || !countRows(b.rowsText);
    updateBulkRetry();
  }
}

function cellValue(answers, qid) {
  const a = answers?.[qid];
  if (!a) return { sort: null, text: "" };
  if (a.type === "choice") return { sort: a.choice, text: a.choice, sub: pct(a.probabilities[a.choice]) };
  if (a.type === "score")
    return { sort: a.score, text: a.score.toFixed(2), heat: a.score / Math.max(1, Object.keys(a.legend).length - 1) };
  if (a.type === "box")
    return {
      sort: a.confidence ?? null,
      text: ["left", "top", "right", "bottom"].map((k) => a.box[k].toFixed(2)).join(" "),
      sub: a.confidence === undefined ? "" : pct(a.confidence),
    };
  return { sort: a.noul, text: pct(a.noul), heat: a.noul };
}

// A test row's answers stay hidden, even from sorting and the CSV.
const bulkVisibleAnswers = (r) => (isTest(r) ? null : r.answers);

// On a phone the Run bar grows with its spend preview, up to several lines on a narrow screen. workbench.css keeps
// the end of the page, a focused control and toasts clear of its measured height. A hidden bar keeps the last one.
let runBarSize = null;
function sizeRunBar(bar) {
  runBarSize ||= new ResizeObserver(([entry]) => {
    const height = Math.ceil(entry.target.getBoundingClientRect().height);
    if (height) document.documentElement.style.setProperty("--bulk-run-bar", `${height}px`);
  });
  runBarSize.disconnect();
  runBarSize.observe(bar);
  return bar;
}

// The run's rows in the table's own order: its column sort when one is set, else row order.
function bulkTableOrder() {
  const b = W.bulk;
  const rows = b.result.results.slice();
  if (b.sortKey !== null) {
    rows.sort((x, y) => {
      const vx = b.sortKey === 0 ? x.index : cellValue(bulkVisibleAnswers(x), b.sortKey).sort;
      const vy = b.sortKey === 0 ? y.index : cellValue(bulkVisibleAnswers(y), b.sortKey).sort;
      if (vx === null || vy === null) return Number(vx === null) - Number(vy === null);
      return (vx > vy ? 1 : vx < vy ? -1 : 0) * b.sortDir;
    });
  }
  return rows;
}

// "Download CSV": every row of the run, test rows' answers hidden, with a human label column per question, blank
// where unlabeled. Import CSV skips an answer column only beside its label: column, so every question gets one.
function downloadBulkCsv() {
  const b = W.bulk;
  const res = b.result;
  const qids = Object.keys(bulkQuestionsForResult(res));
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [["row", ...qids, ...qids.map((q) => `label:${q}`)].map(esc).join(",")];
  for (const r of res.results) {
    lines.push(
      [
        typeof r.row === "string" ? r.row : JSON.stringify(r.row),
        ...qids.map((q) => cellValue(bulkVisibleAnswers(r), q).text),
        ...qids.map((q) => labelText(b.labels[r.index]?.[q], r.answers?.[q]?.type)),
      ]
        .map(esc)
        .join(","),
    );
  }
  downloadText("jev-bulk.csv", lines.join("\n"), "text/csv");
}

// The results table on screen. It stays in the page while its run is the current one, and a redraw changes only the
// cells that would read differently: laying out 200 rows takes longer than every other panel together. A new result
// starts a new table, so no answer outlives its run.
let bulkTable = null;
let bulkTables = 0; // how many there have been

function renderBulkTable() {
  const b = W.bulk;
  const res = b.result;
  if (bulkTable?.result !== res) bulkTable = newBulkTable(res);
  const { panel, note, scroll } = bulkTable;
  place(panel, [
    h(
      "div",
      { class: "panel-head" },
      icon("layers"),
      h("h2", {}, `${res.completed} of ${res.rows} rows`),
      h("div", { class: "spacer" }),
      h(
        "div",
        { class: "stat-row" },
        h("span", { class: "stat accent" }, "wall", h("b", {}, ms(res.wall_ms))),
        h("span", { class: "stat" }, "tokens", h("b", {}, num(res.input_tokens))),
        h("span", { class: "stat" }, "cost", h("b", {}, usd(res.cost_usd))),
        h(
          "button",
          {
            class: "btn sm",
            onclick: () => keepLabels(),
            title: "Rewrite the rows box as JSON lines that carry these labels, so the next run keeps them",
          },
          "Keep labels in rows",
        ),
        h("button", { class: "btn sm", onclick: downloadBulkCsv }, "Download CSV"),
      ),
    ),
    h("div", { class: "panel-body cluster", id: "bulk-retry" }, bulkRetryControls()),
    note,
    scroll,
  ]);
  drawBulkRows();
  return panel;
}

function newBulkTable(res) {
  const tests = res.results.filter(isTest).length;
  const qids = Object.keys(bulkQuestionsForResult(res));
  const head = h("tr", {});
  const body = h("tbody", {});
  bulkTables += 1;
  return {
    result: res,
    name: `bulk-table ${bulkTables}`,
    panel: h("div", { class: "panel", id: "bulk-table" }),
    note: tests
      ? h(
          "p",
          { class: "faint text-xs bulk-tests" },
          icon("eye"),
          ` ${tests} test row${tests === 1 ? "" : "s"}: their answers stay hidden and no tuning panel reads them. Score a gate on them from Policy's Test rows.`,
        )
      : null,
    scroll: h("div", { class: "scroll" }, h("table", { class: "table bulk-table" }, h("thead", {}, head), body)),
    head,
    body,
    columns: [bulkSortHeader(0, "#"), h("th", {}, "row"), ...qids.map((q) => bulkSortHeader(q, q))],
    rows: new Map(res.results.map((r) => [r.index, newBulkRow(r, qids)])),
  };
}

function bulkSortHeader(key, label) {
  const b = W.bulk;
  const header = h("th", { scope: "col", class: "sortable" });
  const button = h("button", { type: "button", "aria-label": `Sort by ${key === 0 ? "row number" : label}` }, label);
  header.append(button);
  if (b.sortKey === key) header.setAttribute("aria-sort", b.sortDir < 0 ? "descending" : "ascending");
  button.addEventListener("click", () => {
    b.sortDir = b.sortKey === key ? -b.sortDir : -1;
    b.sortKey = key;
    header.parentElement.querySelector("[aria-sort]")?.removeAttribute("aria-sort");
    header.setAttribute("aria-sort", b.sortDir < 0 ? "descending" : "ascending");
    orderBulkRows();
  });
  return header;
}

// A row and its answers, which never change within a run. drawBulkRow() adds the cells that do.
function newBulkRow(r, qids) {
  const answers = new Map(
    qids.map((q) => {
      if (isTest(r) && r.answers?.[q])
        return [q, h("td", { class: "faint", title: "A test row's answers stay hidden" }, "hidden")];
      const v = cellValue(r.answers, q);
      const bar = v.heat !== undefined;
      return [
        q,
        h(
          "td",
          {},
          h("span", { class: bar ? "pill-num" : "cell-choice" }, v.text),
          bar ? h("span", { class: "heat", style: { backgroundSize: `${pct(v.heat, 1)} 100%` } }) : null,
          v.sub ? [" ", h("span", { class: "faint text-xs" }, v.sub)] : null,
        ),
      ];
    }),
  );
  return {
    r,
    tr: h("tr", { "data-index": String(r.index) }),
    number: h("td", { class: "num" }, String(r.index + 1)),
    input: null,
    answers,
    labelCell: null,
    resultCell: h("td", {}),
    routeCell: h("td", { class: "route" }),
    route: "",
  };
}

// Bring the table up to date with its sort order, Calibrate's question and signal, and the labels.
function drawBulkRows() {
  const { head, columns, rows } = bulkTable;
  const { qid, report } = W.bulk.cal;
  const correct = new Map((report?.rows || []).map((r) => [r.index, r.correct]));
  place(head, [
    ...columns,
    qid ? [h("th", {}, `label · ${qid}`), h("th", {}, "result"), W.advanced ? h("th", {}, "route") : null] : null,
  ]);
  for (const [index, row] of rows) drawBulkRow(row, qid, correct.get(index));
  updateBulkRoutes();
  orderBulkRows();
}

function orderBulkRows() {
  place(
    bulkTable.body,
    bulkTableOrder().map((r) => bulkTable.rows.get(r.index).tr),
  );
}

function drawBulkRow(row, qid, correct) {
  const { r } = row;
  const b = W.bulk;
  const picture = b.pictures[r.row?._image];
  if (!row.input || row.picture !== picture) {
    row.picture = picture;
    row.input = h(
      "td",
      { class: "row" },
      picture ? h("img", { src: picture, alt: r.row._image, class: "row-thumb" }) : null,
      isTest(r) ? [h("span", { class: "badge" }, "test"), " "] : null,
      rowText(r.row),
      r.error ? h("div", { class: "text-critical text-xs" }, r.error) : null,
    );
  }
  const asked = row.qid !== qid;
  if (asked) {
    row.answers.get(row.qid)?.classList.remove("cal-col");
    row.answers.get(qid)?.classList.add("cal-col");
    row.qid = qid;
  }
  const answer = r.answers?.[qid];
  const label = labelText(b.labels[r.index]?.[qid], answer?.type);
  // A picker the user just changed shows the new label already: keep it, and with it the keyboard focus. One that
  // offered an invalid label as an extra option is drawn again without it.
  const picker = row.labelCell && $("select", row.labelCell);
  const shown = picker ? picker.value : row.label;
  const extra = picker && row.label !== label && picker.options.length > answerClasses(answer).length + 1;
  if (asked || shown !== label || extra) row.labelCell = h("td", {}, qid ? labelSelect(r, qid) : null);
  row.label = label;
  if (row.correct !== correct) {
    row.correct = correct;
    mount(
      row.resultCell,
      correct === undefined ? null : correct ? statusBadge("pass", "Right") : statusBadge("fail", "Wrong"),
    );
  }
  place(row.tr, [
    row.number,
    row.input,
    ...row.answers.values(),
    qid ? [row.labelCell, row.resultCell, W.advanced ? row.routeCell : null] : null,
  ]);
}

// Where Calibrate's threshold sends each row: the route column, and fainter answers on the rows below it.
export function updateBulkRoutes() {
  const { report, threshold } = W.bulk.cal;
  const signals = (W.advanced && report?.labeled && report.signals) || {};
  for (const [index, row] of bulkTable?.rows || []) {
    const signal = signals[index];
    const auto = signal + 1e-9 >= threshold;
    const route = signal === undefined ? "" : `${auto} ${signal.toFixed(2)}`;
    if (row.route === route) continue;
    row.route = route;
    row.tr.classList.toggle("below", route !== "" && !auto);
    mount(
      row.routeCell,
      route && [
        auto ? statusBadge("execute", "Auto") : statusBadge("review"),
        " ",
        h("span", { class: "faint mono text-xs" }, signal.toFixed(2)),
      ],
    );
  }
}

// A test row (jev/testsplit.py): held out of every tuning panel and Compare, and its answers stay hidden here.
export const isTest = (r) => !!r.row && typeof r.row === "object" && !Array.isArray(r.row) && r.row._test === true;
// The rows every tuning panel reads: answered, and not test rows.
export const tuningResults = (res) => res.results.filter((r) => r.answers && !isTest(r));

export function bulkQuestionsForResult(res) {
  const first = res.results.find((r) => r.answers);
  return first ? first.answers : {};
}

function keepLabels(quiet = false) {
  const b = W.bulk;
  if (
    !quiet &&
    b.rowsText !== b.runText &&
    !confirm("The rows box has changed since the run. Replace it with the rows that were run, carrying these labels?")
  )
    return false;
  syncAttachedSets();
  const fit = b.sets.fitted;
  try {
    b.rowsText = b.runText = rowsWithBulkLabels(b.runRequest.rowsText, b.result.results, b.labels);
  } catch (error) {
    toast(error.message, "error");
    return false;
  }
  // Serializing the same rows and labels changes their text, not the data used to fit the cuts.
  b.sets.context = setFitContext();
  if (fit !== null) b.sets.fitted = b.sets.context;
  b.labelsDirty = false;
  render(); // Keep the editor in sync even if the next spend or save is canceled.
  if (!quiet) toast("Kept labels in the rows editor.");
  return true;
}
