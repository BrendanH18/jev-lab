// Navigation only: the guide never runs a request or changes the working data.
export function workflowSteps(snapshot = {}) {
  const {
    reviewsHandoff = false,
    questionCount = 0,
    rowCount = 0,
    currentRun = false,
    healthCurrent = false,
    gateableCount = 0,
    hasSavedCheck = false,
  } = snapshot;
  const canRun = questionCount > 0 && rowCount > 0;
  const canTune = currentRun && gateableCount > 0;
  return [
    {
      id: "questions",
      title: "Define typed questions",
      tab: "build",
      target: "#view",
      action: "Open Build",
      status: questionCount ? "Questions selected" : "Start here",
      enabled: true,
      detail:
        "Bring a request over from Reviews using Inspect JSON → Open in Workbench, or define your own questions in Build.",
    },
    {
      id: "rows",
      title: "Add representative inputs",
      tab: "bulk",
      target: "#bulk-rows",
      action: "Open rows",
      status: rowCount ? "Rows in editor" : "Add inputs",
      enabled: true,
      detail: reviewsHandoff
        ? "In Rows, choose Load labeled review rows to add four examples and select Current Build questions."
        : "To try Bulk with labeled data, load the sample rows and select Sample: support triage. For your own questions, paste matching inputs, import CSV, or load a dataset.",
    },
    {
      id: "labels",
      title: "Inspect and label the data",
      tab: "bulk",
      target: "#dataset-health",
      action: "Inspect data",
      status: healthCurrent ? "Current health report available" : "Inspect before spending",
      enabled: canRun,
      detail:
        "Check dataset health, then use Label before running to fill missing human labels. Apply drafts and save the dataset explicitly.",
    },
    {
      id: "run",
      title: "Run the selected questions",
      tab: "bulk",
      target: "#bulk-run",
      action: "Go to Run",
      status: currentRun ? "Current run available" : "Live call required",
      enabled: canRun,
      detail: "Press Run when ready. Each row makes a paid live request; opening this step does not start it.",
    },
    {
      id: "policy",
      title: "Tune a policy and save a check",
      tab: "bulk",
      target: "#policy",
      action: "Open Policy",
      status: canTune ? "Policy available" : "Needs a current run with a gateable question",
      enabled: canTune,
      detail:
        "Use your labeled results to choose thresholds and review trade-offs. Save the dataset and a check with the targets you require.",
    },
    {
      id: "review",
      title: "Export a gate and rerun a check",
      tab: "bulk",
      target: "#datasets",
      action: "Open saved datasets",
      status: hasSavedCheck ? "Saved check available" : "Save a check from Policy",
      enabled: true,
      detail:
        "Export a gate from Policy or a saved check. In Datasets, choose Run check to rerun it against its saved targets.",
    },
  ];
}

// extra: an optional node shown at the end of the guide's body.
export function renderWorkbenchGuide(
  h,
  snapshot,
  onNavigate,
  { open = false, onToggle = () => {}, extra = null } = {},
) {
  return h(
    "details",
    { class: "panel", open, ontoggle: (event) => onToggle(event.target.open) },
    h("summary", { class: "panel-head" }, "Workbench guide · from questions to a saved check"),
    h(
      "div",
      { class: "panel-body grid", style: { gap: "12px" } },
      h(
        "p",
        { class: "muted" },
        "Follow the steps you need. These shortcuts only navigate; you choose when to run, apply labels, or save. Status describes the current workspace, not accuracy or a passing check.",
      ),
      h(
        "ol",
        { class: "grid", style: { gap: "12px", paddingLeft: "22px", margin: "0" } },
        workflowSteps(snapshot).map((step) =>
          h(
            "li",
            {},
            h("b", {}, step.title),
            h("span", { class: "faint" }, ` · ${step.status}`),
            h("p", { class: "muted" }, step.detail),
            h(
              "button",
              {
                class: "btn sm",
                disabled: !step.enabled,
                onclick: () => {
                  if (step.enabled) onNavigate(step.tab, step.target);
                },
              },
              step.action,
            ),
          ),
        ),
      ),
      extra,
    ),
  );
}

// The tab a key press on the tab bar moves to (WAI-ARIA tabs pattern): ArrowRight and ArrowLeft move to the next
// and previous tab and wrap around, Home and End go to the first and last. Any other key, or no tabs, gives null.
// ids: the tab ids in order; current: the open tab (an unknown one counts as before the first).
export function tabForKey(ids, current, key) {
  if (!Array.isArray(ids) || !ids.length) return null;
  const at = ids.indexOf(current);
  if (key === "Home") return ids[0];
  if (key === "End") return ids[ids.length - 1];
  if (key === "ArrowRight") return ids[(at + 1) % ids.length];
  if (key === "ArrowLeft") return ids[at <= 0 ? ids.length - 1 : at - 1];
  return null;
}

const UNSAVED_AREAS = {
  build: "Build request",
  bulk: "Bulk rows or labels",
  labeling: "pre-run label drafts",
  review: "Review queue labels",
  drift: "new-traffic labels",
  datasetEdits: "dataset repairs",
  agreement: "second-labeling session",
};

const stepDone = (id, snapshot) =>
  ({
    questions: snapshot?.questionCount > 0,
    rows: snapshot?.rowCount > 0,
    labels: snapshot?.healthCurrent,
    run: snapshot?.currentRun,
    policy: snapshot?.hasSavedCheck,
  })[id] === true;

// Only navigation, guide visibility and draft flags are exposed to the palette.
export function workbenchCommands(tabs, source) {
  const ids = tabs.map(([id]) => id);
  const steps = () => workflowSteps(source.snapshot());
  const next = () => {
    const snapshot = source.snapshot();
    return workflowSteps(snapshot).find((step) => step.enabled && !stepDone(step.id, snapshot));
  };
  const goToStep = (step) => source.goToStep(step.tab, step.target);
  return [
    ...tabs.map(([id, label]) => ({
      id: `open_${id}`,
      group: "Workbench tabs",
      title: `Go to the ${label} tab`,
      when: () => source.tab() !== id,
      run: () => source.openTab(id),
    })),
    {
      id: "next_tab",
      group: "Workbench tabs",
      title: "Go to the tab on the right",
      keys: "Alt+PageDown",
      run: () => source.openTab(tabForKey(ids, source.tab(), "ArrowRight")),
    },
    {
      id: "tab_to_left",
      group: "Workbench tabs",
      title: "Go to the tab on the left",
      keys: "Alt+PageUp",
      run: () => source.openTab(tabForKey(ids, source.tab(), "ArrowLeft")),
    },
    {
      id: "back_tab",
      group: "Workbench tabs",
      title: "Go back to the previously open tab",
      when: () => Boolean(source.previousTab()),
      run: () => source.openTab(source.previousTab()),
    },
    {
      id: "focus_tabs",
      group: "Workbench tabs",
      title: "Move the keyboard focus to the tab bar",
      run: source.focusTabs,
    },
    {
      id: "toggle_guide",
      group: "Workbench guide",
      title: "Open or close the Workbench guide",
      run: source.toggleGuide,
    },
    {
      id: "next_step",
      group: "Workbench guide",
      title: "Go to the next guide step to do",
      when: () => Boolean(next()),
      run: () => {
        const step = next();
        if (!step) return;
        source.toast(`${step.title}: ${step.status}.`);
        goToStep(step);
      },
    },
    ...workflowSteps().map(({ id, title }) => ({
      id: `step_${id}`,
      group: "Workbench guide",
      title: `Guide: ${title[0].toLowerCase()}${title.slice(1)}`,
      when: () => steps().some((step) => step.id === id && step.enabled),
      run: () => {
        const step = steps().find((entry) => entry.id === id);
        if (step?.enabled) goToStep(step);
      },
    })),
    {
      id: "show_unsaved",
      group: "Workbench",
      title: "List unsaved work on this page",
      run: () => {
        const drafts = source.unsaved();
        const names = Object.keys(UNSAVED_AREAS)
          .filter((key) => drafts[key])
          .map((key) => UNSAVED_AREAS[key]);
        source.toast(names.length ? `Unsaved: ${names.join(", ")}.` : "Nothing on this page is unsaved.");
      },
    },
  ];
}

// Page tools export only the open tab, counts and flags, including when another panel supplies draft status.
export function workbenchSummary(tab, counts, snapshot, drafts) {
  const count = (value) => (Number.isInteger(value) && value >= 0 ? value : 0);
  const unsaved = Object.fromEntries(Object.keys(UNSAVED_AREAS).map((key) => [key, drafts[key] === true]));
  unsaved.any = Object.values(unsaved).some(Boolean);
  return {
    tab,
    counts: counts && {
      savedTests: counts.savedTests === null ? null : count(counts.savedTests),
      examples: count(counts.examples),
      datasets: count(counts.datasets),
      checks: count(counts.checks),
    },
    workspace: snapshot && {
      questionCount: count(snapshot.questionCount),
      rowCount: count(snapshot.rowCount),
      gateableCount: count(snapshot.gateableCount),
      currentRun: snapshot.currentRun === true,
      healthCurrent: snapshot.healthCurrent === true,
      hasSavedCheck: snapshot.hasSavedCheck === true,
    },
    unsaved,
  };
}

export function workbenchMetrics({ counts, workspace, unsaved }) {
  const whole = (value) => value?.toLocaleString("en-US") ?? "—";
  return [
    ["Questions selected for Bulk", whole(workspace?.questionCount), "The questions Bulk would ask now."],
    ["Rows in the Bulk editor", whole(workspace?.rowCount)],
    ["Questions a gate can use", whole(workspace?.gateableCount), "Choice, Noul and Score questions."],
    [
      "Guide steps available now",
      workspace ? whole(workflowSteps(workspace).filter((step) => step.enabled).length) : "—",
    ],
    [
      "Areas with unsaved work",
      counts ? whole(Object.keys(UNSAVED_AREAS).filter((key) => unsaved[key]).length) : "—",
      "Uses the same checks as the page's leave-page warning.",
    ],
    [
      "Saved datasets with a check",
      counts?.datasets ? `${((counts.checks / counts.datasets) * 100).toFixed(1)}%` : "—",
      counts?.datasets ? `${counts.checks} of ${counts.datasets}` : "",
    ],
  ];
}

export function workbenchChecklist(snapshot) {
  return [
    "# Workbench checklist",
    "",
    ...workflowSteps(snapshot).map(
      (step) =>
        `- [${stepDone(step.id, snapshot) ? "x" : " "}] ${step.title} — ${step.status}${step.enabled ? "" : " (not available yet)"}`,
    ),
    "",
  ].join("\n");
}
