// Build tab layout and shared request helpers.
import { buildRequestSummary, uniqueQuestionId } from "./build-editing.js";
import {
  buildContextChanged,
  buildEditorContext,
  editorQuestionError,
  formatBuildState,
  parseBuildState,
  toQuestions,
} from "./build-request.js";
import { api, currentStatus, handleError, refreshStatus } from "./api.js";
import { inspect } from "./dialogs.js";
import { $, h, mount } from "./dom.js";
import { downloadText } from "./download.js";
import { callStats, icon } from "./icons.js";
import { copyText, toast } from "./toast.js";
import {
  buildEditState,
  buildRawText,
  carryQuestionView,
  discardBuildRaw,
  renderQuestionCard,
  renderRaw,
  resetBuildRaw,
  undoBuildQuestion,
} from "./workbench-build-editor.js";
import {
  imageNames,
  imagesFromSpecs,
  imagesPayload,
  renderBuildDraft,
  renderImages,
  resetBuildDraft,
} from "./workbench-build-inputs.js";
import {
  navigateBuildQuestion,
  questionFocusOut,
  refreshQuestionVisibility,
  renderBuildAuthoringTools,
  renderBuildContentTools,
  renderQuestionTools,
  resetBuildQuestionCleanup,
  showQuestionFilters,
  visibleBuildQuestions,
} from "./workbench-build-question-tools.js";
import { testFormSnapshot, W } from "./workbench-state.js";
import { render } from "./workbench.js";

export const TYPES = ["noul", "choice", "score", "box"];

// A disclosure that stays as the person left it when its panel is redrawn. `key` names it on the page.
const openDisclosures = new Set();
export function moreDetails(key, summary, ...children) {
  return h(
    "details",
    {
      class: "more",
      open: openDisclosures.has(key),
      ontoggle: ({ target }) => {
        if (target.open) openDisclosures.add(key);
        else openDisclosures.delete(key);
      },
    },
    h("summary", { "data-key": key }, summary),
    children,
  );
}

let buildBaseline = null;
let buildResults;
let buildRunContext = null;
let buildRunSequence = 0;
let buildRunning = false;

async function loadBuildResults() {
  try {
    buildResults ??= await import("./workbench-build-results.js");
  } catch (error) {
    throw new Error("Could not load Build results. Download unsaved work before reloading Workbench.", {
      cause: error,
    });
  }
}

function invalidateBuildRun() {
  buildRunSequence += 1;
  buildRunning = false;
}

function clearBuildRunContext() {
  buildRunContext = null;
}

// ---------- data helpers ----------
export const stringify = (v) => (typeof v === "string" ? v : v === null || v === undefined ? "" : JSON.stringify(v));
export const parseState = (text) => parseBuildState(text, W.loadedScalarState);

export { toQuestions };

export const questionEditorError = (rows = W.questions) => editorQuestionError(rows);

export const buildContext = () =>
  buildEditorContext(W.stateText, [W.questions, buildRawText, W.loadedScalarState], imagesPayload());

export const buildUnsaved = () =>
  buildContextChanged(buildContext(), buildBaseline) ||
  (W.testFormBaseline !== null && W.testFormBaseline !== testFormSnapshot(W));
export const buildResultStale = () => !!W.result && buildContextChanged(buildContext(), buildRunContext);

export function markBuildEdited() {
  W.exported = null;
  W.lint = null;
  $("#export")?.remove();
  $("#lint")?.remove();
  const stale = $("#build-stale");
  if (stale) stale.hidden = !buildResultStale();
  const error = $("#build-validation");
  if (error) {
    error.textContent = questionEditorError() || "";
    error.hidden = !error.textContent;
  }
  const save = $("#build-save-test");
  if (save) save.disabled = !W.expectRepair && (!W.result || buildResultStale());
  const summary = $("#build-request-summary");
  if (summary) summary.textContent = buildRequestSummary(W.stateText, W.questions, W.images.length);
  if ($(".qlist")) refreshQuestionVisibility();
  W.questions.forEach((row, index) => {
    const characters = $(`#build-instruction-count-${index}`);
    if (characters)
      characters.textContent = `${Array.from(String(row.instructions || "")).length} instruction characters`;
    const count = $(`#build-criteria-count-${index}`);
    if (count)
      count.textContent =
        row.type === "choice"
          ? `${row.choice.filter(([key]) => key.trim()).length} named options`
          : row.type === "score"
            ? `${row.score.filter((level) => level.trim()).length} defined levels`
            : row.type === "noul"
              ? `${[row.noulYes, row.noulNo].filter((value) => String(value || "").trim()).length} defined outcomes`
              : "Coordinates only · no criteria";
  });
}

export function validBuildQuestions() {
  if (buildRawText !== null) {
    toast("Apply the Raw JSON edits before using this request.", "error");
    return null;
  }
  try {
    parseState(W.stateText);
  } catch (e) {
    toast(`State: ${e.message}`, "error");
    return null;
  }
  const error = questionEditorError();
  if (error) {
    toast(error, "error");
    return null;
  }
  const questions = toQuestions(W.questions);
  if (!Object.keys(questions).length) {
    toast("Add at least one question with an id.", "error");
    return null;
  }
  return questions;
}

export function fromQuestions(obj) {
  return Object.entries(obj || {}).map(([id, q]) => ({
    id,
    type: q.type,
    instructions: stringify(q.instructions),
    choice:
      q.type === "choice"
        ? Object.entries(q.criteria || {}).map(([k, d]) => [k, stringify(d)])
        : [
            ["", ""],
            ["", ""],
          ],
    score: q.type === "score" ? (q.criteria || []).map(stringify) : ["", "", ""],
    noulYes: q.type === "noul" ? stringify(q.criteria?.true) : "",
    noulNo: q.type === "noul" ? stringify(q.criteria?.false) : "",
  }));
}

export const blankRow = (type) => ({
  id: uniqueQuestionId(W.questions, `${type}_${W.questions.length + 1}`),
  type,
  instructions: "",
  choice: [
    ["", ""],
    ["", ""],
  ],
  score: ["", "", ""],
  noulYes: "",
  noulNo: "",
});

export function setBuildBaseline(context) {
  buildBaseline = context;
}

async function run() {
  if (buildRunning) return;
  const questions = validBuildQuestions();
  if (!questions) return;
  const context = buildContext();
  const expectedModel = currentStatus().model;
  const sequence = ++buildRunSequence;
  buildRunning = true;
  render();
  try {
    const images = W.images.map((i) => ({ ...i }));
    const request = {
      state: parseState(W.stateText),
      questions,
      images: imagesPayload(),
      expected_model: expectedModel,
    };
    // Load the renderer before spending, using the request captured at the click.
    if (!buildResults) await loadBuildResults();
    if (sequence !== buildRunSequence) return;
    const result = await api("/api/workbench/run", request);
    if (sequence !== buildRunSequence) return;
    result.images = images;
    W.result = result;
    buildRunContext = context;
    W.saveOpen = false;
  } catch (e) {
    handleError(e);
    if (e.status === 400) void refreshStatus();
  } finally {
    if (sequence === buildRunSequence) {
      buildRunning = false;
      render();
    }
  }
}

// On a narrow screen Run stays at the foot of the window, so bring the answers it asked for into view.
async function runAndShow() {
  const before = W.result;
  await run();
  if (W.result !== before && window.matchMedia("(max-width: 900px)").matches)
    $("#build-answers")?.closest(".panel").scrollIntoView({ block: "start" });
}

async function toggleBuildSaveForm() {
  const repair = W.expectRepair;
  try {
    if (!buildResults) await loadBuildResults();
    if (repair !== W.expectRepair || (!repair && (!W.result || buildResultStale()))) return;
    buildResults.openBuildSaveForm();
  } catch (e) {
    handleError(e);
  }
}

async function checkQuestions({ scroll = true } = {}) {
  const questions = validBuildQuestions();
  if (!questions) return;
  const context = buildContext();
  try {
    const request = { state: parseState(W.stateText), questions, images: imageNames() };
    if (!buildResults) await loadBuildResults();
    const report = await api("/api/workbench/lint", request);
    if (context !== buildContext()) return;
    W.lint = report;
    render();
    if (scroll) $("#lint")?.scrollIntoView({ block: "start" });
  } catch (e) {
    handleError(e);
  }
}

async function exportCode() {
  try {
    const questions = validBuildQuestions();
    if (!questions) return;
    const context = buildContext();
    const request = {
      state: parseState(W.stateText),
      questions,
      images: imageNames(),
      expected_model: currentStatus().model,
    };
    if (!buildResults) await loadBuildResults();
    const exported = await api("/api/workbench/export", request);
    if (context !== buildContext()) return;
    W.exported = exported;
    render();
    $("#export")?.scrollIntoView({ block: "start" });
  } catch (e) {
    handleError(e);
    if (e.status === 400) void refreshStatus();
  }
}

function boxWarning() {
  const st = currentStatus();
  const hasBox = W.questions.some((q) => q.type === "box");
  if (!hasBox || !st.configured || st.supports_box) return null;
  return h(
    "div",
    { class: "callout" },
    icon("alert"),
    h(
      "div",
      {},
      h("b", {}, `${st.model} cannot answer Box questions.`),
      h("div", { class: "muted" }, "Box needs Jev 1.14 or later. Change the model from the key menu in the top bar."),
    ),
  );
}

export const sampleUrl = (name) => `/img/samples/${name}.png`;

export function loadInto(
  state,
  questions,
  {
    expect = {},
    expectRepair = null,
    name = "",
    notes = "",
    id = null,
    revision = null,
    example = null,
    images = {},
    handoff = null,
  } = {},
) {
  if (buildUnsaved()) {
    const message = W.editingId
      ? "Discard unsaved changes to this test? A Build draft saves the request only. Copy any name, notes or expectations you want to keep."
      : "Replace the unsaved Build request? Download a Build draft first to keep it.";
    if (!window.confirm(message)) return false;
  }
  invalidateBuildRun();
  W.buildDocument++;
  W.stateText = typeof state === "string" ? state : JSON.stringify(state, null, 2);
  W.loadedScalarState = ["number", "boolean", "string"].includes(typeof state) ? state : undefined;
  W.questions = fromQuestions(questions);
  W.images = imagesFromSpecs(images);
  W.expect = expect || {};
  W.expectRepair = expectRepair;
  W.saveName = name;
  W.saveNotes = notes;
  W.editingId = id;
  W.editingRevision = revision;
  W.testFormBaseline = id ? testFormSnapshot(W) : null;
  W.loadedExample = example;
  W.handoff = handoff;
  W.result = null;
  W.exported = null;
  W.lint = null;
  W.saveOpen = false;
  W.raw = false;
  W.buildEditing = null;
  resetBuildRaw();
  W.tab = "build";
  clearBuildRunContext();
  resetBuildDraft();
  resetBuildQuestionCleanup();
  buildBaseline = buildContext();
  render();
  window.scrollTo({ top: 0 });
  return true;
}

export function applyBuildQuestions(questions) {
  try {
    return loadInto(parseState(W.stateText), questions, { images: imagesPayload() });
  } catch (e) {
    toast(`State: ${e.message}`, "error");
    return false;
  }
}

function formatBuildStateText() {
  try {
    const formatted = formatBuildState(W.stateText, W.loadedScalarState);
    W.stateText = formatted.text;
    markBuildEdited();
    render();
    toast(formatted.message);
  } catch (e) {
    toast(`Could not format JSON: ${e.message}`, "error");
  }
}

function compactBuildStateText() {
  try {
    const state = parseState(W.stateText);
    if (!state || typeof state !== "object")
      return toast("Compact JSON needs an object or array; plain text stays unchanged.");
    // Validate above, then remove only whitespace outside strings. Re-serializing would
    // round large numeric literals or turn overflowing numbers into null.
    let compact = "",
      quoted = false,
      escaped = false;
    for (const char of W.stateText) {
      if (quoted) {
        compact += char;
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') {
        quoted = true;
        compact += char;
      } else if (!/[ \t\r\n]/.test(char)) compact += char;
    }
    W.stateText = compact;
    markBuildEdited();
    render();
  } catch (e) {
    toast(`Could not compact JSON: ${e.message}`, "error");
  }
}

// The disclosure and its checkpoints survive Workbench renders for this page session.
const checkpointView = {};
let checkpointModule;
let checkpointEditor;
let checkpointsOpen = false;

export function carryBuildCheckpointCard(from, to) {
  checkpointEditor?.carryCard(from, to);
}

function checkpointBody(body) {
  if (!checkpointModule || !body) return;
  checkpointEditor ??= checkpointModule.createCheckpointEditor({
    rows: () => W.questions,
    expect: () => W.expect,
    shown: visibleBuildQuestions,
    rawPending: () => buildRawText !== null,
    commit: ({ rows, expect, origins }) => {
      rows.forEach((row, index) => {
        if (origins[index]) carryQuestionView(origins[index], row);
      });
      W.questions = rows;
      W.expect = expect;
      markBuildEdited();
      queueMicrotask(render);
    },
    focus: navigateBuildQuestion,
  });
  mount(
    body,
    checkpointModule.renderBuildCheckpoints(h, checkpointEditor, checkpointView, {
      redraw: () => checkpointBody(body),
      toast,
      copy: copyText,
      download: downloadText,
    }),
  );
}

function checkpointDisclosure() {
  const body = h("div", { id: "build-checkpoints-body" });
  const disclosure = h(
    "details",
    {
      class: "more",
      open: checkpointsOpen,
      ontoggle: async (event) => {
        const details = event.currentTarget;
        if (!details.isConnected) return;
        checkpointsOpen = details.open;
        if (!details.open) return;
        try {
          checkpointModule ??= await import("./workbench-build-checkpoints.js");
          if (details.isConnected && details.open) checkpointBody(body);
        } catch {
          mount(body, h("p", { role: "alert" }, "Could not load question checkpoints. Close and reopen to retry."));
        }
      },
    },
    h("summary", { "data-key": "build-checkpoints" }, "Question diff and checkpoints"),
    body,
  );
  if (checkpointsOpen) checkpointBody(body);
  return disclosure;
}

// ---------- Build ----------
// Says where an opened demo request came from, and that its answers did not come along.
function handoffNote() {
  const ho = W.handoff;
  if (!ho) return null;
  const model = currentStatus().model;
  return h(
    "div",
    { class: "callout" },
    icon("arrow"),
    h(
      "div",
      {},
      h("b", {}, `Opened from ${ho.source}`),
      h(
        "div",
        { class: "muted" },
        `This started as the exact request ${ho.source} sent. Its answers stayed in that tab: press Run to ask the model again,` +
          " then reword a question, save it as a test, or use the questions in Bulk." +
          (ho.model && model && ho.model !== model ? ` ${ho.source} asked ${ho.model}; Run asks ${model}.` : ""),
      ),
    ),
  );
}

export function renderBuild() {
  const buildShown = new Set(visibleBuildQuestions());
  const filters = showQuestionFilters();
  const stateArea = h(
    "textarea",
    {
      class: "input",
      spellcheck: "false",
      "aria-label": "Request state",
      placeholder: "Plain text, or a JSON object/array. Point questions at fields with `backticks`.",
    },
    W.stateText,
  );
  stateArea.addEventListener("input", () => {
    W.stateText = stateArea.value;
    markBuildEdited();
  });
  const left = h(
    "div",
    { class: "grid" },
    handoffNote(),
    h(
      "div",
      { class: "panel" },
      h(
        "div",
        { class: "panel-head" },
        h("h2", {}, "State"),
        h(
          "span",
          { class: "faint text-xs" },
          W.loadedExample
            ? `from example: ${W.loadedExample}`
            : W.editingId
              ? `editing test: ${W.editingId}`
              : W.handoff
                ? `from ${W.handoff.source}`
                : "",
        ),
        h("div", { class: "spacer" }),
        h(
          "button",
          {
            class: "btn sm",
            onclick: formatBuildStateText,
            title: "Format a JSON object or array without changing plain text",
          },
          "Format JSON",
        ),
      ),
      h(
        "div",
        { class: "panel-body state-box stack" },
        stateArea,
        h(
          "p",
          { id: "build-request-summary", class: "faint text-xs" },
          buildRequestSummary(W.stateText, W.questions, W.images.length),
        ),
        renderBuildDraft(
          h(
            "button",
            {
              class: "btn sm",
              onclick: compactBuildStateText,
              title: "Remove JSON whitespace while preserving every value",
            },
            "Compact JSON",
          ),
        ),
      ),
    ),
    renderImages(),
    h(
      "div",
      { class: "panel" },
      h(
        "div",
        { class: "panel-head" },
        h("h2", {}, `Questions · ${W.questions.length}`),
        h("div", { class: "spacer" }),
        h(
          "button",
          {
            class: `btn sm ${W.raw ? "" : "ghost"}`,
            onclick: () => {
              W.raw = !W.raw;
              render();
            },
          },
          icon("code"),
          W.raw ? "Editor" : "Raw JSON",
        ),
      ),
      h(
        "div",
        { class: "panel-body stack gap-3" },
        h(
          "p",
          { id: "build-validation", class: "text-critical", role: "alert", hidden: !questionEditorError() },
          questionEditorError(),
        ),
        !W.raw && buildRawText !== null
          ? h(
              "div",
              { class: "callout", role: "status" },
              h("span", {}, "Raw JSON has unapplied edits. Apply or discard them before using the request."),
              h(
                "button",
                {
                  class: "btn sm",
                  onclick: () => {
                    W.raw = true;
                    render();
                  },
                },
                "Review Raw JSON",
              ),
              h("button", { class: "btn sm ghost", onclick: discardBuildRaw }, "Discard Raw edits"),
            )
          : null,
        !W.raw
          ? renderQuestionTools(
              filters,
              renderBuildAuthoringTools(filters),
              renderBuildContentTools(filters),
              checkpointDisclosure(),
            )
          : null,
        W.raw
          ? renderRaw()
          : h(
              "div",
              {
                class: "qlist",
                oninput: () => {
                  if (checkpointsOpen) checkpointBody($("#build-checkpoints-body"));
                },
              },
              W.questions.map((row, i) =>
                h(
                  "div",
                  {
                    class: "build-question-card",
                    "data-question-index": String(i),
                    hidden: !buildShown.has(row),
                    onfocusout: questionFocusOut,
                  },
                  renderQuestionCard(row, i),
                ),
              ),
            ),
        !W.raw
          ? h(
              "div",
              { class: "chips" },
              TYPES.map((t) =>
                h(
                  "button",
                  {
                    class: "chip",
                    onclick: () => {
                      W.questions.push(blankRow(t));
                      markBuildEdited();
                      render();
                    },
                  },
                  icon("plus"),
                  `Add ${t}`,
                ),
              ),
              buildEditState().deleted
                ? h(
                    "button",
                    { class: "btn sm", onclick: undoBuildQuestion },
                    `Undo remove ${buildEditState().deleted.id || "question"}`,
                  )
                : null,
            )
          : null,
      ),
    ),
  );

  const runBtn = h(
    "button",
    { class: "btn primary", id: "build-run", disabled: buildRunning, onclick: runAndShow },
    icon("bolt"),
    buildRunning ? "Running…" : "Run",
  );
  const right = h(
    "div",
    { class: "grid" },
    h(
      "div",
      { class: "panel" },
      h(
        "div",
        { class: "panel-head" },
        h("h2", {}, "Answers"),
        h("div", { class: "spacer" }),
        h(
          "button",
          {
            class: "btn sm",
            onclick: checkQuestions,
            title: "Read the questions for common mistakes. Plain code: no model call, no cost.",
          },
          icon("search"),
          "Check questions",
        ),
        h("button", { class: "btn sm", onclick: exportCode }, icon("code"), "Export code"),
        h(
          "button",
          {
            class: "btn sm",
            id: "build-save-test",
            disabled: !W.expectRepair && (!W.result || buildResultStale()),
            onclick: toggleBuildSaveForm,
          },
          icon("save"),
          W.expectRepair ? "Repair expectations" : "Save as test",
        ),
        // The same button becomes a bar at the foot of a narrow window, where this panel is far down the page.
        h("div", { class: "build-run" }, runBtn),
      ),
      h(
        "p",
        { id: "build-stale", class: "callout", role: "status", hidden: !buildResultStale() },
        "These answers are from the previous request. Inputs or questions have changed; run again to answer the current request.",
      ),
      boxWarning(),
      W.result
        ? h(
            "div",
            { class: "panel-body stack gap-3" },
            callStats(W.result.meta, () => inspect(W.result.trace, "Workbench · one Jev request")),
            buildResults.renderBoxes(),
            h("div", { class: "answers", id: "build-answers" }, buildResults.renderBuildAnswerCards()),
          )
        : h(
            "div",
            { class: "empty" },
            "Press Run. Every question is evaluated in parallel against the state, in one request.",
          ),
    ),
    W.lint ? buildResults.renderLint() : null,
    W.saveOpen && (W.expectRepair || (W.result && !buildResultStale())) ? buildResults.renderSaveForm() : null,
    W.exported ? buildResults.renderExport() : null,
    h(
      "div",
      { class: "panel" },
      h("div", { class: "panel-head" }, h("h2", {}, "Writing good questions")),
      h(
        "div",
        { class: "panel-body stack text-sm" },
        [
          "One judgment per question. If you would need a paragraph to explain the answer, split it.",
          "Say exactly what a yes means and what it does not mean; Jev reads instructions literally.",
          "Keep math, dates, counting, and exact lookups in code. Ask Jev to pick from options, not to generate values.",
          "Include a “none of these” option when nothing may fit, and read confidence before acting.",
          "A Box always returns four edges, even when the target is missing. Ask a Noul whether it is there, and ignore the box when that is low.",
        ].map((tip) => h("p", { class: "muted" }, tip)),
        h(
          "p",
          { class: "faint" },
          "Docs: ",
          h(
            "a",
            {
              href: "https://docs.typesafe.ai/concepts/how-to-build-with-system-one",
              target: "_blank",
              rel: "noopener",
            },
            "How to build with TypeSafe",
          ),
          " · ",
          h(
            "a",
            { href: "https://docs.typesafe.ai/model-jaggedness/jev-1.13", target: "_blank", rel: "noopener" },
            "Known jagged edges",
          ),
        ),
      ),
    ),
  );
  return h("div", { class: "grid wb-grid" }, left, right);
}
