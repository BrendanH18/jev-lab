// The command palette and keyboard help. chrome.js loads this the first time either opens.
import { currentStatus } from "./api.js";
import { commandAvailable, focusMain, helpCommand, registeredCommands, runCommand } from "./chrome.js";
import { openLayer, openSettings, trapTab } from "./dialogs.js";
import { h, mount } from "./dom.js";
import { icon } from "./icons.js";
import { THEMES, setTheme, themePreference } from "./theme.js";
import { copyText, toast } from "./toast.js";

// ---------- commands every page has ----------

const PAGES = [
  ["/", "Overview"],
  ["/shield", "Shield"],
  ["/dispatch", "Dispatch"],
  ["/autopilot", "Autopilot"],
  ["/claims", "Claims"],
  ["/reviews", "Reviews"],
  ["/find", "Find"],
  ["/play", "Play"],
  ["/counter", "Counter"],
  ["/workbench", "Workbench"],
];

const go = (path) => {
  location.href = path;
};
const openOfficial = (url) => window.open(url, "_blank", "noopener");

const THEME_NAMES = { system: "System (follows your device)", light: "Light", dark: "Dark" };
function useTheme(preference) {
  const kept = setTheme(preference);
  toast(
    `Theme: ${THEME_NAMES[preference]}${kept ? "" : ". This browser did not keep the choice, so it lasts for this page only."}`,
  );
}

// This page's address without any user name and password. The hash stays, since the Workbench names its tab there.
function pageLink() {
  const url = new URL(location.href);
  url.username = url.password = "";
  return url.href;
}

const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
const dollars = (value) => (isNumber(value) ? `$${value.toFixed(value >= 1 ? 2 : 4)}` : "unknown");
const whole = (value) => (isNumber(value) ? Math.round(value).toLocaleString("en-US") : "unknown");

// What the spend guard has left, with calls in flight counted as spent. Null without a budget or a measured spend.
function budgetLeft({ budget_usd, spent_usd, reserved_usd }) {
  return budget_usd > 0 && isNumber(spent_usd) ? Math.max(0, budget_usd - spent_usd - (reserved_usd || 0)) : null;
}

const KEY_SOURCES = {
  env: "the TYPESAFE_API_KEY environment variable",
  file: ".env in the project folder",
  memory: "this server's memory (until restart)",
};

// The model, backend and measured spend of this server run. It names each field it shows, so it never holds a key or
// a path.
function connectionSummary() {
  const { configured, key_source, model, model_source, default_model, supports_box, backend, spend } = currentStatus();
  const lines = [
    "Jev Lab connection (this server run)",
    `Key: ${configured ? `connected, from ${KEY_SOURCES[key_source] || "an unknown source"}` : "not connected"}`,
    model_source === "selected"
      ? `Model: ${model} (selected for this run; a restart returns to ${default_model || "the default"})`
      : `Model: ${model} (the default)`,
    `Box questions: ${supports_box ? "answered by this model" : "not answered by this model"}`,
    `Backend: ${backend}`,
  ];
  if (spend)
    lines.push(
      spend.budget_usd > 0
        ? `Spent: ${dollars(spend.spent_usd)} of a ${dollars(spend.budget_usd)} budget (${dollars(budgetLeft(spend))} left), measured`
        : `Spent: ${dollars(spend.spent_usd)}, measured (no budget set)`,
      `Live calls: ${whole(spend.live_calls)} · input tokens: ${whole(spend.input_tokens)} · local cap ${whole(spend.rpm)}/min`,
    );
  return lines.join("\n");
}

function showBudgetLeft() {
  const { spend } = currentStatus();
  const left = budgetLeft(spend);
  if (!(spend.budget_usd > 0))
    toast(`No budget is set for this server run. Measured spend so far: ${dollars(spend.spent_usd)}.`);
  else if (left === null)
    toast(`Budget for this server run: ${dollars(spend.budget_usd)}. Measured spend has not been reported yet.`);
  else
    toast(
      `Budget left this server run: ${dollars(left)} of ${dollars(spend.budget_usd)} (measured; calls in flight count as spent).`,
      left === 0 ? "error" : "",
    );
}

const pageCommands = [
  ...PAGES.map(([path, label]) => ({
    id: `go_${path.slice(1) || "overview"}`,
    title: `Go to ${label}`,
    group: "Go to",
    when: () => location.pathname.replace(/(.)\/+$/, "$1") !== path,
    run: () => go(path),
  })),
  {
    id: "go_build",
    title: "Open the Workbench Build tab",
    group: "Go to",
    run: () => go("/workbench#build"),
  },
  {
    id: "open_settings",
    title: "Open API key and safety settings",
    group: "Settings",
    run: () => openSettings(),
  },
  ...THEMES.map((preference) => ({
    id: `theme_${preference}`,
    title: `Use the ${preference} theme`,
    group: "Theme",
    when: () => themePreference() !== preference,
    run: () => useTheme(preference),
  })),
  {
    id: "cycle_theme",
    title: "Cycle the theme: system, light, dark",
    group: "Theme",
    run: () => useTheme(THEMES[(THEMES.indexOf(themePreference()) + 1) % THEMES.length]),
  },
  {
    id: "copy_link",
    title: "Copy this page's link",
    group: "Page",
    run: () => copyText(pageLink()),
  },
  helpCommand,
  {
    id: "focus_main",
    title: "Skip to the page content",
    group: "Page",
    run: () => {
      if (!focusMain()) throw new Error("This page has no main content to move to.");
    },
  },
  {
    id: "open_console",
    title: "Open the TypeSafe console to create an API key",
    group: "TypeSafe",
    run: () => openOfficial("https://console.typesafe.ai/settings/keys"),
  },
  {
    id: "open_docs",
    title: "Open the TypeSafe docs",
    group: "TypeSafe",
    run: () => openOfficial("https://docs.typesafe.ai/"),
  },
  {
    id: "copy_status",
    title: "Copy the connection summary (model, backend, measured spend)",
    group: "Settings",
    run: () => copyText(connectionSummary()),
  },
  {
    id: "budget_left",
    title: "Show the budget left for this server run",
    group: "Settings",
    when: () => !!currentStatus().spend,
    run: showBudgetLeft,
  },
];
const commands = () => [...pageCommands, ...registeredCommands()];

// Every word must appear in the title or group. Title prefixes come first, then word starts, then other matches.
function searchCommands(list, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const ranked = [];
  for (const command of list) {
    if (!commandAvailable(command)) continue;
    const title = command.title.toLowerCase();
    const haystack = `${title} ${(command.group || "").toLowerCase()}`;
    if (!words.every((word) => haystack.includes(word))) continue;
    const starts = title.split(/[^a-z0-9]+/);
    let rank = 2;
    if (words.length && title.startsWith(words[0])) rank = 0;
    else if (words.length && words.every((word) => starts.some((start) => start.startsWith(word)))) rank = 1;
    ranked.push({ command, rank });
  }
  return ranked.sort((a, b) => a.rank - b.rank).map(({ command }) => command);
}

// ---------- the palette ----------

const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || "");
// "Mod+Shift+K" as this keyboard shows it.
const keysLabel = (keys) =>
  keys
    .split("+")
    .map((part) => (part === "Mod" ? (mac ? "Cmd" : "Ctrl") : part))
    .join(" + ");

function renderPalette(commands, close) {
  let index = 0;
  let results = [];
  const list = h("div", { class: "palette-list", role: "listbox", "aria-label": "Commands" });
  const run = (command) => {
    close();
    runCommand(command);
  };
  function fill() {
    results = searchCommands(commands, input.value).slice(0, 80);
    index = Math.min(index, Math.max(0, results.length - 1));
    mount(
      list,
      results.length
        ? results.map((command, i) =>
            h(
              "button",
              {
                class: `palette-item${i === index ? " active" : ""}`,
                type: "button",
                role: "option",
                "aria-selected": String(i === index),
                "data-palette-command": command.id,
                onclick: () => run(command),
              },
              h("span", {}, command.title),
              command.group ? h("span", { class: "faint" }, command.group) : null,
              command.keys ? h("kbd", {}, keysLabel(command.keys)) : null,
            ),
          )
        : h("div", { class: "empty" }, "No command matches."),
    );
  }
  function highlight(next) {
    for (const [at, on] of [
      [index, false],
      [next, true],
    ]) {
      list.children[at].classList.toggle("active", on);
      list.children[at].setAttribute("aria-selected", String(on));
    }
    index = next;
    list.children[next].scrollIntoView({ block: "nearest" });
  }
  const input = h("input", {
    class: "input",
    type: "search",
    placeholder: "Type a command…",
    "aria-label": "Search commands",
    autocomplete: "off",
    spellcheck: "false",
    oninput: () => {
      index = 0;
      fill();
    },
    onkeydown: (event) => {
      if (event.isComposing) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (results.length) {
          highlight((index + (event.key === "ArrowDown" ? 1 : results.length - 1)) % results.length);
        }
      } else if (event.key === "Enter") {
        event.preventDefault();
        if (results[index]) run(results[index]);
      }
    },
  });
  const node = h(
    "div",
    {
      class: "modal-wrap palette-wrap",
      onclick: (event) => {
        if (event.target === node) close();
      },
      onkeydown: (event) => trapTab(event, node),
    },
    h(
      "div",
      { class: "panel palette-panel", role: "dialog", "aria-modal": "true", "aria-label": "Command palette" },
      input,
      list,
      h("p", { class: "faint palette-hint" }, "Enter runs the highlighted command · arrow keys move · Esc closes"),
    ),
  );
  fill();
  return { node, focus: input };
}

// ---------- keyboard help ----------

// The shortcuts the page itself handles, in the order the help lists them.
const BUILT_IN_SHORTCUTS = [
  ["Mod+K", "Open or close the command palette"],
  ["Escape", "Close the newest dialog, drawer or palette and return focus"],
  ["Tab", "Move through a dialog; focus wraps at its last and first control"],
  ["Tab", "From the top of a page, the first Tab reaches Skip to content"],
].map(([keys, title]) => ({ keys, title, group: "Every page" }));

function renderKeyboardHelp(commands, close) {
  // The shortcuts the page itself handles, then commands with a shortcut, then those only the palette runs.
  const rows = [...BUILT_IN_SHORTCUTS, ...commands.filter(({ keys }) => keys), ...commands.filter(({ keys }) => !keys)];
  const button = h("button", { class: "btn ghost sm", type: "button", onclick: close }, "Close");
  const node = h(
    "div",
    {
      class: "modal-wrap",
      "data-keyboard-help": "",
      onclick: (event) => {
        if (event.target === node) close();
      },
      onkeydown: (event) => trapTab(event, node),
    },
    h(
      "div",
      { class: "panel keyboard-help", role: "dialog", "aria-modal": "true", "aria-labelledby": "keyboard-help-title" },
      h(
        "div",
        { class: "panel-head" },
        icon("list"),
        h("h3", { id: "keyboard-help-title" }, "Keyboard shortcuts"),
        h("div", { class: "spacer" }),
        button,
      ),
      h(
        "div",
        { class: "panel-body grid gap-3" },
        h(
          "p",
          { class: "faint" },
          "Commands without a shortcut run from the command palette. Shortcuts without Ctrl, Cmd or Alt are ignored while you type.",
        ),
        h(
          "div",
          { class: "scroll" },
          h(
            "table",
            { class: "table" },
            h("thead", {}, h("tr", {}, h("th", {}, "Keys"), h("th", {}, "Does"), h("th", {}, "Where"))),
            h(
              "tbody",
              {},
              rows.map((row) =>
                h(
                  "tr",
                  { "data-palette-command": row.id },
                  h("td", {}, row.keys ? h("kbd", {}, keysLabel(row.keys)) : h("span", { class: "faint" }, "Palette")),
                  h("td", {}, row.title),
                  h("td", { class: "faint" }, row.group || ""),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );
  return { node, focus: button };
}

// ---------- opening and closing ----------

const closers = { palette: null, help: null };

function open(name, render, opener) {
  if (closers[name]) return;
  const close = () => {
    if (closers[name] !== close) return;
    closers[name] = null;
    node.remove();
    release();
  };
  closers[name] = close;
  const { node, focus } = render(commands(), close);
  const release = openLayer(name, close, opener);
  document.body.append(node);
  focus.focus();
}

export const openPalette = (opener) => open("palette", renderPalette, opener);
export const openHelp = (opener) => open("help", renderKeyboardHelp, opener);
export function togglePalette(opener) {
  if (closers.palette) closers.palette();
  else openPalette(opener);
}
