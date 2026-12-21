// Build question filters, sharing, authoring tools and cleanup previews.
import { editorAuthoringSummary, editorOutlineCsv, shownQuestionIndex } from "./build-authoring.js";
import {
  duplicateShownQuestions,
  editorQuestionOutline,
  editorQuestionsMarkdown,
  matchesEditorQuestion,
  moveShownQuestionsToEdge,
  shownEditorInstructions,
} from "./build-editing.js";
import {
  applyBuildCleanup,
  buildDiagnosticsMetadata,
  filterField,
  prepareBuildCleanup,
  renderBuildRefinements,
  undoBuildCleanup,
} from "./build-refinements.js";
import { $, h } from "./dom.js";
import { downloadText } from "./download.js";
import { copyText, toast } from "./toast.js";
import { buildEditState, buildRawText } from "./workbench-build-editor.js";
import { TYPES, markBuildEdited, questionEditorError, toQuestions } from "./workbench-build.js";
import { W } from "./workbench-state.js";
import { render } from "./workbench.js";

let buildCleanupPreview = null;
let buildCleanupUndo = null;
export const buildQuestionView = { query: "", type: "all" };

export function resetBuildQuestionCleanup() {
  buildCleanupPreview = null;
  buildCleanupUndo = null;
}

export function visibleBuildQuestions() {
  // Keep an edited card visible until focus leaves it, so filtering never interrupts typing.
  const focusedIndex = Number($(".build-question-card:focus-within")?.dataset.questionIndex ?? -1);
  const idCounts = new Map();
  if (["with", "without"].includes(buildQuestionView.duplicateIds)) {
    for (const row of W.questions) {
      const id = String(row.id || "").trim();
      idCounts.set(id, (idCounts.get(id) || 0) + 1);
    }
  }
  return W.questions.filter(
    (row, index) => index === focusedIndex || matchesEditorQuestion(row, { ...buildQuestionView, idCounts }, W.expect),
  );
}

export function refreshQuestionVisibility() {
  const shown = new Set(visibleBuildQuestions());
  $(".qlist")
    ?.querySelectorAll(".build-question-card")
    .forEach((card) => {
      card.hidden = !shown.has(W.questions[Number(card.dataset.questionIndex)]);
    });
  const count = $("#build-question-count");
  if (count)
    count.textContent = `${shown.size} of ${W.questions.length} questions shown. Run and export include every question.`;
  const status = $("#build-question-status");
  if (status) status.hidden = shown.size === W.questions.length;
  for (const id of [
    "build-copy-shown",
    "build-duplicate-shown",
    "build-download-shown-json",
    "build-move-shown-first",
    "build-move-shown-last",
  ]) {
    const button = $(`#${id}`);
    if (button) button.disabled = !shown.size;
  }
  const empty = $("#build-question-no-match");
  if (empty) empty.hidden = shown.size > 0;
  if ($("#build-authoring-summary")) refreshAuthoringSummary();
}

export function questionFocusOut(event) {
  if (event.relatedTarget && event.currentTarget.contains(event.relatedTarget)) return;
  // Focus events can run before the next element becomes :focus-within.
  setTimeout(refreshQuestionVisibility, 0);
}

// Filters earn their place once a list is longer than a screen, and stay while one is set.
const FILTERED_LIST = 6;
export const showQuestionFilters = () =>
  W.questions.length >= FILTERED_LIST ||
  Object.entries(buildQuestionView).some(
    ([key, value]) => !/open$|^cleanupAction$|^searchField$/i.test(key) && value && value !== "all",
  );

// One closed disclosure holds every tool for the list, and `panels` with them. What a filter hides is said outside it.
export function renderQuestionTools(filters = true, ...panels) {
  const shown = visibleBuildQuestions().length;
  const context = { view: buildQuestionView, refresh: () => refreshQuestionVisibility() };
  const tool = (label, onclick, id) =>
    h("button", { class: "btn sm ghost", id, disabled: !!id && !shown, onclick }, label);
  return h(
    "div",
    { class: "stack" },
    h(
      "details",
      {
        class: "more",
        open: !!buildQuestionView.open,
        ontoggle: ({ target }) => {
          buildQuestionView.open = target.open;
        },
      },
      h("summary", { "data-key": "build-question-tools" }, "Question tools"),
      h(
        "div",
        { class: "stack gap-3" },
        filters
          ? h(
              "div",
              { class: "tool-fields" },
              [
                ["query", "Search", "search", "Search Build questions"],
                [
                  "searchField",
                  "Search in",
                  [
                    ["all", "All question fields"],
                    ["id", "Ids only"],
                    ["instructions", "Instructions only"],
                    ["criteria", "Criteria only"],
                    ["choiceKeys", "Choice keys only"],
                    ["descriptions", "Criterion descriptions only"],
                  ],
                  "Search Build question field",
                ],
                ["exclude", "Exclude text", "search", "Exclude Build question text"],
                ["idPrefix", "Id starts with", "search", "Build question id prefix"],
                [
                  "type",
                  "Type",
                  ["all", ...TYPES].map((type) => [type, type === "all" ? "All question types" : type]),
                  "Filter Build question type",
                ],
                ["instructions", "Instructions", "with", "Filter Build instructions"],
                ["criteria", "Defined criteria", "with", "Filter Build defined criteria"],
                ["expectations", "Human expectations", "with", "Filter Build human expectations"],
                ["minCriteria", "Minimum defined criteria", "number"],
                ["maxCriteria", "Maximum defined criteria", "number"],
                ["minInstructions", "Minimum instruction characters", "number"],
                ["maxInstructions", "Maximum instruction characters", "number"],
              ].map((field) => filterField(h, context, ...field)),
            )
          : null,
        h(
          "div",
          { class: "cluster gap-1" },
          [true, false].map((collapse) =>
            tool(collapse ? "Collapse shown" : "Expand shown", () => {
              for (const row of visibleBuildQuestions()) {
                if (collapse) buildEditState().collapsed.add(row);
                else buildEditState().collapsed.delete(row);
              }
              render();
            }),
          ),
          [false, true].map((last) =>
            tool(
              last ? "Move shown last" : "Move shown first",
              () => {
                W.questions = moveShownQuestionsToEdge(W.questions, visibleBuildQuestions(), last);
                markBuildEdited();
                render();
              },
              `build-move-shown-${last ? "last" : "first"}`,
            ),
          ),
          tool(
            "Duplicate shown",
            () => {
              W.questions = duplicateShownQuestions(W.questions, visibleBuildQuestions());
              markBuildEdited();
              render();
            },
            "build-duplicate-shown",
          ),
          tool(
            "Copy shown ids",
            () =>
              copyText(
                visibleBuildQuestions()
                  .map((row) => row.id)
                  .join("\n"),
              ),
            "build-copy-shown",
          ),
          tool("Download shown questions JSON", () => shareShownQuestions(), "build-download-shown-json"),
        ),
        panels,
      ),
    ),
    h(
      "div",
      { class: "cluster text-sm", id: "build-question-status", hidden: shown === W.questions.length },
      h(
        "span",
        { class: "muted", id: "build-question-count", "aria-live": "polite" },
        `${shown} of ${W.questions.length} questions shown. Run and export include every question.`,
      ),
      tool("Clear question filters", () => {
        for (const key of Object.keys(buildQuestionView)) if (!/open$/i.test(key)) delete buildQuestionView[key];
        Object.assign(buildQuestionView, { query: "", type: "all" });
        render();
      }),
    ),
    h(
      "p",
      { class: "faint text-sm", id: "build-question-no-match", hidden: shown > 0 },
      "No questions match. Clear filters to show every question.",
    ),
  );
}

function shareShownQuestions() {
  if (buildRawText !== null) return toast("Apply the Raw JSON edits before sharing editor questions.", "error");
  const rows = visibleBuildQuestions();
  if (!rows.length) return toast("No questions are shown.", "error");
  if (rows.some((row) => !String(row.id || "").trim()))
    return toast("Give every shown question an id before sharing JSON.", "error");
  const error = questionEditorError(rows);
  if (error) return toast(error, "error");
  const text = `${JSON.stringify(toQuestions(rows), null, 2)}\n`;
  downloadText("jev-questions.json", text, "application/json");
}

function authoringSummaryText() {
  const summary = editorAuthoringSummary(visibleBuildQuestions());
  return `Shown types: ${Object.entries(summary.counts)
    .map(([type, count]) => `${count} ${type}`)
    .join(
      " · ",
    )} · ${summary.bytes} authored UTF-8 bytes (ids, instructions and active criteria; excludes state and pictures). Counts are not spend estimates.`;
}

function refreshAuthoringSummary() {
  const summary = $("#build-authoring-summary");
  if (summary) summary.textContent = authoringSummaryText();
  const shown = visibleBuildQuestions();
  for (const id of [
    "build-first-shown",
    "build-last-shown",
    "build-copy-outline",
    "build-outline-csv",
    "build-instructions-text",
    "build-copy-markdown",
  ]) {
    const button = $(`#${id}`);
    if (button) button.disabled = !shown.length;
  }
}

export function navigateBuildQuestion(index, instructions = false) {
  if (index < 0 || !W.questions[index]) return;
  const row = W.questions[index];
  if (instructions) buildEditState().collapsed.delete(row);
  render();
  const card = $(`.build-question-card[data-question-index="${index}"]`);
  card?.scrollIntoView({ block: "center" });
  (instructions ? card?.querySelector("textarea") : card?.querySelector("input"))?.focus({ preventScroll: true });
}

export function shareAuthoringQuestions(format, singleIndex = null) {
  if (buildRawText !== null) return toast("Apply the Raw JSON edits before sharing editor questions.", "error");
  const rows =
    singleIndex === null ? visibleBuildQuestions() : W.questions[singleIndex] ? [W.questions[singleIndex]] : [];
  if (!rows.length) return toast("No questions are shown.", "error");
  if (format === "outline-copy") return copyText(editorQuestionOutline(rows));
  if (format === "markdown-copy") return copyText(editorQuestionsMarkdown(rows));
  let text, filename, mime;
  if (format === "outline-csv") {
    text = editorOutlineCsv(rows);
    filename = "jev-question-outline.csv";
    mime = "text/csv";
  } else {
    text = shownEditorInstructions(rows);
    filename = "jev-instructions.txt";
    mime = "text/plain";
  }
  downloadText(filename, text, mime);
}

export function renderBuildAuthoringTools(filters = true) {
  const shown = visibleBuildQuestions();
  const context = { view: buildQuestionView, refresh: refreshQuestionVisibility };
  return h(
    "details",
    {
      class: "more",
      ontoggle: (event) => {
        buildQuestionView.toolsOpen = event.target.open;
      },
      open: !!buildQuestionView.toolsOpen,
    },
    h("summary", { "data-key": "build-authoring" }, "Advanced authoring tools"),
    h(
      "div",
      { class: "stack gap-3" },
      filters
        ? h(
            "div",
            { class: "tool-fields" },
            [
              ["idSuffix", "Id ends with", "search", "Build question id suffix"],
              ["idExact", "Exact id", "search", "Exact Build question id"],
              ["minIdCharacters", "Minimum id characters", "number"],
              ["maxIdCharacters", "Maximum id characters", "number"],
              ["minInstructionLines", "Minimum instruction lines", "number"],
              ["maxInstructionLines", "Maximum instruction lines", "number"],
              [
                "instructionFormat",
                "Instruction format",
                [
                  ["all", "Any format"],
                  ["structured", "JSON object or array"],
                  ["text", "Text and other literals"],
                ],
              ],
              ["placeholders", "Blank criterion placeholders", "with"],
              ["unnamedChoice", "Unnamed Choice descriptions", "with"],
              ["duplicateKeys", "Repeated Choice keys", "with"],
              ["duplicateIds", "Repeated question ids", "with"],
              ["references", "Backticked references", "with"],
            ].map((field) => filterField(h, context, ...field)),
          )
        : null,
      h(
        "div",
        { class: "cluster gap-1" },
        [
          ["first", "First shown question"],
          ["last", "Last shown question"],
        ].map(([direction, label]) =>
          h(
            "button",
            {
              class: "btn sm ghost",
              id: `build-${direction}-shown`,
              disabled: !shown.length,
              onclick: () =>
                navigateBuildQuestion(shownQuestionIndex(W.questions, visibleBuildQuestions(), -1, direction)),
            },
            label,
          ),
        ),
        [
          ["outline-copy", "build-copy-outline", "Copy shown outline"],
          ["outline-csv", "build-outline-csv", "Download shown outline CSV"],
          ["instructions-text", "build-instructions-text", "Download shown instructions"],
          ["markdown-copy", "build-copy-markdown", "Copy shown Markdown"],
        ].map(([format, id, label]) =>
          h(
            "button",
            { class: "btn sm ghost", id, disabled: !shown.length, onclick: () => shareAuthoringQuestions(format) },
            label,
          ),
        ),
      ),
      h("p", { class: "faint text-sm", id: "build-authoring-summary", "aria-live": "polite" }, authoringSummaryText()),
      filters
        ? h(
            "p",
            { class: "faint text-sm" },
            "Filters inspect authored content only. Repeated ids and Choice keys use trimmed, case-sensitive identities. Instruction lines include empty lines; an empty instruction has zero lines. No model calls or saved changes.",
          )
        : null,
    ),
  );
}

function cleanupBuildQuestions(action) {
  if (buildRawText !== null)
    return toast("Apply the Raw JSON edits before using content cleanup or diagnostics.", "error");
  const replaceRows = (rows) => {
    const { collapsed, open } = buildEditState();
    rows.forEach((row, index) => {
      for (const set of [collapsed, open]) if (set?.has(W.questions[index])) set.add(row);
    });
    W.questions = rows;
  };
  try {
    if (action === "preview") {
      buildCleanupPreview = prepareBuildCleanup(
        W.questions,
        W.expect,
        visibleBuildQuestions(),
        buildQuestionView.cleanupAction || "ids",
      );
    } else if (action === "apply") {
      const result = applyBuildCleanup(W.questions, W.expect, buildCleanupPreview);
      replaceRows(result.rows);
      buildCleanupUndo = result.undo;
      buildCleanupPreview = null;
      markBuildEdited();
    } else if (action === "undo") {
      replaceRows(undoBuildCleanup(W.questions, W.expect, buildCleanupUndo));
      buildCleanupUndo = null;
      buildCleanupPreview = null;
      markBuildEdited();
    } else if (action === "download") {
      const shown = visibleBuildQuestions();
      if (!shown.length) return toast("No questions are shown.", "error");
      downloadText(
        "jev-question-diagnostics.json",
        `${JSON.stringify(buildDiagnosticsMetadata(shown), null, 2)}\n`,
        "application/json",
      );
      return;
    }
    render();
  } catch (e) {
    toast(e.message, "error");
  }
}

export function renderBuildContentTools(filters = true) {
  return renderBuildRefinements(h, {
    filters,
    view: buildQuestionView,
    refresh: refreshQuestionVisibility,
    preview: buildCleanupPreview,
    undo: buildCleanupUndo,
    onPreview: () => cleanupBuildQuestions("preview"),
    onApply: () => cleanupBuildQuestions("apply"),
    onUndo: () => cleanupBuildQuestions("undo"),
    onDownload: () => cleanupBuildQuestions("download"),
    onCancel: () => {
      buildCleanupPreview = null;
      render();
    },
  });
}
