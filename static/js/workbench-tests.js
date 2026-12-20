// Tests tab: saved requests, current-page selection, and results from user-triggered live runs.
import { api } from "./api.js";
import { inspect } from "./dialogs.js";
import { $, focusLost, h } from "./dom.js";
import { downloadText } from "./download.js";
import { ms, usd } from "./format.js";
import { callStats, icon, statusBadge } from "./icons.js";
import { copyText, toast } from "./toast.js";
import { confirmSavedSpend, estimateLine } from "./estimate.js";
import {
  visibleTests,
  selectedTestIds,
  selectVisibleTests,
  deselectVisibleTests,
  invertVisibleTests,
  testRunBody,
  testRunSnapshot,
  mergeTestResults,
  selectedTestSummary,
  testMetadataJson,
  testMetadataCsv,
  testStatusSummary,
  testObservedSummary,
  suiteInventoryText,
  suiteQuestionInventory,
  previewSuiteIds,
  applySuiteIds,
  firstVisibleSuiteIds,
} from "./test-selection.js";
import { W } from "./workbench-state.js";
import { handleTestError, render } from "./workbench.js";
import {
  testFilterDefaults,
  testView,
  reconcileTests,
  shownTests,
  unsuccessfulTestIds,
  testCountText,
  refreshTestVisibility,
  openItem,
} from "./workbench-tests-view.js";

// ---------- Tests ----------
export function renderTests() {
  reconcileTests();
  const why = h(
    "div",
    { class: "panel" },
    h("div", { class: "panel-head" }, h("h2", {}, "Why tests for a model?")),
    h(
      "div",
      { class: "panel-body stack text-sm" },
      [
        "Question wording is code. When you reword an instruction, add an option, or move to a new model version (aliases like jev-latest move), run the suite and see what changed.",
        "Expectations are ranges on probabilities, not exact numbers, because calibrated models are allowed to be a little different run to run.",
        "Each test is one JSON file with the request and the expectations, so you can also load them in CI with the Python SDK.",
      ].map((text) => h("p", { class: "muted measure" }, text)),
    ),
  );
  if (!W.items.length)
    return h(
      "div",
      { class: "grid" },
      h(
        "div",
        { class: "panel tests" },
        h("div", { class: "panel-head" }, h("h2", {}, "Saved tests")),
        h(
          "div",
          { class: "empty stack gap-3" },
          h(
            "p",
            {},
            "No saved tests yet. Run something in Build, then “Save as test”. Files land in data/workbench/ so they can be committed alongside your code.",
          ),
          h("div", {}, h("a", { class: "btn primary", href: "#build" }, "Go to Build")),
        ),
      ),
      why,
    );

  const res = W.runResults;
  const busy = testView.busy;
  const visible = shownTests();
  const shown = new Set(visible.map((item) => item.id));
  const selected = new Set(testView.selected);
  const selectedItems = W.items.filter((item) => selected.has(item.id));
  // Handlers read the list again: typing in a filter changes it without a redraw.
  const selectedNow = () => W.items.filter((item) => testView.selected.includes(item.id));
  function changeSelection(ids) {
    const next = selectedTestIds(W.items, ids);
    if (next.length === selected.size && next.every((id) => selected.has(id))) return;
    testView.previousSelection = [...testView.selected];
    testView.selected = next;
    render();
  }
  const action = (label, onclick, disabled, attrs) =>
    h("button", { class: "btn sm", disabled, onclick, ...attrs }, label);
  const note = (text, attrs) => h("p", { class: "faint text-sm", ...attrs }, text);
  const disclosure = (key, label, ...children) =>
    h(
      "details",
      {
        class: "more",
        open: testView[key],
        ontoggle: (event) => {
          testView[key] = event.target.open;
        },
      },
      h("summary", { "data-key": `saved-test-${key}` }, label),
      h("div", { class: "stack gap-3" }, children),
    );
  const field = (label, control) => h("label", { class: "field" }, label, control);
  const filter = (label, key, options) =>
    field(
      label,
      h(
        "select",
        {
          class: "input sm",
          id: `saved-test-filter-${key}`,
          "aria-label": label,
          onchange: (event) => {
            testView[key] = event.target.value;
            render();
            event.target.ownerDocument?.getElementById(`saved-test-filter-${key}`)?.focus();
          },
        },
        options.map(([value, text]) => h("option", { value, selected: testView[key] === value }, text)),
      ),
    );
  // Typing filters in place: the panel is not rebuilt, so the field keeps its focus and cursor.
  const typed = (id, key, label, name, attrs) =>
    field(
      label,
      h("input", {
        id: `saved-test-${id}`,
        class: "input sm",
        value: testView[key],
        "aria-label": name,
        oninput: (event) => {
          testView[key] = event.target.value;
          refreshTestVisibility();
        },
        ...attrs,
      }),
    );
  const searchFilter = (id, key, label, name = label) => typed(id, key, label, name, { type: "search" });
  const numberFilter = ([label, key]) =>
    typed(`number-${key}`, key, label, label, {
      type: "number",
      min: 0,
      step: /Cost|Latency/.test(key) ? "any" : 1,
    });
  const byId = new Map((res?.runs || []).map((run) => [run.id, run]));
  const failed = unsuccessfulTestIds();
  const unrun = W.items.filter((item) => !byId.has(item.id)).map((item) => item.id);
  const summary = selectedTestSummary(W.items, testView.selected);
  const visibleSummary = selectedTestSummary(W.items, [...shown]);
  const selectedObserved = testObservedSummary(selectedItems, res);
  const ordered = visibleTests(W.items, res, { sort: testView.sort });

  const filters = disclosure(
    "filtersOpen",
    "Filters and sorting",
    h(
      "div",
      { class: "tool-fields" },
      filter("Sort tests", "sort", [
        ["saved", "Saved order"],
        ["name", "Name A–Z"],
        ["name-desc", "Name Z–A"],
        ["id", "ID A–Z"],
        ["id-desc", "ID Z–A"],
        ["problems", "Problems first"],
        ["slowest", "Slowest observed call"],
        ["fastest", "Fastest observed call"],
        ["costliest", "Costliest observed call"],
        ["cheapest", "Cheapest observed call"],
        ["questions", "Most questions"],
        ["fewest-questions", "Fewest questions"],
        ["expectations", "Most expectations"],
        ["fewest-expectations", "Fewest expectations"],
        ["most-uncovered", "Most uncovered questions"],
        ["fewest-uncovered", "Fewest uncovered questions"],
        ["images", "Most pictures"],
        ["fewest-images", "Fewest pictures"],
        ["input-largest", "Largest state inputs"],
        ["input-smallest", "Smallest state inputs"],
        ["longest-instructions", "Longest authored instructions"],
        ["shortest-instructions", "Shortest authored instructions"],
        ["most-options", "Most Choice options"],
        ["fewest-options", "Fewest Choice options"],
        ["most-criteria", "Most criteria"],
        ["fewest-criteria", "Fewest criteria"],
        ["longest-criteria", "Longest authored criteria"],
        ["shortest-criteria", "Shortest authored criteria"],
        ["most-score-levels", "Most Score levels"],
        ["fewest-score-levels", "Fewest Score levels"],
        ["most-orphans", "Most orphan expectations"],
        ["fewest-orphans", "Fewest orphan expectations"],
      ]),
      filter("Test status", "status", [
        ["all", "All statuses"],
        ["pass", "Passed"],
        ["fail", "Failed expectations"],
        ["error", "Errors"],
        ["not-run", "Not run"],
      ]),
      filter("Test selection", "selection", [
        ["all", "All tests"],
        ["selected", "Selected tests"],
        ["unselected", "Unselected tests"],
      ]),
      filter("Search test field", "searchField", [
        ["all", "Name, ID and notes"],
        ["name", "Name only"],
        ["id", "ID only"],
        ["notes", "Notes only"],
      ]),
      searchFilter("exclude", "exclude", "Exclude matching tests", "Exclude saved tests"),
      searchFilter("id-prefix", "idPrefix", "Test ID starts with", "Test ID prefix"),
      searchFilter("question-id", "questionId", "Find a question ID", "Test question ID"),
      filter("Test question type", "type", [
        ["all", "All types"],
        ["noul", "Yes / no"],
        ["choice", "Choice"],
        ["score", "Score"],
        ["box", "Box"],
      ]),
      filter("Exclude question type", "excludeType", [
        ["all", "No type exclusion"],
        ["noul", "Exclude yes / no"],
        ["choice", "Exclude Choice"],
        ["score", "Exclude Score"],
        ["box", "Exclude Box"],
      ]),
      filter("Test type mix", "typeMix", [
        ["all", "Any type mix"],
        ["mixed", "Mixed question types"],
        ["single", "At most one question type"],
      ]),
      filter("Test expectations", "expectations", [
        ["all", "Any expectations"],
        ["with", "With expectations"],
        ["without", "Without expectations"],
      ]),
      filter("Test expectation coverage", "coverage", [
        ["all", "Any coverage"],
        ["full", "Every question has expectations"],
        ["partial", "Some questions have expectations"],
        ["none", "No questions have expectations"],
      ]),
      filter("Test pictures", "images", [
        ["all", "Any pictures"],
        ["with", "With pictures"],
        ["without", "Without pictures"],
      ]),
      filter("Test input shape", "stateType", [
        ["all", "Any input shape"],
        ["text", "Plain text"],
        ["object", "JSON object"],
        ["array", "JSON array"],
        ["scalar", "JSON number, boolean, or null"],
      ]),
      filter("Test notes", "notes", [
        ["all", "Any notes"],
        ["with", "With notes"],
        ["without", "Without notes"],
      ]),
      [
        ["Minimum state bytes", "minStateBytes"],
        ["Maximum state bytes", "maxStateBytes"],
        ["Minimum test questions", "minQuestions"],
        ["Maximum test questions", "maxQuestions"],
        ["Minimum test expectations", "minExpectations"],
        ["Maximum test expectations", "maxExpectations"],
        ["Minimum test pictures", "minImages"],
        ["Maximum test pictures", "maxImages"],
      ].map(numberFilter),
    ),
    note(
      "State sizes count UTF-8 bytes of text or serialized JSON, excluding pictures. They are not token or spend estimates.",
    ),
    h(
      "div",
      {},
      action("Reset test filters", () => {
        Object.assign(testView, testFilterDefaults());
        W.testSearch = "";
        render();
      }),
    ),
    disclosure(
      "advanced",
      "Advanced suite triage",
      note(
        "Authored counts describe the saved requests. Measurement filters use the latest current session call only; unknown values never satisfy a numeric bound.",
      ),
      h(
        "div",
        { class: "tool-fields" },
        searchFilter("text-namePrefix", "namePrefix", "Test name starts with"),
        searchFilter("text-idSuffix", "idSuffix", "Test ID ends with"),
        filter("Question ID matching", "questionMatch", [
          ["contains", "Contains text"],
          ["exact", "Exact ID"],
        ]),
        filter("Latency measurement", "latency", [
          ["all", "Any latency"],
          ["with", "Measured latency"],
          ["without", "Unknown latency"],
        ]),
        filter("Spend measurement", "cost", [
          ["all", "Any spend"],
          ["with", "Measured spend"],
          ["without", "Unknown spend"],
        ]),
        [
          ["Minimum uncovered questions", "minUncovered"],
          ["Maximum uncovered questions", "maxUncovered"],
          ["Minimum Choice options", "minOptions"],
          ["Maximum Choice options", "maxOptions"],
          ["Minimum instruction characters", "minInstructions"],
          ["Maximum instruction characters", "maxInstructions"],
          ["Minimum observed latency ms", "minLatency"],
          ["Maximum observed latency ms", "maxLatency"],
          ["Minimum observed spend USD", "minCost"],
          ["Maximum observed spend USD", "maxCost"],
        ].map(numberFilter),
      ),
    ),
  );

  const selection = disclosure(
    "toolsOpen",
    "Selection and export",
    h(
      "div",
      { class: "cluster" },
      action(
        "Select visible",
        () => changeSelection(selectVisibleTests(W.items, testView.selected, shownTests())),
        busy || !shown.size,
        { id: "saved-test-select-visible" },
      ),
      action(
        "Deselect visible",
        () => changeSelection(deselectVisibleTests(W.items, testView.selected, shownTests())),
        busy || !shown.size,
        { id: "saved-test-deselect-visible" },
      ),
      action(
        "Invert visible selection",
        () => changeSelection(invertVisibleTests(W.items, testView.selected, shownTests())),
        busy || !shown.size,
        { id: "saved-test-invert-visible" },
      ),
      action(
        "Undo selection change",
        () => {
          testView.selected = selectedTestIds(W.items, testView.previousSelection || []);
          testView.previousSelection = null;
          render();
        },
        busy || testView.previousSelection === null,
      ),
    ),
    h(
      "div",
      { class: "cluster" },
      action(
        "Copy visible test IDs",
        () =>
          copyText(
            shownTests()
              .map((item) => item.id)
              .join("\n"),
          ),
        !shown.size,
        { id: "saved-test-copy-ids" },
      ),
      action("Download visible metadata JSON", () => downloadTestMetadata(shownTests(), "json"), !shown.size, {
        id: "saved-test-export-metadata",
      }),
      action("Download visible metadata CSV", () => downloadTestMetadata(shownTests(), "csv"), !shown.size, {
        id: "saved-test-export-csv",
      }),
    ),
    h(
      "div",
      { class: "cluster" },
      action(
        "Copy selected test IDs",
        () => copyText(selectedTestIds(W.items, testView.selected).join("\n")),
        !selected.size,
      ),
      action("Download selected metadata JSON", () => downloadTestMetadata(selectedNow(), "json"), !selected.size),
      action("Download selected metadata CSV", () => downloadTestMetadata(selectedNow(), "csv"), !selected.size),
    ),
    note(
      `Visible requests: ${visibleSummary.tests} tests · ${visibleSummary.questions} questions · ${visibleSummary.expectations} expectations · ${visibleSummary.images} pictures. Input counts only.`,
      { id: "saved-test-visible-summary" },
    ),
    note(testStatusSummary(visible, W.runResults), { id: "saved-test-visible-statuses", "aria-live": "polite" }),
    note(
      `Selected requests: ${summary.tests} tests · ${summary.questions} questions · ${summary.expectations} expectations · ${summary.images} pictures. Counts describe saved inputs, not spend.`,
    ),
    note(
      `Selected latest calls: ${selectedObserved.costCount}/${selectedObserved.tests} with measured spend (sum ${usd(selectedObserved.costTotal)}); ${selectedObserved.latencyCount}/${selectedObserved.tests} with measured latency (sum ${ms(selectedObserved.latencyTotal)}). Excludes previous rerun attempts; not wall time or a spend estimate.`,
      { "aria-live": "polite" },
    ),
  );

  const planning = disclosure(
    "planning",
    "Suite planning and schema inventory",
    note(
      "Authored criteria count entries across question types; text sizes count Unicode characters in descriptions. Orphan expectations reference removed questions. These diagnostics make no model calls or saved changes.",
    ),
    h(
      "div",
      { class: "tool-fields" },
      filter("Orphan expectations", "orphanExpectations", [
        ["all", "Any orphan count"],
        ["with", "With orphan expectations"],
        ["without", "Without orphan expectations"],
      ]),
      [
        ["Minimum criteria", "minCriteria"],
        ["Maximum criteria", "maxCriteria"],
        ["Minimum criterion characters", "minCriteriaCharacters"],
        ["Maximum criterion characters", "maxCriteriaCharacters"],
        ["Minimum Score levels", "minScoreLevels"],
        ["Maximum Score levels", "maxScoreLevels"],
        ["Minimum orphan expectations", "minOrphanExpectations"],
        ["Maximum orphan expectations", "maxOrphanExpectations"],
      ].map(numberFilter),
    ),
    note(`Visible schema: ${suiteInventoryText(visible)}`, {
      id: "saved-test-visible-inventory",
      "aria-live": "polite",
    }),
    note(`Selected schema: ${suiteInventoryText(selectedItems)}`),
    h(
      "div",
      { class: "cluster" },
      [
        ["visible", "Download visible question inventory", shownTests, shown.size],
        ["selected", "Download selected question inventory", selectedNow, selected.size],
      ].map(([scope, label, items, size]) =>
        action(
          label,
          () => {
            const content = JSON.stringify(suiteQuestionInventory(items()), null, 2);
            downloadText(`jev-${scope}-question-inventory.json`, content, "application/json");
          },
          !size,
          { id: `saved-test-${scope}-inventory-download` },
        ),
      ),
    ),
    note(
      "Question inventories contain IDs, types and occurrence/expectation counts only. No instructions, labels, state, answers or measurement data.",
    ),
    field(
      "Saved test IDs, one per line",
      h("textarea", {
        id: "saved-test-pasted-ids",
        class: "input",
        rows: 4,
        value: testView.pastedIds,
        "aria-label": "Saved test IDs to select",
        oninput: (event) => {
          testView.pastedIds = event.target.value;
          testView.pastedPreview = null;
          for (const id of ["saved-test-paste-add", "saved-test-paste-remove"]) {
            const button = $(`#${id}`);
            if (button) button.disabled = true;
          }
          const status = $("#saved-test-paste-preview");
          if (status) status.textContent = "IDs changed. Preview again before changing selection.";
        },
      }),
    ),
    h(
      "div",
      { class: "cluster" },
      action(
        "Preview pasted IDs",
        () => {
          testView.pastedPreview = previewSuiteIds(W.items, testView.pastedIds);
          render();
        },
        busy,
      ),
      [
        ["add", "Add pasted IDs to selection"],
        ["remove", "Remove pasted IDs from selection"],
      ].map(([mode, label]) =>
        action(
          label,
          () => {
            if (testView.busy) return;
            const current = previewSuiteIds(W.items, testView.pastedIds);
            if (JSON.stringify(current) !== JSON.stringify(testView.pastedPreview)) {
              testView.pastedPreview = null;
              render();
              return;
            }
            changeSelection(applySuiteIds(W.items, testView.selected, current, mode));
          },
          busy || !testView.pastedPreview?.matched.length,
          { id: `saved-test-paste-${mode}` },
        ),
      ),
    ),
    note(
      testView.pastedPreview
        ? `${testView.pastedPreview.matched.length} saved IDs matched; ${testView.pastedPreview.unknown.length} unknown IDs ignored. Add or Remove changes selection only.`
        : "Preview IDs before changing selection. Matching is exact and case-sensitive; duplicates are ignored.",
      { id: "saved-test-paste-preview", "aria-live": "polite" },
    ),
    h(
      "div",
      { class: "tool-row" },
      field(
        "Visible selection limit",
        h("input", {
          id: "saved-test-visible-limit",
          class: "input sm",
          type: "number",
          min: 1,
          step: 1,
          "aria-label": "Visible selection limit",
          value: testView.firstCount,
          oninput: (event) => {
            testView.firstCount = event.target.value;
            refreshTestVisibility();
          },
        }),
      ),
      action(
        "Add first N visible to selection",
        () => {
          if (testView.busy) return;
          const next = firstVisibleSuiteIds(W.items, testView.selected, shownTests(), testView.firstCount);
          if (!next) return;
          changeSelection(next);
        },
        busy || !shown.size || !firstVisibleSuiteIds(W.items, testView.selected, visible, testView.firstCount),
        { id: "saved-test-first-visible" },
      ),
    ),
  );

  const testRow = (it) => {
    const r = byId.get(it.id);
    const pictures = Object.keys(it.images || {}).length;
    return h(
      "div",
      { class: "item saved-test-item", "data-test-id": it.id, hidden: !shown.has(it.id) },
      h("input", {
        type: "checkbox",
        checked: selected.has(it.id),
        disabled: busy,
        id: `saved-test-checkbox-${it.id}`,
        "aria-label": `Select test ${it.name || it.id}`,
        onchange: (event) => {
          const index = shownTests().findIndex((item) => item.id === it.id);
          changeSelection(
            event.target.checked ? [...testView.selected, it.id] : testView.selected.filter((id) => id !== it.id),
          );
          const remaining = shownTests();
          const next = remaining.find((item) => item.id === it.id) || remaining[Math.min(index, remaining.length - 1)];
          const target = next
            ? `saved-test-checkbox-${next.id}`
            : testView.filtersOpen
              ? "saved-test-filter-selection"
              : "saved-test-search";
          event.target.ownerDocument.getElementById(target)?.focus();
        },
      }),
      h(
        "div",
        { class: "stack gap-1" },
        h(
          "div",
          { class: "cluster" },
          r ? (r.error ? h("span", { class: "badge critical" }, "error") : statusBadge(r.ok ? "pass" : "fail")) : null,
          h("b", {}, it.name),
          h("code", { class: "faint" }, it.id),
          h(
            "span",
            { class: "faint text-xs" },
            `${Object.keys(it.questions).length} questions · ${Object.keys(it.expect || {}).length} expectations` +
              (pictures ? ` · ${pictures} image${pictures > 1 ? "s" : ""}` : ""),
          ),
        ),
        it.notes ? h("p", { class: "muted text-sm" }, it.notes) : null,
        r?.error ? h("div", { class: "checks text-critical", role: "alert" }, r.error) : null,
        testView.details && r && !r.error
          ? h(
              "div",
              { class: "checks cluster gap-3" },
              Object.entries(r.results).map(([qid, q]) =>
                h(
                  "span",
                  { class: q.ok === false ? "text-critical" : q.ok ? "text-good" : "faint" },
                  `${qid}: ${q.checks.join(", ")}`,
                ),
              ),
            )
          : null,
        testView.details && r?.meta ? callStats(r.meta, () => inspect(r.trace, `Test · ${it.name}`)) : null,
      ),
      h(
        "div",
        { class: "cluster gap-1" },
        action("Open", () => openItem(it), false, { "aria-label": `Open ${it.name || it.id} in Build` }),
        action(icon("play"), ({ currentTarget }) => runTests([it.id], false, currentTarget), busy, {
          id: `saved-test-run-${it.id}`,
          class: "btn sm ghost",
          "aria-label": `Run test ${it.name || it.id}`,
        }),
        action(icon("trash"), () => deleteTest(it), busy, {
          class: "btn sm ghost danger",
          "aria-label": `Delete test ${it.name || it.id}`,
        }),
      ),
    );
  };

  return h(
    "div",
    { class: "grid" },
    h(
      "div",
      { class: "panel tests", "aria-busy": String(busy) },
      h(
        "div",
        { class: "panel-head" },
        h("h2", {}, "Saved tests · data/workbench/"),
        h("div", { class: "spacer" }),
        res
          ? h(
              "div",
              { class: "stat-row" },
              h(
                "span",
                { class: `badge ${res.failed || res.errors ? "critical" : "good"}` },
                `${res.passed} passed · ${res.failed} failed · ${res.errors} errors · ${res.unrun} not run`,
              ),
              h("span", { class: "stat" }, "session wall total", h("b", {}, ms(res.wall_ms))),
              h("span", { class: "stat" }, "session spend", h("b", {}, usd(res.cost_usd))),
            )
          : null,
      ),
      h(
        "div",
        { class: "panel-body stack gap-3" },
        h(
          "div",
          { class: "cluster" },
          h(
            "button",
            { class: "btn primary", disabled: busy, onclick: () => runTests() },
            icon("play"),
            `Run all ${W.items.length} tests`,
          ),
          estimateLine(h, api, "items", () => testRunBody(W.items)),
        ),
        res
          ? h(
              "div",
              { class: "cluster" },
              action(
                `Rerun ${failed.length} failed / errors`,
                () => runTests(unsuccessfulTestIds()),
                busy || !failed.length,
              ),
              action(`Run ${unrun.length} not run`, () => runTests(unrun), busy || !unrun.length),
              action(
                "Clear session results",
                () => {
                  W.runResults = null;
                  render();
                },
                busy,
                { class: "btn sm ghost" },
              ),
            )
          : null,
        busy ? h("p", { class: "muted text-sm", role: "status" }, "Checking spend or running saved tests…") : null,
        res
          ? h(
              "p",
              { class: "faint text-xs" },
              `Latest result per test from this page session. ${res.batches} paid batch${res.batches === 1 ? "" : "es"}; last batch: ${res.last_count} tests. Spend and wall time include every completed batch, including reruns.`,
            )
          : null,
        h("input", {
          id: "saved-test-search",
          class: "input",
          type: "search",
          value: W.testSearch || "",
          placeholder: "Search saved tests",
          "aria-label": "Search saved tests",
          oninput: (event) => {
            W.testSearch = event.target.value;
            refreshTestVisibility();
          },
        }),
        h("div", {}, filters, selection, planning),
        selected.size
          ? h(
              "div",
              { class: "cluster" },
              action(`Run selected (${selected.size})`, () => runTests(testView.selected, true), busy),
              action("Clear selection", () => changeSelection([]), busy, { class: "btn sm ghost" }),
              estimateLine(h, api, "items", () => testRunBody(W.items, testView.selected)),
            )
          : null,
        h(
          "div",
          { class: "cluster faint text-sm" },
          h("span", { id: "saved-test-count", "aria-live": "polite" }, testCountText()),
          res
            ? h(
                "label",
                {},
                h("input", {
                  id: "saved-test-show-details",
                  type: "checkbox",
                  checked: testView.details,
                  onchange: (event) => {
                    testView.details = event.target.checked;
                    render();
                  },
                }),
                " Show result checks and call details",
              )
            : null,
        ),
      ),
      h(
        "div",
        { id: "saved-test-results" },
        h(
          "div",
          { class: "empty", id: "saved-test-no-match", hidden: shown.size > 0 },
          "No saved tests match these filters. Your selection is kept.",
        ),
        ordered.map(testRow),
      ),
    ),
    why,
  );
}

function downloadTestMetadata(items, format) {
  const content = format === "csv" ? testMetadataCsv(items, W.runResults) : testMetadataJson(items, W.runResults);
  downloadText(`jev-test-metadata.${format}`, content, format === "csv" ? "text/csv" : "application/json");
}

async function runTests(ids = null, fromSelection = false, opener = null) {
  if (testView.busy) return;
  reconcileTests();
  const body = testRunBody(W.items, ids);
  if (!body) return;
  const snapshot = testRunSnapshot(W.items, body);
  const requestedItems = JSON.parse(JSON.stringify(W.items.filter((item) => body.ids.includes(item.id))));
  const doc = opener?.ownerDocument;
  const restoreId = opener && doc.activeElement === opener ? opener.id : null;
  testView.busy = true;
  render();
  try {
    const revision = await confirmSavedSpend(api, "items", body);
    if (!revision) return;
    const now = testRunBody(W.items, fromSelection ? testView.selected : ids);
    if (testRunSnapshot(W.items, now) !== snapshot) {
      toast(
        "The saved tests or selection changed during the spend preview. Run again to preview the current selection.",
        "error",
      );
      return;
    }
    const batch = await api("/api/workbench/items/run", { ...body, preview_revision: revision });
    W.runResults = mergeTestResults(W.runResults, batch, W.items, requestedItems);
  } catch (e) {
    await handleTestError(e, "run");
  } finally {
    const active = doc?.activeElement;
    // A redraw that removed the focused control leaves focus on <body> or its container (mount() in dom.js).
    const focusId = doc && focusLost() ? restoreId : active?.closest("#view") ? active.id : null;
    const selection =
      typeof active?.selectionStart === "number"
        ? [active.selectionStart, active.selectionEnd, active.selectionDirection]
        : null;
    testView.busy = false;
    render();
    const target = focusId && W.tab === "tests" ? doc.getElementById(focusId) : null;
    target?.focus();
    if (selection) target?.setSelectionRange(...selection);
  }
}

async function deleteTest({ id, revision }) {
  if (testView.busy || !confirm(`Delete test “${id}”?`)) return;
  testView.busy = true;
  render();
  try {
    await api("/api/workbench/items/delete", { id, expected_revision: revision ?? null });
    // Clean up immediately even if the subsequent list refresh fails.
    W.items = W.items.filter((item) => item.id !== id);
    reconcileTests();
    W.items = (await api("/api/workbench/items")).items;
    reconcileTests();
  } catch (e) {
    await handleTestError(e, "delete");
  } finally {
    testView.busy = false;
    render();
  }
}
