// Run the shared chrome and palette against a stand-in browser to check focus, layers and shortcuts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { makeEvent, startChrome } from "./chrome-dom.mjs";

const CSS = readFileSync(new URL("../../static/css/app.css", import.meta.url), "utf8");
const { browser: b, common, palette, chrome } = await startChrome({ path: "/claims", theme: "light" });
const themeAtLoad = b.html.getAttribute("data-theme");
const installed = palette.installPalette();
test("download helpers append, click, remove and revoke object URLs after one second", async () => {
  const createBefore = URL.createObjectURL,
    revokeBefore = URL.revokeObjectURL,
    appendBefore = b.body.append,
    blobs = [],
    clicks = [],
    revoked = [],
    timersBefore = b.timers.length;
  URL.createObjectURL = (blob) => {
    blobs.push(blob);
    return `blob:download-${blobs.length}`;
  };
  URL.revokeObjectURL = (url) => revoked.push(url);
  b.body.append = function (...nodes) {
    for (const node of nodes) {
      node.addEventListener("click", () => clicks.push({ node, parent: node.parentNode }));
    }
    return appendBefore.apply(this, nodes);
  };
  try {
    const archive = new Blob(["zip"], { type: "application/zip" });
    palette.downloadBlob("archive.zip", archive);
    palette.downloadText("notes.txt", "sample content", "text/plain");
    assert.deepEqual(
      clicks.map(({ node }) => [node.getAttribute("download"), node.style.display]),
      [
        ["archive.zip", "none"],
        ["notes.txt", "none"],
      ],
    );
    assert.ok(
      clicks.every(({ parent }) => parent === b.body),
      "links are appended before they are clicked",
    );
    assert.ok(
      clicks.every(({ node }) => node.parentNode === null),
      "links are removed after clicking",
    );
    assert.deepEqual(
      blobs.map(({ type }) => type),
      ["application/zip", "text/plain;charset=utf-8"],
    );
    assert.equal(blobs[0], archive, "downloadBlob hands over the caller's Blob unchanged");
    assert.equal(await blobs[1].text(), "sample content");
    const timers = b.timers.slice(timersBefore);
    assert.deepEqual(
      timers.map(({ ms }) => ms),
      [1000, 1000],
    );
    assert.deepEqual(revoked, []);
    timers.forEach(({ fn }) => fn());
    assert.deepEqual(revoked, ["blob:download-1", "blob:download-2"]);
  } finally {
    URL.createObjectURL = createBefore;
    URL.revokeObjectURL = revokeBefore;
    b.body.append = appendBefore;
  }
});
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
  assert.deepEqual(common.openLayers(), ["settings"]);
  b.key("Escape");
  assert.equal(settingsDialog(), null);
  assert.equal(b.document.activeElement, pill, "Escape returns focus to the key pill");
  pill.click();
  b.button("Close").click();
  assert.equal(settingsDialog(), null);
  assert.equal(b.document.activeElement, pill, "Close returns focus too");
  assert.deepEqual(common.openLayers(), []);
});

test("inspector_focus", () => {
  const button = opener("Inspect JSON");
  for (const how of ["Escape", "backdrop", "Close"]) {
    common.inspect(TRACE, "Claims · cold drink");
    const panel = b.find("aside.drawer");
    assert.ok(panel.classList.contains("open"));
    assert.ok(inside(panel), "focus moves into the drawer");
    assert.deepEqual(common.openLayers(), ["inspector"]);
    if (how === "Escape") b.key("Escape");
    else if (how === "backdrop") b.find(".drawer-backdrop").click();
    else b.find('aside.drawer button[aria-label="Close"]').click();
    assert.equal(panel.classList.contains("open"), false, `${how} closes the drawer`);
    assert.equal(b.document.activeElement, button, `${how} returns focus to the opener`);
    assert.deepEqual(common.openLayers(), []);
  }
});

test("inert_drawer", () => {
  opener();
  common.inspect(TRACE, "Claims · cold drink");
  const panel = b.find("aside.drawer");
  assert.equal(panel.hasAttribute("inert"), false, "open, it can be used");
  assert.equal(panel.getAttribute("role"), "dialog");
  assert.equal(panel.getAttribute("aria-label"), "Request inspector");
  common.closeInspector();
  assert.equal(panel.hasAttribute("inert"), true, "closed, it is inert");
  assert.equal(b.find(".drawer-backdrop").classList.contains("open"), false);
  common.closeInspector();
  assert.equal(panel.hasAttribute("inert"), true, "closing twice changes nothing");
});

test("the palette takes focus and restores it on Escape and Cmd+K", () => {
  const button = opener("Somewhere");
  b.key("k", { ctrlKey: true });
  assert.deepEqual(common.openLayers(), ["palette"]);
  assert.equal(b.document.activeElement.getAttribute("aria-label"), "Search commands");
  b.key("Escape");
  assert.deepEqual(common.openLayers(), []);
  assert.equal(b.find(".palette-wrap"), null);
  assert.equal(b.document.activeElement, button);
  b.key("k", { metaKey: true });
  b.key("k", { metaKey: true });
  assert.equal(b.find(".palette-wrap"), null, "Cmd+K toggles it closed");
  assert.equal(b.document.activeElement, button);
  installed.open();
  b.find('[data-palette-command="focus_main"]').click();
  assert.equal(b.document.activeElement, b.find("main"), "a command runs after focus has returned");
});

test("the Commands button opens the palette once and search runs the highlighted command", () => {
  assert.equal(palette.installPalette(), installed);
  const button = b.find(".topbar .palette-button");
  const bar = b.find(".topbar");
  assert.equal(button.getAttribute("aria-haspopup"), "dialog");
  assert.equal(bar.children.indexOf(button), bar.children.indexOf(b.find(".topbar .spacer")) + 1);
  let ran = false;
  const release = palette.registerCommands("test-search", [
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
  const release = palette.registerCommands("test-shortcuts", []);
  const replacement = palette.registerCommands("test-shortcuts", () => [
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
    installed.open();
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
  const release = palette.registerCommands(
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
  const release = palette.registerCommands("test-help", [
    { id: "test-help-only", title: "Read a synthetic report", keys: "Alt+Shift+N", group: "Reports", run() {} },
  ]);
  const button = opener();
  try {
    b.key("?", { shiftKey: true });
    const dialog = b.find('[aria-labelledby="keyboard-help-title"]');
    assert.ok(dialog);
    assert.ok(inside(dialog));
    assert.deepEqual(common.openLayers(), ["help"]);
    installed.openHelp();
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
    assert.deepEqual(common.openLayers(), []);
    installed.openHelp();
    const wrap = b.find("[data-keyboard-help]");
    wrap.dispatchEvent(makeEvent("click", { target: wrap }));
    assert.deepEqual(common.openLayers(), []);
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
  assert.deepEqual(common.openLayers(), ["settings", "palette"]);
  b.key("Escape");
  assert.deepEqual(common.openLayers(), ["settings"]);
  assert.ok(settingsDialog(), "the settings dialog stays open");
  assert.equal(b.document.activeElement, inDialog);
  b.key("Escape");
  assert.deepEqual(common.openLayers(), []);
  assert.equal(b.document.activeElement, pill);
});

test("tab_wrap", () => {
  b.find("#key-pill").click();
  const wrap = b.find(".modal-wrap");
  const stops = wrap.querySelectorAll(chrome.FOCUSABLE).filter((node) => node.style.display !== "none");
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
  common.toast("Saved 12 rows to harbor-returns");
  assert.equal(b.find(".toast-host"), host);
  const last = host.children[host.children.length - 1];
  assert.equal(last.textContent, "Saved 12 rows to harbor-returns");
  assert.equal(last.getAttribute("role"), null, "a plain toast is read by the polite region");
  assert.equal(b.timers[b.timers.length - 1].ms, 3200);
});

test("error_alerts", () => {
  common.toast("Budget reached: $2.00 of $2.00", "error");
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
  assert.equal(themeAtLoad, "light", "the stored choice is shown as common.js loads, before the page draws");
  assert.equal(common.setTheme("dark"), true);
  assert.equal(b.html.getAttribute("data-theme"), "dark");
  assert.equal(common.themePreference(), "dark");
  assert.deepEqual([...b.storage.map], [["jev:theme", "dark"]], "one key, one word");
  assert.equal(common.setTheme("system"), true);
  assert.equal(b.html.getAttribute("data-theme"), null);
  assert.equal(b.storage.map.size, 0);
  b.storage.blocked = true;
  try {
    assert.equal(common.setTheme("light"), false, "a refusing browser is reported");
    assert.equal(b.html.getAttribute("data-theme"), "light", "and the choice still applies to this page");
  } finally {
    b.storage.blocked = false;
  }
  common.setTheme("bogus");
  assert.equal(common.themePreference(), "system");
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
    assert.equal(common.themePreference(), "dark");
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
  common.setTheme("system");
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
  common.setTheme("dark");
  assert.deepEqual(pressed(), ["dark"], "a choice made elsewhere while the dialog is open shows here");
  b.key("Escape");
  common.setTheme("system");
});

test("the top bar links every page the palette can open, and its dialogs close the Demos menu", () => {
  const links = b.findAll(".topbar a").map((link) => link.getAttribute("href"));
  assert.deepEqual([...links].sort(), chrome.NAV_LINKS.map(([path]) => path).sort());
  for (const link of b.findAll(".demo")) {
    const [, label] = chrome.NAV_LINKS.find(([path]) => path === link.getAttribute("href"));
    assert.equal(link.children[0].textContent, label);
  }
  const menu = b.find("#demos-menu");
  let closed = 0;
  menu.hidePopover = () => closed++;
  installed.open();
  assert.equal(closed, 1);
  b.key("Escape");
  delete menu.hidePopover;
});

test("the page's own status fills the pill without a request", () => {
  const pill = b.find("#key-pill");
  assert.equal(pill.disabled, false);
  assert.ok(pill.classList.contains("ok"));
  assert.match(pill.textContent, /jev-1\.14\.0/);
});

test("arrow keys keep the highlighted command in view", () => {
  installed.open();
  b.key("ArrowUp");
  const options = b.findAll('[role="option"]');
  assert.equal(options.at(-1).getAttribute("aria-selected"), "true");
  assert.equal(b.findAll('[aria-selected="true"]').length, 1);
  assert.equal(options.at(-1).scrolled, 1);
  b.key("Escape");
});
