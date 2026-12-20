// Bulk tab: the rows box and its pictures, running the questions over every row, the results table with its
// label controls, and the order of the panels below it.
import { api, currentStatus, handleError } from "./api.js";
import { $, debounce, h, mount } from "./dom.js";
import { downloadText } from "./download.js";
import { ms, num, pct, usd } from "./format.js";
import { icon, statusBadge } from "./icons.js";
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
import { renderGuide, render } from "./workbench.js";
import { labelSelect } from "./workbench-bulk-labels.js";
import { renderDatasets } from "./workbench-datasets.js";
import { renderGateExport } from "./workbench-checks.js";
import { renderImport, healthBody } from "./workbench-import.js";
import { prelabelBody, preparedLabelsUnsaved, renderReview } from "./workbench-labeling.js";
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
  syncAttachedSets();
  updateBulkRetry();
  renderGuide();
  const healthPanel = $("#dataset-health");
  if (healthPanel) mount(healthPanel, healthBody());
  // An input check or an edit preview describes the rows it read: take it off the screen once they change.
  $("#bulk-preflight")?.replaceWith(bulkPreflightBody());
  $("#dataset-edits")?.replaceWith(datasetEditsBody());
  const labeling = $("#prelabel-panel");
  if (labeling) mount(labeling, prelabelBody());
  const el = $("#ds-unsaved");
  if (el) el.style.display = bulkUnsaved() ? "" : "none";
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
  mount(host, ...bulkRetryControls());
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
          open: selection.open,
          style: { flexBasis: "100%" },
          ontoggle: (e) => {
            if (e.target.isConnected) selection.open = e.target.open;
          },
        },
        h("summary", { id: "bulk-retry-summary" }, `Choose retry rows · ${plan.indices.length} selected`),
        h(
          "div",
          { class: "grid", style: { gap: "8px", paddingTop: "8px" } },
          h(
            "div",
            { style: { display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" } },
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
              { class: "faint", style: { fontSize: "12px" } },
              "Filters keep your selection; the retry includes selected rows in every filter.",
            ),
          ),
          h(
            "div",
            { class: "grid", id: "bulk-retry-list", style: { gap: "6px", maxHeight: "260px", overflow: "auto" } },
            visible.length
              ? visible.map((row) =>
                  h(
                    "label",
                    { style: { display: "flex", gap: "8px", alignItems: "start", fontSize: "12px" } },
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
  return [
    h(
      "button",
      { class: "btn sm", id: "bulk-retry-run", disabled: W.bulk.running || !plan.body, onclick: retryBulk },
      W.bulk.running ? "Running…" : `Retry ${plan.indices.length} selected row${plan.indices.length === 1 ? "" : "s"}`,
    ),
    estimateLine(h, api, "bulk", () => currentBulkRetryPlan().body),
    h(
      "span",
      { class: "faint", style: { fontSize: "12px" } },
      plan.reason ||
        "Only selected unanswered rows make new calls. Successful answers and your labels stay in this page; totals include every attempt.",
    ),
    chooser,
  ];
}

export function renderBulk() {
  if (!bulkRetryListening) {
    bulkRetryModel = currentStatus()?.model;
    window.addEventListener("jev:status", onBulkRetryStatus);
    bulkRetryListening = true;
  }
  const b = W.bulk;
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
    $("#bulk-row-count").textContent = `Rows · ${count}`;
    if (!b.running) {
      runBtn.disabled = b.datasetSaveBusy || !count;
      mount(runBtn, icon("layers"), `Run ${Math.min(count, 200)} rows`);
    }
  }, 150);
  rows.addEventListener("input", () => {
    b.rowsText = rows.value;
    runBtn.disabled = true;
    markUnsaved();
    refreshCount();
  });
  const nRows = countRows(b.rowsText);
  const current = toQuestions(W.questions);
  const src = (value, label) => {
    const r = h("input", { type: "radio", name: "src", checked: b.source === value });
    r.addEventListener("change", () => {
      b.source = value;
      b.csv.columns = {};
      render();
    });
    return h("label", { class: "toggle", style: { gap: "6px" } }, r, h("span", { class: "track" }), label);
  };
  const runBtn = h(
    "button",
    { class: "btn primary", id: "bulk-run", disabled: !!b.running || b.datasetSaveBusy || !nRows, onclick: runBulk },
    icon("layers"),
    `Run ${Math.min(nRows, 200)} rows`,
  );
  return h(
    "div",
    { class: "grid", style: { gap: "16px" } },
    h(
      "div",
      { class: "grid wb-grid" },
      h(
        "div",
        { class: "panel bulk", id: "bulk-rows" },
        h(
          "div",
          { class: "panel-head" },
          h("h2", { id: "bulk-row-count" }, `Rows · ${nRows}`),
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
          W.handoff?.source === "Reviews"
            ? h("button", { class: "btn sm ghost", onclick: loadReviewRows }, "Load labeled review rows")
            : null,
        ),
        h(
          "div",
          { class: "panel-body" },
          rows,
          h(
            "p",
            { class: "faint", style: { fontSize: "12px", marginTop: "8px" } },
            "Put labels on a JSON row under ",
            h("code", {}, '"_expect"'),
            ", keyed by question id: ",
            h("code", {}, '{"text": "…", "_expect": {"department": "billing", "wants_refund": true}}'),
            ". Labels never reach the model; Calibrate scores the answers against them. ",
            "A row's ",
            h("code", {}, '"_image"'),
            " names a picture, sent with the row as ",
            h("code", {}, "photo"),
            ", so questions can ask about ",
            h("code", {}, "`photo`"),
            " and Box questions can run. Label a Box with its edges: ",
            h("code", {}, '{"left": 0.4, "top": 0.3, "right": 0.7, "bottom": 0.6}'),
            ".",
          ),
        ),
      ),
      h(
        "div",
        { class: "grid", style: { gap: "16px" } },
        renderDatasets(),
        h(
          "div",
          { class: "panel" },
          h("div", { class: "panel-head" }, h("h2", {}, "Questions to run on every row")),
          h(
            "div",
            { class: "panel-body grid", style: { gap: "10px" } },
            src(
              "current",
              questionEditorError()
                ? "Current Build questions (invalid)"
                : `Current Build questions (${Object.keys(current).length})`,
            ),
            b.source === "current" && questionEditorError()
              ? h("p", { class: "critical-text", role: "alert" }, questionEditorError())
              : null,
            src("sample", `Sample: support triage (${Object.keys(b.sampleQuestions || {}).length})`),
            b.dataset.questions
              ? src("dataset", `Saved with “${b.dataset.name}” (${Object.keys(b.dataset.questions).length})`)
              : null,
            h(
              "p",
              { class: "faint", style: { fontSize: "12px" } },
              "Each row is its own live request; they run 8 at a time and count against the session budget. Cap: 200 rows per run. The sample rows carry labels for the sample questions.",
            ),
            h("div", { id: "dataset-health" }, healthBody()),
            bulkPreflightBody(),
            h(
              "div",
              {},
              runBtn,
              " ",
              estimateLine(h, api, "bulk", () =>
                Object.keys(bulkQuestions()).length ? { rows: rowsPayload(), questions: bulkQuestions() } : null,
              ),
            ),
          ),
        ),
      ),
    ),
    datasetEditsBody(),
    h("div", { id: "prelabel-panel" }, prelabelBody()),
    b.csv.open ? renderImport() : null,
    b.gateExport ? renderGateExport() : null,
    b.result && W.advanced ? renderCosts() : null,
    b.result && W.advanced ? renderCalibrate() : null,
    b.result && W.advanced ? renderAnswerSets() : null,
    b.result && W.advanced ? renderReview() : null,
    b.result && W.advanced ? renderRules() : null,
    b.result ? renderPolicy() : null,
    b.result ? renderBulkTable() : null,
  );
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

function labelCell(r, qid) {
  return h("td", {}, labelSelect(r, qid));
}

// A test row's answers stay hidden, even from sorting and the CSV.
const bulkVisibleAnswers = (r) => (isTest(r) ? null : r.answers);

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

function renderBulkTable() {
  const b = W.bulk;
  const res = b.result;
  const tests = res.results.filter(isTest).length;
  return h(
    "div",
    { class: "panel", id: "bulk-table" },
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
    h(
      "div",
      {
        class: "panel-body",
        id: "bulk-retry",
        style: { display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" },
      },
      bulkRetryControls(),
    ),
    tests
      ? h(
          "p",
          { class: "faint", style: { fontSize: "12.5px", margin: "8px 16px 0" } },
          icon("eye"),
          ` ${tests} test row${tests === 1 ? "" : "s"}: their answers stay hidden and no tuning panel reads them. Score a gate on them from Policy's Test rows.`,
        )
      : null,
    bulkTableBody(),
  );
}

// The table itself: the rows in the page's order.
function bulkTableBody() {
  const b = W.bulk;
  const res = b.result;
  if (!res) return null;
  const qids = Object.keys(bulkQuestionsForResult(res));
  const calQ = b.cal.qid;
  const scored = new Map((b.cal.report?.rows || []).map((r) => [r.index, r]));
  const rows = bulkTableOrder();
  const th = (key, label) => {
    const header = h("th", { scope: "col", class: "sortable" });
    const button = h("button", { type: "button", "aria-label": `Sort by ${key === 0 ? "row number" : label}` }, label);
    header.append(button);
    if (b.sortKey === key) header.setAttribute("aria-sort", b.sortDir < 0 ? "descending" : "ascending");
    button.addEventListener("click", () => {
      b.sortDir = b.sortKey === key ? -b.sortDir : -1;
      b.sortKey = key;
      header.parentElement.querySelector("[aria-sort]")?.removeAttribute("aria-sort");
      header.setAttribute("aria-sort", b.sortDir < 0 ? "descending" : "ascending");
      const tbody = header.closest("table").tBodies[0];
      const byIndex = new Map(Array.from(tbody.rows, (tr) => [Number(tr.dataset.index), tr]));
      tbody.append(...bulkTableOrder().map((row) => byIndex.get(row.index)));
    });
    return header;
  };
  return h(
    "div",
    { class: "scroll" },
    h(
      "table",
      { class: "table bulk-table" },
      h(
        "thead",
        {},
        h(
          "tr",
          {},
          th(0, "#"),
          h("th", {}, "row"),
          qids.map((q) => th(q, q)),
          calQ
            ? [h("th", {}, `label · ${calQ}`), h("th", {}, "result"), W.advanced ? h("th", {}, "route") : null]
            : null,
        ),
      ),
      h(
        "tbody",
        {},
        rows.map((r) =>
          h(
            "tr",
            { "data-index": String(r.index) },
            h("td", { class: "num" }, String(r.index + 1)),
            h(
              "td",
              { class: "row" },
              b.pictures[r.row?._image]
                ? h("img", { src: b.pictures[r.row._image], alt: r.row._image, class: "row-thumb" })
                : null,
              isTest(r) ? h("span", { class: "badge", style: { marginRight: "6px" } }, "test") : null,
              rowText(r.row),
              r.error ? h("div", { style: { color: "var(--critical-text)", fontSize: "12px" } }, r.error) : null,
            ),
            qids.map((q) => {
              if (isTest(r) && r.answers?.[q])
                return h(
                  "td",
                  { class: `faint${q === calQ ? " cal-col" : ""}`, title: "A test row's answers stay hidden" },
                  "hidden",
                );
              const v = cellValue(r.answers, q);
              return h(
                "td",
                { class: q === calQ ? "cal-col" : "" },
                v.heat !== undefined
                  ? h(
                      "span",
                      {},
                      h("span", { class: "pill-num" }, v.text),
                      h("span", { class: "heat" }, h("i", { style: { width: pct(v.heat, 1) } })),
                    )
                  : h(
                      "span",
                      {},
                      h("span", { class: "cell-choice" }, v.text),
                      v.sub
                        ? h("span", { class: "faint", style: { marginLeft: "6px", fontSize: "11.5px" } }, v.sub)
                        : null,
                    ),
              );
            }),
            calQ
              ? [
                  labelCell(r, calQ),
                  h(
                    "td",
                    {},
                    scored.has(r.index)
                      ? scored.get(r.index).correct
                        ? statusBadge("pass", "Right")
                        : statusBadge("fail", "Wrong")
                      : null,
                  ),
                  W.advanced ? h("td", { class: "route" }) : null,
                ]
              : null,
          ),
        ),
      ),
    ),
  );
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
