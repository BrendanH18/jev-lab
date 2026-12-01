import assert from "node:assert/strict";
import { test } from "node:test";
import {
  renderWorkbenchGuide,
  tabForKey,
  workbenchChecklist,
  workbenchCommands,
  workbenchMetrics,
  workbenchSummary,
  workflowSteps,
} from "../../static/js/workbench-guide.js";

const h = (tag, attrs, ...children) => ({
  tag,
  attrs,
  children: children.flat(Infinity).filter((x) => x != null && x !== false),
});
const nodes = (node, tag) =>
  typeof node !== "object"
    ? []
    : [...(node.tag === tag ? [node] : []), ...node.children.flatMap((child) => nodes(child, tag))];
const step = (snapshot, id) => workflowSteps(snapshot).find((item) => item.id === id);

test("empty workspace still allows setup and existing saved-dataset navigation", () => {
  const available = workflowSteps()
    .filter((item) => item.enabled)
    .map((item) => item.id);
  assert.deepEqual(available, ["questions", "rows", "review"]);
  assert.equal(step({}, "run").status, "Live call required");
});

test("inspect and run need both rows and questions; policy also needs current gateable results", () => {
  for (const snapshot of [{ questionCount: 1 }, { rowCount: 2 }]) {
    assert.equal(step(snapshot, "labels").enabled, false);
    assert.equal(step(snapshot, "run").enabled, false);
  }
  const ready = { rowCount: 2, questionCount: 1, gateableCount: 1 };
  assert.equal(step(ready, "run").enabled, true);
  assert.equal(step(ready, "policy").enabled, false);
  assert.equal(step({ ...ready, currentRun: true }, "policy").enabled, true);
  assert.equal(step({ ...ready, currentRun: true, gateableCount: 0 }, "policy").enabled, false);
  assert.equal(step({ ...ready, healthCurrent: true }, "labels").status, "Current health report available");
  assert.equal(step({ hasSavedCheck: true }, "review").status, "Saved check available");
});

test("guide shortcuts only emit tab and target, preserve data, and retain disclosure preference", () => {
  const snapshot = Object.freeze({ rowCount: 2, questionCount: 1, currentRun: true, gateableCount: 1 });
  const calls = [];
  let open;
  const guide = renderWorkbenchGuide(h, snapshot, (...args) => calls.push(args), {
    open: true,
    onToggle: (value) => {
      open = value;
    },
  });
  assert.equal(guide.attrs.open, true);
  guide.attrs.ontoggle({ target: { open: false } });
  assert.equal(open, false);
  for (const button of nodes(guide, "button")) button.attrs.onclick();
  assert.deepEqual(calls, [
    ["build", "#view"],
    ["bulk", "#bulk-rows"],
    ["bulk", "#dataset-health"],
    ["bulk", "#bulk-run"],
    ["bulk", "#policy"],
    ["bulk", "#datasets"],
  ]);
  assert.equal(snapshot.currentRun, true);
});

test("disabled shortcuts cannot navigate even if their event handler is called", () => {
  const calls = [];
  const guide = renderWorkbenchGuide(h, {}, (...args) => calls.push(args));
  for (const button of nodes(guide, "button").filter((node) => node.attrs.disabled)) button.attrs.onclick();
  assert.deepEqual(calls, []);
});

const tabs = [
  ["build", "Build"],
  ["tests", "Tests"],
  ["bulk", "Bulk"],
  ["compare", "Compare"],
  ["examples", "Examples"],
  ["toolbox", "Toolbox"],
];

test("arrows move through tabs and wrap, Home and End jump, and unrelated keys do nothing", () => {
  const ids = tabs.map(([id]) => id);
  assert.equal(tabForKey(ids, "bulk", "ArrowRight"), "compare");
  assert.equal(tabForKey(ids, "bulk", "ArrowLeft"), "tests");
  assert.equal(tabForKey(ids, "toolbox", "ArrowRight"), "build");
  assert.equal(tabForKey(ids, "build", "ArrowLeft"), "toolbox");
  assert.equal(tabForKey(ids, "bulk", "Home"), "build");
  assert.equal(tabForKey(ids, "bulk", "End"), "toolbox");
  assert.equal(tabForKey(ids, "unknown", "ArrowRight"), "build");
  assert.equal(tabForKey(ids, "unknown", "ArrowLeft"), "toolbox");
  for (const key of ["Enter", " ", "ArrowDown", "Tab", "a"]) assert.equal(tabForKey(ids, "bulk", key), null);
  assert.equal(tabForKey([], "bulk", "Home"), null);
});

test("the guide can append Page tools after its steps", () => {
  const extra = h("details", {}, "Page tools");
  const guide = renderWorkbenchGuide(h, {}, () => {}, { extra });
  assert.equal(guide.children[1].children.at(-1), extra);
  assert.equal(renderWorkbenchGuide(h, {}, () => {}).children[1].children.length, 2);
});

test("shell commands navigate current and previous tabs, focus the tabs and use enabled guide steps", () => {
  let tab = "bulk";
  let previous = "build";
  let snapshot = { questionCount: 4, rowCount: 12 };
  const calls = [];
  const commands = workbenchCommands(tabs, {
    tab: () => tab,
    previousTab: () => previous,
    snapshot: () => snapshot,
    unsaved: () => ({ bulk: true, review: true, extra: true }),
    openTab: (id) => calls.push(["tab", id]),
    goToStep: (id, target) => calls.push(["step", id, target]),
    focusTabs: () => calls.push(["focus"]),
    toggleGuide: () => calls.push(["toggle"]),
    toast: (message) => calls.push(["toast", message]),
  });
  const get = (id) => commands.find((command) => command.id === id);
  assert.equal(get("open_bulk").when(), false);
  assert.equal(get("open_tests").when(), true);
  get("open_tests").run();
  assert.equal(get("next_tab").keys, "Alt+PageDown");
  get("next_tab").run();
  assert.equal(get("tab_to_left").keys, "Alt+PageUp");
  tab = "build";
  get("tab_to_left").run();
  get("back_tab").run();
  previous = null;
  assert.equal(get("back_tab").when(), false);
  get("focus_tabs").run();
  get("toggle_guide").run();
  get("next_step").run();
  assert.equal(get("step_policy").when(), false);
  get("step_policy").run();
  snapshot = { ...snapshot, currentRun: true, gateableCount: 4 };
  assert.equal(get("step_policy").when(), true);
  get("step_policy").run();
  get("show_unsaved").run();
  assert.deepEqual(calls, [
    ["tab", "tests"],
    ["tab", "compare"],
    ["tab", "toolbox"],
    ["tab", "build"],
    ["focus"],
    ["toggle"],
    ["toast", "Inspect and label the data: Inspect before spending."],
    ["step", "bulk", "#dataset-health"],
    ["step", "bulk", "#policy"],
    ["toast", "Unsaved: Bulk rows or labels, Review queue labels."],
  ]);
});

test("page tools report and export only workspace counts, tab names and flags", () => {
  const snapshot = {
    questionCount: 4,
    rowCount: 12,
    gateableCount: 4,
    currentRun: true,
    healthCurrent: false,
    hasSavedCheck: false,
    answers: { synthetic: "must not export" },
  };
  const summary = workbenchSummary(
    "bulk",
    { savedTests: 3, examples: 13, datasets: 2, checks: 1, input: "must not export" },
    snapshot,
    { bulk: true, labels: { synthetic: "must not export" } },
  );
  const { answers: _answers, ...workspace } = snapshot;
  assert.deepEqual(summary, {
    tab: "bulk",
    counts: { savedTests: 3, examples: 13, datasets: 2, checks: 1 },
    workspace,
    unsaved: {
      build: false,
      bulk: true,
      labeling: false,
      review: false,
      drift: false,
      datasetEdits: false,
      agreement: false,
      any: true,
    },
  });
  assert.deepEqual(
    workbenchMetrics(summary).map(([, value]) => value),
    ["4", "12", "4", "6", "1", "50.0%"],
  );
  assert.deepEqual(
    workbenchMetrics(workbenchSummary("toolbox", null, null, {})).map(([, value]) => value),
    ["—", "—", "—", "—", "—", "—"],
  );
  assert.equal(workbenchMetrics(workbenchSummary("bulk", { datasets: 0 }, {}, {})).at(-1)[1], "—");
  assert.equal(
    workbenchChecklist(snapshot),
    "# Workbench checklist\n\n" +
      "- [x] Define typed questions — Questions selected\n" +
      "- [x] Add representative inputs — Rows in editor\n" +
      "- [ ] Inspect and label the data — Inspect before spending\n" +
      "- [x] Run the selected questions — Current run available\n" +
      "- [ ] Tune a policy and save a check — Policy available\n" +
      "- [ ] Export a gate and rerun a check — Save a check from Policy\n",
  );
});
