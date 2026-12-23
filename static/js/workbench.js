// Workbench entry point: boots the page, switches tabs and renders the current one. The panels live in the
// workbench-*.js modules it imports; they share the page state through W (workbench-state.js) and call render()
// from here. Modules only declare functions and constants at load time, so their import cycles are safe.
import { api, handleError } from "./api.js";
import { commandAvailable, initChrome, registerCommands } from "./chrome.js";
import { $, debounce, h, mount, place, redraw } from "./dom.js";
import { downloadText } from "./download.js";
import { copyText, toast } from "./toast.js";
import { HANDOFF_HASH, readHandoff } from "./handoff.js";
import {
  renderWorkbenchGuide,
  tabForKey,
  workbenchChecklist,
  workbenchCommands,
  workbenchMetrics,
  workbenchSummary,
} from "./workbench-guide.js";
import { W } from "./workbench-state.js";
import { buildUnsaved, loadInto, renderBuild } from "./workbench-build.js";
import {
  rowsText,
  bulkUnsaved,
  countRows,
  bulkQuestions,
  healthContext,
  syncAttachedSets,
} from "./workbench-bulk-inputs.js";

const TABS = [
  ["build", "Build"],
  ["tests", "Tests"],
  ["bulk", "Bulk"],
  ["compare", "Compare"],
  ["examples", "Examples"],
  ["toolbox", "Toolbox"],
];
const BASIC_TABS = new Set(["build", "bulk"]);
const panelDefinitions = {
  bulk: {
    async load() {
      const { bulkPanel } = await import("./workbench-bulk.js");
      return bulkPanel();
    },
  },
  tests: {
    async load() {
      const { renderTests } = await import("./workbench-tests.js");
      return { render: renderTests };
    },
  },
  compare: {
    async load() {
      const { renderCompare, updateCompareView } = await import("./workbench-compare.js");
      return { render: renderCompare, update: updateCompareView };
    },
  },
  examples: {
    async load() {
      const { renderExamplesBrowser } = await import("./examples-browser.js");
      return {
        render: () =>
          renderExamplesBrowser(h, W.examples, (ex) =>
            loadInto(ex.state, ex.questions, { expect: ex.expect, example: ex.id, images: ex.images }),
          ),
      };
    },
  },
  toolbox: {
    async load() {
      const { renderToolbox, hasTool } = await import("./workbench-toolbox.js");
      return {
        render: () => renderToolbox({ key: hasTool(toolboxKey) ? toolboxKey : "", selectTool: selectToolboxTool }),
        update() {
          if (!toolboxFocus) return;
          toolboxFocus = false;
          if (hasTool(toolboxKey)) {
            const form = $("#toolbox-panel [data-toolbox-form]");
            (form?.querySelector("input, select, textarea") || form?.querySelector("button"))?.focus();
          } else {
            toolboxKey = "";
            toast("This tool is unavailable. Choose another tool from the Toolbox.");
          }
        },
      };
    },
  },
};
const deferredPanels = new Map(Object.entries(panelDefinitions));
const TOOL_HASH = "#toolbox/";
let toolboxKey = "";
let toolboxFocus = false;
let wbShellReady = false; // boot() has loaded the page's data
let wbShellRenderedTab = null; // the tab the last render showed
let wbShellPreviousTab = null; // the tab shown before that one
let pageToolsOpen = false;
let pageCommands = [];
let sectionTarget = null;

// ---------- boot ----------
async function boot() {
  initChrome();
  const [ex, sample, pics, sets] = await Promise.all([
    api("/api/workbench/examples"),
    api("/api/workbench/bulk/sample"),
    api("/api/images/samples"),
    api("/api/workbench/datasets"),
  ]);
  W.samples = pics.samples;
  W.maxImages = pics.limits.max_images;
  W.imageLimits = pics.limits;
  W.examples = ex.examples;
  W.bulk.rowsText = W.bulk.savedText = rowsText(sample.rows);
  W.bulk.datasets = sets.datasets;
  window.addEventListener("beforeunload", (e) => {
    if (Object.values(unsavedWorkbench()).some(Boolean)) {
      e.preventDefault();
      e.returnValue = "";
    }
  });
  W.bulk.sampleQuestions = sample.questions;
  W.compare.terse = sample.terse_questions;
  W.compare.variants[0].text = JSON.stringify(sample.questions, null, 2);
  W.compare.variants[1].text = JSON.stringify(sample.terse_questions, null, 2);
  $("#workbench-basic").addEventListener("click", () => setWorkbenchMode(false));
  $("#workbench-advanced").addEventListener("click", () => setWorkbenchMode(true));
  wbShellReady = true;
  pageCommands = workbenchCommands(TABS, {
    tab: () => W.tab,
    previousTab: () => wbShellPreviousTab,
    snapshot: guideSnapshot,
    unsaved: unsavedWorkbench,
    openTab: openWorkbenchTab,
    goToStep: navigateGuideStep,
    toggleGuide: () => {
      W.guideOpen = !W.guideOpen;
      renderGuide();
    },
    focusTabs: () => $("#tabs .tab.active")?.focus(),
    toast,
  });
  registerCommands("workbench", pageCommands);
  const first = W.examples[0];
  const handoffId = location.hash.startsWith(HANDOFF_HASH) ? location.hash.slice(HANDOFF_HASH.length) : null;
  if (handoffId !== null) history.replaceState(null, "", "#build");
  let handed = null;
  try {
    handed = readHandoff(localStorage, handoffId);
  } catch {
    /* site data blocked: reading localStorage itself throws */
  }
  if (handed) {
    loadInto(handed.state, handed.questions, {
      images: handed.images,
      handoff: { source: handed.source, model: handed.model },
    });
    return;
  }
  if (handoffId !== null) {
    toast("Could not load the demo request. Showing an example. Open the request again from the demo.", "error");
  }
  loadInto(first.state, first.questions, { expect: first.expect, example: first.id, images: first.images });
  applyWorkbenchHash();
}

// ---------- tabs and the page shell ----------
function setWorkbenchMode(advanced) {
  if (advanced === W.advanced) return;
  W.advanced = advanced;
  if (!advanced && !BASIC_TABS.has(W.tab)) {
    openWorkbenchTab("build");
    return;
  }
  render();
}

// Shows a tab exactly as a click on the tab bar does. Switching keeps every editor, queue and draft (they live in W).
function openWorkbenchTab(tab) {
  if (tab === "toolbox" && W.tab === tab && location.hash.startsWith(TOOL_HASH)) return;
  const key = tab === "toolbox" && toolboxKey;
  const hash = key ? `${TOOL_HASH}${key}` : `#${tab}`;
  if (location.hash !== hash) history.pushState(null, "", hash);
  W.tab = tab;
  render();
}

function selectToolboxTool(key) {
  toolboxKey = key;
  toolboxFocus = true;
  const hash = TOOL_HASH + key;
  if (location.hash !== hash) history.pushState(null, "", hash);
  renderView();
}

// What a guide step's button does: open its tab and scroll to its area. Navigation only.
export function navigateGuideStep(tab, target) {
  sectionTarget = { tab, target };
  openWorkbenchTab(tab);
}

function unsavedWorkbench() {
  return {
    build: buildUnsaved(),
    bulk: bulkUnsaved(),
    ...deferredPanels.get("bulk").content?.drafts(),
  };
}

// The guide's view of the workspace (static/js/workbench-guide.js workflowSteps).
function guideSnapshot() {
  const b = W.bulk;
  const questions = bulkQuestions() || {};
  return {
    reviewsHandoff: W.handoff?.source === "Reviews",
    questionCount: Object.keys(questions).length,
    rowCount: countRows(b.rowsText),
    currentRun: !!b.result && b.runText === b.rowsText && JSON.stringify(b.ranQuestions) === JSON.stringify(questions),
    healthCurrent: !!b.health.report && b.health.context === healthContext(),
    gateableCount: Object.values(questions).filter((q) => ["choice", "noul", "score"].includes(q.type)).length,
    hasSavedCheck: b.datasets.some((d) => d.check),
  };
}

function pageSummary() {
  return workbenchSummary(
    W.tab,
    {
      savedTests: W.items?.length ?? null,
      examples: W.examples.length,
      datasets: W.bulk.datasets.length,
      checks: W.bulk.datasets.filter((d) => d.check).length,
    },
    guideSnapshot(),
    unsavedWorkbench(),
  );
}

function pageToolsContent() {
  const metrics = workbenchMetrics(pageSummary());
  const files = [
    [
      "Guide checklist (Markdown)",
      "workbench-checklist.md",
      "text/markdown",
      () => workbenchChecklist(guideSnapshot()),
    ],
    [
      "Workspace summary (JSON)",
      "workbench-workspace.json",
      "application/json",
      () => JSON.stringify(pageSummary(), null, 2),
    ],
  ];
  return [
    h(
      "div",
      { class: "scroll" },
      h(
        "table",
        { class: "table" },
        h("thead", {}, h("tr", {}, h("th", {}, "Metric"), h("th", { class: "num" }, "Value"), h("th", {}, "Notes"))),
        h(
          "tbody",
          {},
          metrics.map(([label, value, detail]) =>
            h("tr", {}, h("td", {}, label), h("td", { class: "num" }, value), h("td", { class: "faint" }, detail)),
          ),
        ),
      ),
    ),
    h(
      "div",
      { class: "chips" },
      h(
        "button",
        {
          class: "btn sm ghost",
          onclick: () => copyText(metrics.map(([label, value]) => `${label}\t${value}`).join("\n")),
        },
        "Copy metrics",
      ),
    ),
    ...files.map(([label, filename, mime, build]) =>
      h(
        "div",
        { class: "chips" },
        h("span", {}, label),
        h(
          "button",
          {
            class: "btn sm ghost",
            "aria-label": `Download: ${label}`,
            onclick: () => downloadText(filename, build(), mime),
          },
          "Download",
        ),
      ),
    ),
    h(
      "details",
      { class: "more" },
      h("summary", {}, "Commands"),
      h(
        "div",
        { class: "chips" },
        pageCommands
          .filter(commandAvailable)
          .map((command) =>
            h(
              "button",
              { class: "btn sm ghost", onclick: () => command.run() },
              command.title,
              command.keys ? h("kbd", {}, command.keys) : null,
            ),
          ),
      ),
    ),
  ];
}

function renderPageTools() {
  const body = h("div", { class: "stack" });
  return h(
    "details",
    {
      class: "more",
      open: pageToolsOpen,
      ontoggle: (event) => {
        if (!event.target.isConnected) return;
        pageToolsOpen = event.target.open;
        if (pageToolsOpen) mount(body, pageToolsContent());
      },
    },
    h("summary", {}, "Page tools"),
    body,
  );
}

// ---------- parts out of view ----------
// The browser skips parts far from the window. One keeps the height it had when it last held as much, and is laid out
// in full once the page is still.
const partHeights = new Map(); // key -> content height
const partKeys = new WeakMap(); // part -> key
const changedParts = new Set();
let partSizes;
let partChanges;
let partsWidth;

// `key` names the part and what decides its height: by default its id and size, watched for changes.
export function skipOffscreen(part, key = null) {
  partSizes ||= new ResizeObserver((entries) => {
    if (partsWidth !== innerWidth) partHeights.clear();
    partsWidth = innerWidth;
    for (const { target, contentRect } of entries) {
      if (!target.isConnected) continue;
      const name = partKeys.get(target);
      if (!outOfView(target)) {
        partHeights.set(name, contentRect.height);
        holdPlace(target);
      } else if (!partHeights.has(name)) requestAnimationFrame(() => measurePart(target));
    }
  });
  if (partKeys.has(part)) return part;
  if (key === null) {
    partChanges ||= new MutationObserver((changes) =>
      new Set(changes.map(({ target }) => partOf(target))).forEach(partChanged),
    );
    partChanges.observe(part, { childList: true, subtree: true });
    partChanged(part);
  } else partKeys.set(part, key);
  measurePart(part);
  holdPlace(part);
  return part;
}

const outOfView = (part) =>
  part.classList.contains("skip-offscreen") &&
  part.firstElementChild?.checkVisibility?.({ contentVisibilityAuto: true }) === false;
const partOf = (node) => (!node || partKeys.has(node) ? node : partOf(node.parentElement));

function partChanged(part) {
  if (!part) return;
  const key = `${part.id} ${part.getElementsByTagName("*").length}`;
  if (partKeys.get(part) !== key) {
    partKeys.set(part, key);
    (partHeights.has(key) ? holdPlace : measurePart)(part);
  }
  changedParts.add(part);
  measureChanged();
}

const measureChanged = debounce(() => {
  changedParts.forEach(measurePart);
  changedParts.clear();
}, 150);

function holdPlace(part) {
  const height = partHeights.get(partKeys.get(part));
  if (height === undefined) return;
  part.classList.add("skip-offscreen");
  part.style.containIntrinsicHeight = `${height}px`;
}

// Observing a part again reports its height.
function measurePart(part) {
  if (outOfView(part)) part.classList.remove("skip-offscreen");
  partSizes.unobserve(part);
  partSizes.observe(part);
}

// ---------- render ----------
export function renderGuide() {
  mount(
    "#workbench-guide",
    renderWorkbenchGuide(h, guideSnapshot(), navigateGuideStep, {
      open: W.guideOpen,
      onToggle: (open) => {
        W.guideOpen = open;
      },
      extra: renderPageTools(),
    }),
  );
}

export function render() {
  // A shared link or an action that opens an advanced tab also reveals its tab.
  if (!BASIC_TABS.has(W.tab)) W.advanced = true;
  for (const [mode, selected] of [
    ["basic", !W.advanced],
    ["advanced", W.advanced],
  ]) {
    const button = $(`#workbench-${mode}`);
    button?.classList.toggle("active", selected);
    button?.setAttribute("aria-pressed", String(selected));
  }
  syncAttachedSets();
  if (wbShellRenderedTab !== null && wbShellRenderedTab !== W.tab) {
    wbShellPreviousTab = wbShellRenderedTab;
    if (wbShellRenderedTab === "tests") W.openingTest = null;
  }
  wbShellRenderedTab = W.tab;
  renderTabs();
  renderView();
  renderGuide();
}

function renderTabs() {
  // The tab bar follows the WAI-ARIA tabs pattern: one tab in the Tab order, arrow keys move and wrap, Home/End.
  const focused = document.activeElement;
  const focusedTab = $("#tabs").contains(focused) ? focused.id : null;
  const visibleTabs = W.advanced ? TABS : TABS.filter(([id]) => BASIC_TABS.has(id));
  const tabIds = visibleTabs.map(([k]) => k);
  mount(
    "#tabs",
    visibleTabs.map(([k, label]) =>
      h(
        "button",
        {
          class: `tab${W.tab === k ? " active" : ""}`,
          id: `tab-${k}`,
          role: "tab",
          "aria-selected": W.tab === k ? "true" : "false",
          "aria-controls": "view",
          tabindex: W.tab === k ? "0" : "-1",
          onclick: () => openWorkbenchTab(k),
          onkeydown: (event) => {
            const next = event.altKey || event.ctrlKey || event.metaKey ? null : tabForKey(tabIds, W.tab, event.key);
            if (!next) return;
            event.preventDefault();
            if (next !== W.tab) openWorkbenchTab(next);
            $(`#tab-${next}`)?.focus();
          },
        },
        label,
        k === "tests" && W.items?.length ? ` (${W.items.length})` : "",
      ),
    ),
  );
  if (focusedTab) $(`#${focusedTab}`)?.focus();
}

// Refresh only the catalog on a conflict. Build keeps the draft and the revision the user actually opened.
export async function handleTestError(error, action) {
  if (error.reason !== "saved_test_changed") return handleError(error);
  const previous = W.items;
  let items;
  try {
    items = (await api("/api/workbench/items")).items;
  } catch {
    const advice = action === "save" ? "Copy your edits before reloading Workbench." : "Reload Workbench to try again.";
    toast(`A saved test changed or was deleted. Could not refresh Tests. ${advice}`, "error");
    return;
  }
  if (W.items === previous) {
    W.items = items;
    // Run and Delete already render in finally. Replacing the controls here would lose the focused filter.
    if (action === "save" || action === "open") {
      if (W.tab === "tests") render();
      else renderTabs();
    }
  }
  toast(
    action === "save"
      ? "A saved test changed or was deleted. Your edits are still here. Copy them before reopening the test from Tests."
      : error.message,
    "error",
  );
}

function renderDeferredPanel(tab, panel) {
  if (panel.content) return panel.content.render();
  const label = TABS.find(([id]) => id === tab)[1];
  if (panel.failed === "catalog" && W.items !== null) panel.failed = null;
  if (panel.failed === "module") {
    return h(
      "p",
      { class: "empty", role: "alert" },
      `Could not load ${label}. Save or download unsaved work before reloading Workbench.`,
    );
  }
  if (panel.failed === "catalog") {
    return h(
      "div",
      { class: "panel panel-body" },
      h("p", { role: "alert" }, `Could not load ${label}. ${panel.catalogError}`),
      h(
        "button",
        {
          class: "btn",
          onclick: () => {
            panel.failed = null;
            renderView();
            $("#view").focus();
          },
        },
        "Try again",
      ),
    );
  }
  panel.pending ??= loadDeferredPanel(tab, panel);
  return h("p", { class: "empty", role: "status" }, `Loading ${label}…`);
}

async function loadDeferredPanel(tab, panel) {
  const catalogRevision = W.testCatalogRevision;
  const catalog =
    tab === "tests" && W.items === null
      ? api("/api/workbench/items").then(
          ({ items }) => ({ items }),
          (error) => ({ error }),
        )
      : null;
  try {
    const [content, result] = await Promise.all([panel.load(), catalog]);
    if (tab === "tests") {
      // A first-visit response can predate a Build save. Prefer the post-save refresh.
      const saveError = await W.testSave?.then(
        () => null,
        (error) => error,
      );
      if (W.items === null) {
        const catalogChanged = W.testCatalogRevision !== catalogRevision;
        if (catalogChanged || result?.error) {
          panel.failed = "catalog";
          panel.catalogError = catalogChanged
            ? saveError?.message || "The catalog changed while loading."
            : result.error.message;
        } else {
          W.items = result.items;
        }
      }
    }
    if (!panel.failed) panel.content = content;
  } catch {
    panel.failed = "module";
  }
  panel.pending = null;
  if (tab === "tests" && panel.content && W.advanced) renderTabs();
  if (W.tab === tab) renderView();
}

function renderView() {
  const deferred = deferredPanels.get(W.tab);
  // A tab may return the view on screen, updated in place, so draw it while the redraw watches focus.
  const panel = redraw("#view", (el) => place(el, [deferred ? renderDeferredPanel(W.tab, deferred) : renderBuild()]));
  panel.setAttribute("aria-labelledby", `tab-${W.tab}`);
  panel.tabIndex = deferred && !deferred.content && deferred.failed !== "catalog" ? 0 : -1;
  deferred?.content?.update?.();
  if (sectionTarget && (sectionTarget.tab !== W.tab || !deferred?.pending)) {
    const section = sectionTarget.tab === W.tab ? $(sectionTarget.target) : null;
    sectionTarget = null;
    if (section) {
      // Keep the section below the sticky navigation, which wraps at narrow widths.
      const headerHeight = $(".topbar")?.getBoundingClientRect().height ?? 0;
      window.scrollTo({
        top: window.scrollY + section.getBoundingClientRect().top - headerHeight,
      });
    }
  }
}

// Browser history and fresh links use the same calculator keys as the Toolbox picker.
function applyWorkbenchHash(previousHash = "") {
  const hash = location.hash;
  if (hash.startsWith(TOOL_HASH)) {
    toolboxKey = hash.slice(TOOL_HASH.length);
    toolboxFocus = true;
    W.tab = "toolbox";
    render();
    return;
  }
  const tab = hash.slice(1) || "build";
  if (tab === "toolbox" && previousHash.startsWith(TOOL_HASH)) {
    toolboxKey = "";
    toolboxFocus = false;
  } else if (tab === W.tab || !TABS.some(([id]) => tab === id)) return;
  W.tab = tab;
  render();
}

window.addEventListener("hashchange", (event) => {
  if (wbShellReady) applyWorkbenchHash(new URL(event.oldURL).hash);
});
window.addEventListener(
  "resize",
  debounce(() => {
    if (W.tab === "bulk") deferredPanels.get("bulk").content?.resize();
    if (W.tab === "compare") deferredPanels.get("compare").content?.update();
  }, 150),
);
boot().catch(handleError);
