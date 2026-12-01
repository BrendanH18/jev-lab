// The pure core of the shared page chrome (static/js/chrome.js): every export, under Node, with no DOM.
// Run with: node --test tests/js/chrome.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";

import * as chrome from "../../static/js/chrome.js";
import {
  BUILT_IN_SHORTCUTS,
  EXTERNAL_HOSTS,
  FOCUSABLE,
  LAYER_NAMES,
  MAIN_ID,
  NAV_LINKS,
  THEMES,
  THEME_KEY,
  THEME_LABELS,
  applyTheme,
  chromeCommands,
  connectionSummary,
  createLayers,
  externalUrl,
  keyboardHelp,
  keysLabel,
  keysMatch,
  localPath,
  nextTheme,
  normalizeTheme,
  pageLinks,
  pageUrl,
  parseKeys,
  readTheme,
  searchCommands,
  shortcutCommand,
  statusSnapshot,
  trapFocus,
  typingTarget,
  writeTheme,
} from "../../static/js/chrome.js";

class Storage {
  constructor() {
    this.map = new Map();
    this.blocked = false;
  }
  getItem(key) {
    if (this.blocked) throw new Error("SecurityError");
    return this.map.has(key) ? this.map.get(key) : null;
  }
  setItem(key, value) {
    if (this.blocked) throw new Error("QuotaExceededError");
    this.map.set(key, String(value));
  }
  removeItem(key) {
    if (this.blocked) throw new Error("SecurityError");
    this.map.delete(key);
  }
}

class Root {
  constructor() {
    this.attrs = {};
  }
  setAttribute(name, value) {
    this.attrs[name] = value;
  }
  removeAttribute(name) {
    delete this.attrs[name];
  }
}

const COVERED = [
  "BUILT_IN_SHORTCUTS",
  "EXTERNAL_HOSTS",
  "FOCUSABLE",
  "LAYER_NAMES",
  "MAIN_ID",
  "NAV_LINKS",
  "THEMES",
  "THEME_KEY",
  "THEME_LABELS",
  "applyTheme",
  "chromeCommands",
  "connectionSummary",
  "createLayers",
  "externalUrl",
  "keyboardHelp",
  "keysLabel",
  "keysMatch",
  "localPath",
  "nextTheme",
  "normalizeTheme",
  "pageLinks",
  "pageUrl",
  "parseKeys",
  "readTheme",
  "searchCommands",
  "shortcutCommand",
  "statusSnapshot",
  "trapFocus",
  "typingTarget",
  "writeTheme",
];

test("every export of chrome.js has a test in this file", () => {
  assert.deepEqual(Object.keys(chrome).sort(), [...COVERED].sort());
});

test("NAV_LINKS lists the ten pages in bar order, frozen, each a local path", () => {
  assert.deepEqual(
    NAV_LINKS.map(([path]) => path),
    ["/", "/shield", "/dispatch", "/autopilot", "/claims", "/reviews", "/find", "/play", "/counter", "/workbench"],
  );
  assert.equal(NAV_LINKS[0][1], "Overview");
  assert.equal(NAV_LINKS[9][1], "Workbench");
  assert.ok(Object.isFrozen(NAV_LINKS) && NAV_LINKS.every((link) => Object.isFrozen(link)));
  for (const [path] of NAV_LINKS) assert.equal(localPath(path), path);
  assert.equal(MAIN_ID, "main-content");
});

test("the theme preference reads, writes and shows only system, light or dark", () => {
  assert.equal(THEME_KEY, "jev:theme");
  assert.deepEqual(THEMES, ["system", "light", "dark"]);
  assert.deepEqual(THEME_LABELS, { system: "System", light: "Light", dark: "Dark" });
  assert.equal(normalizeTheme("dark"), "dark");
  assert.equal(normalizeTheme("light"), "light");
  for (const odd of ["Dark", "", null, undefined, 3, "system", "sepia"]) assert.equal(normalizeTheme(odd), "system");

  const storage = new Storage();
  assert.equal(readTheme(storage), "system", "no key reads as system");
  assert.equal(readTheme(null), "system");
  assert.equal(writeTheme(storage, "dark"), true);
  assert.equal(storage.map.get("jev:theme"), "dark");
  assert.equal(readTheme(storage), "dark");
  assert.equal(writeTheme(storage, "system"), true);
  assert.equal(storage.map.has("jev:theme"), false, "system removes the key");
  storage.map.set("jev:theme", "<script>");
  assert.equal(readTheme(storage), "system", "a foreign value changes nothing");
  assert.throws(() => writeTheme(storage, "sepia"), /system, light or dark/);
  assert.equal(writeTheme(null, "light"), false);
  storage.blocked = true;
  assert.equal(readTheme(storage), "system");
  assert.equal(writeTheme(storage, "light"), false, "a refusing storage reports false instead of throwing");
  assert.deepEqual([...storage.map.keys()], ["jev:theme"], "nothing but the one key is ever written");
});

test("applyTheme sets or removes data-theme and nextTheme follows the preference", () => {
  const root = new Root();
  assert.equal(applyTheme(root, "light"), "light");
  assert.equal(root.attrs["data-theme"], "light");
  assert.equal(applyTheme(root, "bogus"), "system");
  assert.equal("data-theme" in root.attrs, false);
  assert.equal(applyTheme(root, "dark"), "dark");
  assert.equal(root.attrs["data-theme"], "dark");

  assert.equal(nextTheme("system"), "light");
  assert.equal(nextTheme("light"), "dark");
  assert.equal(nextTheme("dark"), "system");
  assert.equal(nextTheme("weird"), "light", "an unknown preference counts as system");
});

test("localPath accepts this app's paths and refuses every other target", () => {
  for (const ok of ["/", "/shield", "/workbench#build", "/find?x=1"]) assert.equal(localPath(ok), ok);
  for (const bad of [
    "//evil.example/x",
    "https://evil.example/",
    "javascript:alert(1)",
    "shield",
    "",
    "/a b",
    "/a\\b",
    "/a\nb",
    "/\u0000",
    null,
    7,
  ]) {
    assert.throws(() => localPath(bad), /starts with \//, `should refuse ${JSON.stringify(bad)}`);
  }
});

test("pageLinks marks only the link of the current path, ignoring query, hash and a trailing slash", () => {
  const links = pageLinks(NAV_LINKS, "/claims/?x=1#top");
  assert.equal(links.length, 10);
  assert.deepEqual(
    links.filter((link) => link.current).map((link) => link.path),
    ["/claims"],
  );
  assert.deepEqual(links[4], { path: "/claims", label: "Claims", current: true });
  assert.deepEqual(
    pageLinks(NAV_LINKS, "/")
      .filter((link) => link.current)
      .map((link) => link.label),
    ["Overview"],
  );
  assert.equal(
    pageLinks(NAV_LINKS, "/nowhere").some((link) => link.current),
    false,
  );
  assert.deepEqual(pageLinks(null, "/"), []);
});

test("externalUrl opens only official TypeSafe pages over https", () => {
  assert.deepEqual(EXTERNAL_HOSTS, ["console.typesafe.ai", "docs.typesafe.ai"]);
  assert.equal(externalUrl("https://console.typesafe.ai/settings/keys"), "https://console.typesafe.ai/settings/keys");
  assert.equal(externalUrl("https://docs.typesafe.ai/images"), "https://docs.typesafe.ai/images");
  for (const bad of [
    "http://docs.typesafe.ai/",
    "https://typesafe.ai.evil.example/",
    "https://user:pw@docs.typesafe.ai/",
    "https://docs.typesafe.ai:8443/",
    "javascript:alert(1)",
    "/workbench",
    "",
    null,
  ]) {
    assert.throws(() => externalUrl(bad), /official TypeSafe pages/, `should refuse ${JSON.stringify(bad)}`);
  }
});

test("pageUrl keeps an http(s) address with its hash and drops credentials", () => {
  assert.equal(pageUrl("http://127.0.0.1:8321/workbench#build"), "http://127.0.0.1:8321/workbench#build");
  assert.equal(pageUrl("http://me:secret@localhost:8321/shield"), "http://localhost:8321/shield");
  for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "not a url", "", null, undefined])
    assert.equal(pageUrl(bad), null);
});

test("palette search matches title and group, ranks title starts first and omits unavailable commands", () => {
  const commands = [
    { id: "group", title: "Visit overview", group: "Workspace" },
    { id: "inside", title: "Inspect workspace" },
    { id: "start", title: "Workspace summary" },
    { id: "load", title: "Workspace loading", when: () => false },
    {
      id: "failed",
      title: "Workspace failed",
      when: () => {
        throw new Error("Offline.");
      },
    },
  ];
  assert.deepEqual(
    searchCommands(commands, "WORKSPACE").map(({ id }) => id),
    ["start", "inside", "group"],
  );
  assert.deepEqual(
    searchCommands(commands, "over workspace").map(({ id }) => id),
    ["group"],
  );
  assert.deepEqual(
    searchCommands(commands, "").map(({ id }) => id),
    ["group", "inside", "start"],
  );
});

test("shortcut matching handles exact modifiers, Mac Option characters, symbols and typing targets", () => {
  assert.deepEqual(parseKeys("Mod+Shift+K"), {
    key: "k",
    mod: true,
    ctrl: false,
    meta: false,
    alt: false,
    shift: true,
    bare: false,
  });
  for (const invalid of ["", "Ctrl", "Other+K"]) assert.equal(parseKeys(invalid), null);
  assert.equal(keysMatch({ key: "k", ctrlKey: true }, "Mod+K"), true);
  assert.equal(keysMatch({ key: "K", metaKey: true, shiftKey: true }, "Mod+Shift+K"), true);
  assert.equal(keysMatch({ key: "k", ctrlKey: true, altKey: true }, "Mod+K"), false);
  assert.equal(keysMatch({ key: "˜", code: "KeyN", altKey: true, shiftKey: true }, "Alt+Shift+N"), true);
  assert.equal(keysMatch({ key: "˜", code: "KeyM", altKey: true, shiftKey: true }, "Alt+Shift+N"), false);
  assert.equal(keysMatch({ key: "™", code: "Digit2", altKey: true }, "Alt+2"), true);
  assert.equal(keysMatch({ key: "?", shiftKey: true }, "?"), true);
  assert.equal(keysMatch({ key: "?", shiftKey: true, altKey: true }, "?"), false);
  assert.equal(typingTarget({ tagName: "TEXTAREA" }), true);
  assert.equal(typingTarget({ isContentEditable: true }), true);
  assert.equal(typingTarget({ tagName: "BUTTON" }), false);
  const commands = [{ keys: "J", when: () => false }, { keys: "J" }, { keys: "Alt+J" }];
  assert.equal(shortcutCommand(commands, { key: "j" }), commands[1]);
  assert.equal(shortcutCommand(commands, { key: "j", target: { tagName: "INPUT" } }), undefined);
  assert.equal(shortcutCommand(commands, { key: "j", altKey: true, target: { tagName: "INPUT" } }), commands[2]);
});

test("keyboardHelp lists built-ins, then commands with shortcuts, then palette-only commands", () => {
  assert.equal(BUILT_IN_SHORTCUTS.length, 4);
  assert.deepEqual(
    BUILT_IN_SHORTCUTS.map((row) => row.keys),
    ["Mod+K", "Escape", "Tab", "Tab"],
  );
  assert.ok(Object.isFrozen(BUILT_IN_SHORTCUTS) && Object.isFrozen(BUILT_IN_SHORTCUTS[0]));
  const rows = keyboardHelp([
    { id: "a/plain", title: "Plain", keys: null, group: "G" },
    { id: "a/keyed", title: "Keyed", keys: "?", group: "" },
    { id: "a/bad", title: "" },
    null,
  ]);
  assert.deepEqual(rows.slice(4), [
    { keys: "?", title: "Keyed", group: null, key: "a/keyed" },
    { keys: null, title: "Plain", group: "G", key: "a/plain" },
  ]);
  assert.deepEqual(
    rows.slice(0, 4).map((row) => row.key),
    [null, null, null, null],
  );
  assert.equal(keyboardHelp("nope").length, 4);
});

test("keysLabel spells Mod as Cmd on a Mac and Ctrl elsewhere", () => {
  assert.equal(keysLabel("Mod+K"), "Ctrl + K");
  assert.equal(keysLabel("Mod+Shift+K", true), "Cmd + Shift + K");
  assert.equal(keysLabel("Meta+J", true), "Cmd + J");
  assert.equal(keysLabel("?"), "?");
  assert.equal(keysLabel(null), "");
});

test("statusSnapshot passes only allow-listed status fields and computes the budget left", () => {
  const raw = {
    version: "0.9.0",
    configured: true,
    key_source: "file",
    model: "jev-1.14.0",
    model_source: "selected",
    default_model: "jev-1.13.0",
    supports_box: true,
    backend: "typesafe-sdk",
    price_per_mtok_input: 0.4,
    api_key: "ts-live-secret",
    key: "ts-live-secret",
    spend: { budget_usd: 2, spent_usd: 0.5, reserved_usd: 0.25, live_calls: 9, input_tokens: 1200, rpm: 120, extra: 1 },
    env: { path: ".env", can_save: false, perms_ok: true, problems: ["/home/someone/.env is tracked by git"] },
  };
  const snap = statusSnapshot(raw);
  assert.deepEqual(snap, {
    loaded: true,
    configured: true,
    key_source: "file",
    model: "jev-1.14.0",
    model_source: "selected",
    default_model: "jev-1.13.0",
    supports_box: true,
    backend: "typesafe-sdk",
    version: "0.9.0",
    price_per_mtok_input: 0.4,
    spend: {
      budget_usd: 2,
      spent_usd: 0.5,
      reserved_usd: 0.25,
      live_calls: 9,
      input_tokens: 1200,
      rpm: 120,
      remaining_usd: 1.25,
    },
    env: { can_save: false, perms_ok: true, problem_count: 1 },
  });
  assert.ok(!JSON.stringify(snap).includes("secret") && !JSON.stringify(snap).includes("/home/"));

  const before = statusSnapshot({ configured: false });
  assert.equal(before.loaded, false);
  assert.equal(before.configured, false);
  assert.equal(before.model, null);
  assert.equal(before.spend, null);
  assert.equal(statusSnapshot(null).loaded, false);
  assert.equal(statusSnapshot({ model: "m", configured: "yes", key_source: "elsewhere" }).configured, false);
  assert.equal(statusSnapshot({ model: "m", key_source: "elsewhere" }).key_source, null);
  assert.equal(
    statusSnapshot({ model: "m", spend: { budget_usd: 0, spent_usd: 1 } }).spend.remaining_usd,
    null,
    "no budget, no remaining",
  );
  assert.equal(
    statusSnapshot({ model: "m", spend: { budget_usd: 1, spent_usd: 3 } }).spend.remaining_usd,
    0,
    "floored at zero",
  );
  assert.equal(statusSnapshot({ model: "m", spend: { budget_usd: 1, spent_usd: "0.2" } }).spend.spent_usd, null);
});

test("page commands use the current path, sanitized URL and theme preference", async () => {
  const calls = [];
  let here = "/shield";
  let theme = "system";
  let keepTheme = true;
  const act =
    (name) =>
    (...args) =>
      calls.push([name, ...args]);
  const commands = chromeCommands({
    path: () => here,
    url: () => `http://user:password@localhost:8321${here}#build`,
    status: () => ({}),
    theme: () => theme,
    setTheme: (next) => {
      theme = next;
      return keepTheme;
    },
    go: act("go"),
    copy: act("copy"),
    toast: act("toast"),
    openSettings: act("settings"),
    openHelp: act("help"),
    focusMain: () => false,
    openOfficial: act("official"),
  });
  const get = (id) => commands.find((command) => command.id === id);
  for (const [path, label] of NAV_LINKS) {
    const command = get(`go_${path.slice(1) || "overview"}`);
    assert.equal(command.title, `Go to ${label}`);
    assert.equal(command.when(), path !== here);
    command.run();
    assert.deepEqual(calls.pop(), ["go", path]);
  }
  here = "/workbench";
  assert.equal(get("go_shield").when(), true);
  assert.equal(get("go_workbench").when(), false);
  get("go_build").run();
  get("open_settings").run();
  get("keyboard_help").run();
  get("open_console").run();
  get("open_docs").run();
  await get("copy_link").run();
  assert.deepEqual(calls.splice(0), [
    ["go", "/workbench#build"],
    ["settings"],
    ["help"],
    ["official", "https://console.typesafe.ai/settings/keys"],
    ["official", "https://docs.typesafe.ai/"],
    ["copy", "http://localhost:8321/workbench#build"],
  ]);
  assert.throws(() => get("focus_main").run(), /no main content/);
  assert.equal(get("theme_system").when(), false);
  assert.equal(get("theme_dark").when(), true);
  get("cycle_theme").run();
  assert.equal(theme, "light");
  keepTheme = false;
  get("theme_dark").run();
  assert.equal(theme, "dark");
  assert.equal(get("theme_dark").when(), false);
  get("theme_system").run();
  assert.equal(theme, "system");
  assert.equal(calls[0][1], "Theme: Light");
  assert.match(calls[1][1], /^Theme: Dark\. This browser did not keep the choice/);
});

test("connection commands report measured spend, use only allow-listed fields and handle missing status", () => {
  let status = {};
  const toasts = [];
  const copied = [];
  const commands = chromeCommands({
    status: () => status,
    copy: (summary) => copied.push(summary),
    toast: (message, kind) => toasts.push([message, kind]),
  });
  const copy = commands.find(({ id }) => id === "copy_status");
  const budget = commands.find(({ id }) => id === "budget_left");
  assert.equal(copy.when(), false);
  assert.equal(budget.when(), false);
  assert.equal(connectionSummary(statusSnapshot(status)), null);
  status = {
    configured: true,
    key_source: "file",
    model: "jev-1.14.0",
    supports_box: true,
    backend: "typesafe-sdk",
    api_key: "synthetic-secret",
    env: { problems: ["details for the settings dialog"] },
    spend: { budget_usd: 2, spent_usd: 0.0125, reserved_usd: 0.0005, live_calls: 7, input_tokens: 31250, rpm: 120 },
  };
  assert.equal(copy.when(), true);
  assert.equal(budget.when(), true);
  copy.run();
  assert.equal(
    copied[0],
    "Jev Lab connection (this server run)\n" +
      "Key: connected, from .env in the project folder\n" +
      "Model: jev-1.14.0 (the default)\n" +
      "Box questions: answered by this model\n" +
      "Backend: typesafe-sdk\n" +
      "Spent: $0.0125 of a $2.00 budget ($1.99 left), measured\n" +
      "Live calls: 7 · input tokens: 31,250 · local cap 120/min",
  );
  budget.run();
  status = {
    ...status,
    configured: false,
    model: "jev-1.13.2",
    model_source: "selected",
    default_model: "jev-1.14.0",
    spend: { budget_usd: 0.05, spent_usd: 0.06 },
  };
  copy.run();
  assert.match(
    copied[1],
    /Key: not connected\nModel: jev-1\.13\.2 \(selected for this run; a restart returns to jev-1\.14\.0\)/,
  );
  budget.run();
  status.spend = { budget_usd: 0, spent_usd: 0.31 };
  budget.run();
  status.spend = { budget_usd: 2 };
  budget.run();
  assert.deepEqual(toasts, [
    ["Budget left this server run: $1.99 of $2.00 (measured; calls in flight count as spent).", ""],
    ["Budget left this server run: $0.0000 of $0.0500 (measured; calls in flight count as spent).", "error"],
    ["No budget is set for this server run. Measured spend so far: $0.3100.", undefined],
    ["Budget for this server run: $2.00. Measured spend has not been reported yet.", undefined],
  ]);
});

test("createLayers closes the newest layer first and releases report whether they were still open", () => {
  assert.deepEqual(LAYER_NAMES, ["settings", "inspector", "palette", "help"]);
  const layers = createLayers();
  const closed = [];
  assert.equal(layers.top(), null);
  assert.equal(layers.closeTop(), null);
  const releaseSettings = layers.open("settings", () => closed.push("settings"));
  const releasePalette = layers.open("palette", () => {
    closed.push("palette");
    releasePalette();
  });
  assert.deepEqual(layers.names(), ["settings", "palette"]);
  assert.equal(layers.top(), "palette");
  assert.equal(layers.closeTop(), "palette");
  assert.deepEqual(closed, ["palette"]);
  assert.deepEqual(layers.names(), ["settings"]);
  assert.equal(releasePalette(), false, "a second release finds nothing");
  assert.equal(releaseSettings(), true);
  assert.deepEqual(layers.names(), []);
});

test("trapFocus wraps Tab at the edges and leaves moves inside the dialog to the browser", () => {
  const [a, b, c] = ["a", "b", "c"].map((name) => ({ name }));
  const list = [a, b, c];
  assert.equal(trapFocus(list, c), a, "Tab from the last goes to the first");
  assert.equal(trapFocus(list, a, true), c, "Shift+Tab from the first goes to the last");
  assert.equal(trapFocus(list, b), null);
  assert.equal(trapFocus(list, b, true), null);
  assert.equal(trapFocus(list, { name: "outside" }), a);
  assert.equal(trapFocus(list, { name: "outside" }, true), c);
  assert.equal(trapFocus([], a), null);
  assert.equal(trapFocus([a], a), a, "a single control keeps the focus");
  for (const part of [
    "a[href]",
    "button:not([disabled])",
    'input:not([disabled]):not([type="hidden"])',
    "select:not([disabled])",
    "textarea:not([disabled])",
    "summary",
    '[tabindex]:not([tabindex="-1"])',
  ])
    assert.ok(FOCUSABLE.includes(part), part);
});
