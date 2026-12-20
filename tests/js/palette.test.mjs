// The dialogs, commands and theme every page shares, run against a stand-in browser: loading on first use, focus,
// layers, shortcuts and what each command does.
// Run with: node --test tests/js/palette.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { makeEvent, startChrome } from "./chrome-dom.mjs";

const CSS = readFileSync(new URL("../../static/css/app.css", import.meta.url), "utf8");
const { browser: b, chrome, dialogs, dom, theme, toast } = await startChrome({ path: "/claims", theme: "light" });
const { inspect, openLayers } = dialogs;
const PALETTE_KEYS = ["k", { ctrlKey: true }];

const TRACE = {
  request: {
    model: "jev-1.14.0",
    state: { text: "The latte order for harbor-events@harborcoffee.example arrived cold." },
    questions: { cold: { type: "noul", instructions: "Does `text` say the drink arrived cold?" } },
  },
  response: { answers: { cold: { type: "noul", noul: 0.93 } } },
  meta: { model: "jev-1.14.0", question_count: 1, latency_ms: 412, input_tokens: 96, cost_usd: 0.0000384 },
};

// A button outside every dialog that "opened" something, so focus return can be checked.
function opener(label = "Opener") {
  const button = b.document.createElement("button");
  button.textContent = label;
  b.body.append(button);
  button.focus();
  return button;
}
const inside = (container) => container.contains(b.document.activeElement);
const settingsDialog = () => b.find('[role="dialog"][aria-labelledby="settings-title"]');
const helpDialog = () => b.find('[aria-labelledby="keyboard-help-title"]');
const commandRow = (id) => b.find(`.palette-item[data-palette-command="${id}"]`);
const lastToast = () => b.find(".toast-host").children.at(-1);

// Open the palette, optionally search, and run one command the way a click does.
function runFromPalette(id) {
  b.key(...PALETTE_KEYS);
  const row = commandRow(id);
  if (!row) b.key("Escape");
  else row.click();
  return !!row;
}

test("a shortcut pressed before the palette has loaded opens it once and returns focus", async () => {
  const button = opener("Before loading");
  const elsewhere = opener("Clicked while it loads");
  button.focus();
  assert.equal(b.key(...PALETTE_KEYS).defaultPrevented, true);
  assert.equal(b.key(...PALETTE_KEYS).defaultPrevented, true);
  elsewhere.focus();
  assert.equal(b.find(".palette-wrap"), null);
  await b.until(() => b.find(".palette-wrap"));
  assert.equal(b.findAll(".palette-wrap").length, 1);
  assert.deepEqual(openLayers(), ["palette"]);
  assert.equal(b.document.activeElement.getAttribute("aria-label"), "Search commands");
  b.key("Escape");
  assert.equal(b.document.activeElement, button, "focus returns to the control that had it when the key was pressed");
});

test("a double click on a control that loads a dialog opens one", async () => {
  const pill = b.find("#key-pill");
  pill.focus();
  pill.click();
  pill.click();
  await b.until(settingsDialog);
  assert.equal(b.findAll('[aria-labelledby="settings-title"]').length, 1);
  assert.deepEqual(openLayers(), ["settings"]);
  b.key("Escape");
  assert.equal(b.document.activeElement, pill);
});

test("focus returns to the opener's replacement when the page redraws while the dialog loads", async () => {
  const el = dom.h("div");
  b.body.append(el);
  const draw = () => dom.mount(el, dom.h("button", { id: "inspect-call", onclick: () => inspect(TRACE) }));
  draw();
  el.querySelector("button").focus();
  el.querySelector("button").click();
  draw();
  await b.until(() => b.find("aside.drawer.open"));
  b.key("Escape");
  assert.equal(b.document.activeElement, el.querySelector("button"));
  el.remove();
});

test("skip_link", () => {
  const link = b.body.children[0];
  assert.equal(link.tag, "a");
  assert.ok(link.classList.contains("skip-link"));
  assert.equal(link.textContent, "Skip to content");
  const main = b.find("main");
  assert.equal(main.id, "main-content");
  assert.equal(link.getAttribute("href"), "#main-content");
  assert.equal(main.getAttribute("tabindex"), "-1");
  opener("Elsewhere");
  const click = makeEvent("click");
  link.dispatchEvent(click);
  assert.equal(click.defaultPrevented, true, "the Workbench's tab in the hash is left alone");
  assert.equal(b.document.activeElement, main);
  assert.ok(main.scrolled >= 1);
  assert.match(CSS, /\.skip-link \{[^}]*transform: translateY\(-200%\); opacity: 0;/);
  assert.match(CSS, /\.skip-link:focus, \.skip-link:focus-visible \{ transform: none; opacity: 1;/);
  assert.match(CSS, /main\[tabindex="-1"\]:focus \{ outline: none; \}/);
});

test("settings_dialog", () => {
  const pill = b.find("#key-pill");
  pill.focus();
  pill.click();
  const dialog = settingsDialog();
  assert.ok(dialog, "the settings dialog opened");
  assert.equal(dialog.getAttribute("aria-modal"), "true");
  assert.equal(b.find("#settings-title").textContent, "API key & safety");
  assert.ok(inside(dialog), "focus moved into the dialog");
  assert.deepEqual(openLayers(), ["settings"]);
  b.key("Escape");
  assert.equal(settingsDialog(), null);
  assert.equal(b.document.activeElement, pill, "Escape returns focus to the key pill");
  pill.click();
  b.button("Close").click();
  assert.equal(settingsDialog(), null);
  assert.equal(b.document.activeElement, pill, "Close returns focus too");
  assert.deepEqual(openLayers(), []);
});

test("inspector_focus", () => {
  const button = opener("Inspect JSON");
  for (const how of ["Escape", "backdrop", "Close"]) {
    inspect(TRACE, "Claims · cold drink");
    const panel = b.find("aside.drawer");
    assert.ok(panel.classList.contains("open"));
    assert.ok(inside(panel), "focus moves into the drawer");
    assert.deepEqual(openLayers(), ["inspector"]);
    if (how === "Escape") b.key("Escape");
    else if (how === "backdrop") b.find(".drawer-backdrop").click();
    else b.find('aside.drawer button[aria-label="Close"]').click();
    assert.equal(panel.classList.contains("open"), false, `${how} closes the drawer`);
    assert.equal(b.document.activeElement, button, `${how} returns focus to the opener`);
    assert.deepEqual(openLayers(), []);
  }
});

test("inert_drawer", () => {
  opener();
  inspect(TRACE, "Claims · cold drink");
  const panel = b.find("aside.drawer");
  assert.equal(panel.hasAttribute("inert"), false, "open, it can be used");
  assert.equal(panel.getAttribute("role"), "dialog");
  assert.equal(panel.getAttribute("aria-label"), "Request inspector");
  const close = panel.querySelector('button[aria-label="Close"]');
  close.click();
  assert.equal(panel.hasAttribute("inert"), true, "closed, it is inert");
  assert.equal(b.find(".drawer-backdrop").classList.contains("open"), false);
  close.click();
  assert.equal(panel.hasAttribute("inert"), true, "closing twice changes nothing");
});

test("the palette takes focus and restores it on Escape and Cmd+K", () => {
  const button = opener("Somewhere");
  b.key("k", { ctrlKey: true });
  assert.deepEqual(openLayers(), ["palette"]);
  assert.equal(b.document.activeElement.getAttribute("aria-label"), "Search commands");
  b.key("Escape");
  assert.deepEqual(openLayers(), []);
  assert.equal(b.find(".palette-wrap"), null);
  assert.equal(b.document.activeElement, button);
  b.key("k", { metaKey: true });
  b.key("k", { metaKey: true });
  assert.equal(b.find(".palette-wrap"), null, "Cmd+K toggles it closed");
  assert.equal(b.document.activeElement, button);
  b.find(".palette-button").click();
  commandRow("focus_main").click();
  assert.equal(b.document.activeElement, b.find("main"), "a command runs after focus has returned");
});

test("the Commands button opens the palette once and search runs the highlighted command", () => {
  const button = b.find(".topbar .palette-button");
  const bar = b.find(".topbar");
  assert.equal(button.getAttribute("aria-haspopup"), "dialog");
  assert.equal(bar.children.indexOf(button), bar.children.indexOf(b.find(".topbar .spacer")) + 1);
  let ran = false;
  const release = chrome.registerCommands("test-search", [
    { id: "test-one", title: "Synthetic command one", run() {} },
    {
      id: "test-two",
      title: "Synthetic command two",
      run: () => {
        ran = true;
      },
    },
  ]);
  try {
    button.focus();
    button.click();
    const field = b.document.activeElement;
    field.value = "synthetic command";
    field.dispatchEvent(makeEvent("input"));
    assert.equal(b.findAll('[role="option"]').length, 2);
    b.key("ArrowDown");
    assert.equal(b.find('[aria-selected="true"]').getAttribute("data-palette-command"), "test-two");
    b.key("Enter");
    assert.ok(ran);
    assert.equal(b.document.activeElement, button);
  } finally {
    release();
  }
});

test("registered shortcuts skip typing and overlays, report failures and can be released", () => {
  const ran = [];
  const release = chrome.registerCommands("test-shortcuts", []);
  const replacement = chrome.registerCommands("test-shortcuts", () => [
    { id: "test-next", title: "Next item", group: "Results", keys: "j", run: () => ran.push("next") },
    {
      id: "test-fail",
      title: "Fail loudly",
      keys: "Alt+Shift+F",
      run() {
        throw new Error("Nothing to select.");
      },
    },
  ]);
  release();
  try {
    const button = opener();
    assert.equal(b.key("j").defaultPrevented, true);
    assert.deepEqual(ran, ["next"]);
    const field = b.document.createElement("input");
    b.find("main").append(field);
    field.focus();
    assert.equal(b.key("j").defaultPrevented, false);
    assert.deepEqual(ran, ["next"]);
    field.remove();
    button.focus();
    b.find(".palette-button").click();
    b.key("j", {}, button);
    assert.deepEqual(ran, ["next"]);
    b.key("Escape");
    b.key("F", { altKey: true, shiftKey: true });
    const error = b.find(".toast-host").children.at(-1);
    assert.equal(error.textContent, "Nothing to select.");
    assert.equal(error.getAttribute("role"), "alert");
  } finally {
    replacement();
  }
  assert.equal(b.key("j").defaultPrevented, false);
});

test("palette-only providers stay idle during shortcut dispatch", () => {
  let reads = 0;
  const release = chrome.registerCommands(
    "test-palette-only",
    () => {
      reads++;
      return [{ id: "test-inspect", title: "Inspect a synthetic review", run() {} }];
    },
    { shortcuts: false },
  );
  try {
    const field = b.document.createElement("input");
    b.find("main").append(field);
    field.focus();
    b.key("j");
    b.key("ArrowDown");
    b.key("N", { altKey: true, shiftKey: true });
    assert.equal(reads, 0);
    b.key("k", { ctrlKey: true });
    assert.ok(b.find('[data-palette-command="test-inspect"]'));
    assert.equal(reads, 1);
    b.key("Escape");
    field.remove();
  } finally {
    release();
  }
});

test("keyboard help shows built-in and registered commands and returns focus", () => {
  const release = chrome.registerCommands("test-help", [
    { id: "test-help-only", title: "Read a synthetic report", keys: "Alt+Shift+N", group: "Reports", run() {} },
  ]);
  const button = opener();
  try {
    b.key("?", { shiftKey: true });
    const dialog = helpDialog();
    assert.ok(dialog);
    assert.ok(inside(dialog));
    assert.deepEqual(openLayers(), ["help"]);
    chrome.helpCommand.run();
    assert.equal(b.findAll('[aria-labelledby="keyboard-help-title"]').length, 1);
    const rows = dialog.querySelectorAll("tbody tr").map((row) => row.children.map((cell) => cell.textContent));
    assert.deepEqual(rows.slice(0, 2), [
      ["Ctrl + K", "Open or close the command palette", "Every page"],
      ["Escape", "Close the newest dialog, drawer or palette and return focus", "Every page"],
    ]);
    assert.ok(
      rows.some(
        ([keys, title, group]) =>
          keys === "Alt + Shift + N" && title === "Read a synthetic report" && group === "Reports",
      ),
    );
    b.key("Escape");
    assert.equal(b.document.activeElement, button);
    assert.deepEqual(openLayers(), []);
    chrome.helpCommand.run();
    const wrap = b.find("[data-keyboard-help]");
    wrap.dispatchEvent(makeEvent("click", { target: wrap }));
    assert.deepEqual(openLayers(), []);
    assert.equal(b.document.activeElement, button);
  } finally {
    release();
  }
});

test("escape_newest", () => {
  const pill = b.find("#key-pill");
  pill.focus();
  pill.click();
  const inDialog = b.document.activeElement;
  b.key("k", { ctrlKey: true });
  assert.deepEqual(openLayers(), ["settings", "palette"]);
  b.key("Escape");
  assert.deepEqual(openLayers(), ["settings"]);
  assert.ok(settingsDialog(), "the settings dialog stays open");
  assert.equal(b.document.activeElement, inDialog);
  b.key("Escape");
  assert.deepEqual(openLayers(), []);
  assert.equal(b.document.activeElement, pill);
});

test("tab_wrap", () => {
  b.find("#key-pill").click();
  const wrap = b.find(".modal-wrap");
  const stops = wrap.querySelectorAll(dom.FOCUSABLE);
  assert.ok(stops.length >= 3);
  stops[stops.length - 1].focus();
  const forward = b.key("Tab");
  assert.equal(forward.defaultPrevented, true);
  assert.equal(b.document.activeElement, stops[0], "Tab from the last control goes to the first");
  const back = b.key("Tab", { shiftKey: true });
  assert.equal(back.defaultPrevented, true);
  assert.equal(b.document.activeElement, stops[stops.length - 1], "Shift+Tab from the first goes to the last");
  stops[1].focus();
  assert.equal(b.key("Tab").defaultPrevented, false, "moves inside the dialog are the browser's own");
  b.key("Escape");
  assert.equal(settingsDialog(), null);
});

test("live_toasts", () => {
  const host = b.find(".toast-host");
  assert.ok(host && host.parentNode === b.body, "initChrome adds the live region before any toast");
  assert.equal(host.getAttribute("role"), "status");
  assert.equal(host.getAttribute("aria-live"), "polite");
  toast.toast("Saved 12 rows to harbor-returns");
  assert.equal(b.find(".toast-host"), host);
  const last = host.children[host.children.length - 1];
  assert.equal(last.textContent, "Saved 12 rows to harbor-returns");
  assert.equal(last.getAttribute("role"), null, "a plain toast is read by the polite region");
  assert.equal(b.timers[b.timers.length - 1].ms, 3200);
});

test("error_alerts", () => {
  toast.toast("Budget reached: $2.00 of $2.00", "error");
  const host = b.find(".toast-host");
  const last = host.children[host.children.length - 1];
  assert.equal(last.getAttribute("role"), "alert");
  assert.ok(last.classList.contains("error"));
  assert.equal(b.timers[b.timers.length - 1].ms, 7000);
  b.runTimers();
  assert.equal(host.children.length, 0, "toasts remove themselves when their time is up");
});

test("focus_visible", () => {
  for (const selector of [
    "a:focus-visible",
    "button:focus-visible",
    "summary:focus-visible",
    ".btn:focus-visible",
    ".chip:focus-visible",
    ".tab:focus-visible",
    ".key-pill:focus-visible",
    ".nav a:focus-visible",
    ".palette-item:focus-visible",
    ".input:focus-visible",
    "input:focus-visible",
    "select:focus-visible",
    "textarea:focus-visible",
  ])
    assert.ok(CSS.includes(selector), selector);
  assert.equal((CSS.match(/outline: 2px solid var\(--focus\)/g) || []).length >= 2, true);
  assert.match(CSS, /:root \{ --focus: var\(--accent\); \}/);
  assert.match(
    CSS,
    /@media \(prefers-color-scheme: light\) \{ :root:not\(\[data-theme="dark"\]\) \{ --focus: var\(--series\); \} \}/,
  );
  assert.match(CSS, /:root\[data-theme="light"\] \{ --focus: var\(--series\); \}/);
  assert.match(CSS, /:root\[data-theme="dark"\] \{ --focus: var\(--accent\); \}/);
});

test("theme_preference", () => {
  assert.equal(theme.themePreference(), "light", "the stored choice is read as the page loads");
  assert.equal(theme.setTheme("dark"), true);
  assert.equal(b.html.getAttribute("data-theme"), "dark");
  assert.equal(theme.themePreference(), "dark");
  assert.deepEqual([...b.storage.map], [["jev:theme", "dark"]], "one key, one word");
  assert.equal(theme.setTheme("system"), true);
  assert.equal(b.html.getAttribute("data-theme"), null);
  assert.equal(b.storage.map.size, 0);
  b.storage.blocked = true;
  try {
    assert.equal(theme.setTheme("light"), false, "a refusing browser is reported");
    assert.equal(b.html.getAttribute("data-theme"), "light", "and the choice still applies to this page");
  } finally {
    b.storage.blocked = false;
  }
  theme.setTheme("bogus");
  assert.equal(theme.themePreference(), "system");
  assert.match(CSS, /:root\[data-theme="light"\] \{\n {2}color-scheme: light;/);
  assert.match(CSS, /@media \(prefers-color-scheme: light\) \{\n {2}:root:not\(\[data-theme="dark"\]\) \{/);
});

test("theme_sync", () => {
  const seen = [];
  const listen = (event) => seen.push(event.detail);
  b.window.addEventListener("jev:theme", listen);
  try {
    b.storage.setItem("jev:theme", "dark");
    b.window.dispatchEvent(makeEvent("storage", { key: "jev:theme" }));
    assert.equal(b.html.getAttribute("data-theme"), "dark");
    assert.equal(theme.themePreference(), "dark");
    b.window.dispatchEvent(makeEvent("storage", { key: "jev:handoff-other" }));
    assert.deepEqual(seen, ["dark"], "other keys are ignored");
    b.storage.map.clear();
    b.window.dispatchEvent(makeEvent("storage", { key: null }));
    assert.equal(b.html.getAttribute("data-theme"), null, "storage cleared in another tab: back to system");
    assert.deepEqual(seen, ["dark", "system"]);
  } finally {
    b.window.removeEventListener("jev:theme", listen);
  }
});

test("theme_picker", () => {
  theme.setTheme("system");
  b.find("#key-pill").click();
  const chips = () => b.findAll("[data-theme-choice]");
  const pressed = () =>
    chips()
      .filter((chip) => chip.getAttribute("aria-pressed") === "true")
      .map((chip) => chip.getAttribute("data-theme-choice"));
  assert.deepEqual(
    chips().map((chip) => chip.textContent),
    ["System", "Light", "Dark"],
  );
  assert.equal(b.find('[role="group"][aria-label="Theme"]') !== null, true);
  assert.deepEqual(pressed(), ["system"]);
  chips()[1].click();
  assert.deepEqual(pressed(), ["light"]);
  assert.equal(b.html.getAttribute("data-theme"), "light");
  theme.setTheme("dark");
  assert.deepEqual(pressed(), ["dark"], "a choice made elsewhere while the dialog is open shows here");
  b.key("Escape");
  theme.setTheme("system");
});

test("the palette offers every page the top bar links except this one, and opens above the Demos menu", () => {
  const links = b.findAll(".topbar a").map((link) => link.getAttribute("href"));
  const menu = b.find("#demos-menu");
  let closed = 0;
  menu.hidePopover = () => closed++;
  b.find(".palette-button").click();
  assert.equal(closed, 1);
  for (const path of links) {
    const row = commandRow(`go_${path.slice(1) || "overview"}`);
    assert.equal(row === null, path === "/claims", path);
    const label = b.find(`.demo[href="${path}"]`)?.children[0].textContent;
    if (row && label) assert.equal(row.children[0].textContent, `Go to ${label}`);
  }
  b.key("Escape");
  delete menu.hidePopover;
  b.navigations.length = 0;
  for (const path of links.filter((path) => path !== "/claims")) runFromPalette(`go_${path.slice(1) || "overview"}`);
  runFromPalette("go_build");
  assert.deepEqual(b.navigations, [...links.filter((path) => path !== "/claims"), "/workbench#build"]);
});

test("page commands copy a link without credentials, open official pages and the settings", async () => {
  const href = Object.getOwnPropertyDescriptor(b.location, "href");
  Object.defineProperty(b.location, "href", { get: () => "http://me:secret@localhost:8321/claims#top" });
  try {
    b.copied.length = 0;
    runFromPalette("copy_link");
    await b.until(() => b.copied.length);
    assert.deepEqual(b.copied, ["http://localhost:8321/claims#top"]);
  } finally {
    Object.defineProperty(b.location, "href", href);
  }
  b.opened.length = 0;
  runFromPalette("open_console");
  runFromPalette("open_docs");
  assert.deepEqual(b.opened, [
    { url: "https://console.typesafe.ai/settings/keys", target: "_blank", features: "noopener" },
    { url: "https://docs.typesafe.ai/", target: "_blank", features: "noopener" },
  ]);
  runFromPalette("open_settings");
  assert.ok(settingsDialog());
  b.key("Escape");
});

test("theme commands offer the other choices, cycle, and say when the browser did not keep one", () => {
  theme.setTheme("system");
  assert.equal(runFromPalette("theme_system"), false, "the current choice is not offered");
  runFromPalette("cycle_theme");
  assert.equal(theme.themePreference(), "light");
  assert.equal(lastToast().textContent, "Theme: Light");
  b.storage.blocked = true;
  try {
    runFromPalette("cycle_theme");
  } finally {
    b.storage.blocked = false;
  }
  assert.equal(theme.themePreference(), "dark");
  assert.match(lastToast().textContent, /^Theme: Dark\. This browser did not keep the choice/);
  runFromPalette("cycle_theme");
  assert.equal(theme.themePreference(), "system");
  b.runTimers();
});

test("connection commands report measured spend and never copy a key or path", async () => {
  const { setStatus } = await import("../../static/js/api.js");
  const before = { ...b.status };
  const show = async (status) => {
    setStatus(status);
    b.copied.length = 0;
    runFromPalette("copy_status");
    await b.until(() => b.copied.length);
    b.runTimers();
    const offered = runFromPalette("budget_left");
    const shown = lastToast();
    return { copied: b.copied[0], budget: offered ? [shown.textContent, shown.getAttribute("data-kind")] : null };
  };
  const status = {
    configured: true,
    key_source: "file",
    model: "jev-1.14.0",
    model_source: "default",
    supports_box: true,
    backend: "typesafe-sdk",
    api_key: "synthetic-secret",
    env: { problems: ["/home/someone/.env is tracked by git"] },
    spend: { budget_usd: 2, spent_usd: 0.0125, reserved_usd: 0.0005, live_calls: 7, input_tokens: 31250, rpm: 120 },
  };
  try {
    assert.deepEqual(await show(status), {
      copied:
        "Jev Lab connection (this server run)\n" +
        "Key: connected, from .env in the project folder\n" +
        "Model: jev-1.14.0 (the default)\n" +
        "Box questions: answered by this model\n" +
        "Backend: typesafe-sdk\n" +
        "Spent: $0.0125 of a $2.00 budget ($1.99 left), measured\n" +
        "Live calls: 7 · input tokens: 31,250 · local cap 120/min",
      budget: ["Budget left this server run: $1.99 of $2.00 (measured; calls in flight count as spent).", ""],
    });
    const over = await show({
      ...status,
      configured: false,
      model: "jev-1.13.2",
      model_source: "selected",
      default_model: "jev-1.14.0",
      spend: { budget_usd: 0.05, spent_usd: 0.06 },
    });
    assert.match(
      over.copied,
      /Key: not connected\nModel: jev-1\.13\.2 \(selected for this run; a restart returns to jev-1\.14\.0\)/,
    );
    assert.deepEqual(over.budget, [
      "Budget left this server run: $0.0000 of $0.0500 (measured; calls in flight count as spent).",
      "error",
    ]);
    assert.deepEqual((await show({ ...status, spend: { budget_usd: 0, spent_usd: 0.31 } })).budget, [
      "No budget is set for this server run. Measured spend so far: $0.3100.",
      "",
    ]);
    assert.deepEqual((await show({ ...status, spend: { budget_usd: 2 } })).budget, [
      "Budget for this server run: $2.00. Measured spend has not been reported yet.",
      "",
    ]);
    assert.equal((await show({ ...status, spend: null })).budget, null);
  } finally {
    setStatus(before);
    b.runTimers();
  }
});

test("palette search needs every word in the title or group and ranks title starts first", () => {
  const release = chrome.registerCommands("test-ranking", [
    { id: "t-group", title: "Visit zebra", group: "Workspace", run() {} },
    { id: "t-inside", title: "Inspect workspace", run() {} },
    { id: "t-start", title: "Workspace summary", run() {} },
    { id: "t-load", title: "Workspace loading", when: () => false, run() {} },
    {
      id: "t-failed",
      title: "Workspace failed",
      when: () => {
        throw new Error("Offline.");
      },
      run() {},
    },
  ]);
  try {
    b.key(...PALETTE_KEYS);
    const field = b.document.activeElement;
    const search = (query) => {
      field.value = query;
      field.dispatchEvent(makeEvent("input"));
      return b.findAll('[role="option"]').map((row) => row.getAttribute("data-palette-command"));
    };
    assert.deepEqual(search("WORKSPACE"), ["t-start", "t-inside", "t-group"]);
    assert.deepEqual(search("zeb workspace"), ["t-group"]);
    assert.deepEqual(search("no such command"), []);
    assert.equal(b.find(".palette-list").textContent, "No command matches.");
    assert.deepEqual(search("").slice(-3), ["t-group", "t-inside", "t-start"]);
  } finally {
    b.key("Escape");
    release();
  }
});

test("the page's own status fills the pill without a request", () => {
  const pill = b.find("#key-pill");
  assert.equal(pill.disabled, false);
  assert.ok(pill.classList.contains("ok"));
  assert.match(pill.textContent, /jev-1\.14\.0/);
});

test("arrow keys keep the highlighted command in view", () => {
  b.find(".palette-button").click();
  b.key("ArrowUp");
  const options = b.findAll('[role="option"]');
  assert.equal(options.at(-1).getAttribute("aria-selected"), "true");
  assert.equal(b.findAll('[aria-selected="true"]').length, 1);
  assert.equal(options.at(-1).scrolled, 1);
  b.key("Escape");
});
