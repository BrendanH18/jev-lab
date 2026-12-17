// Shared command palette and keyboard help. Commands read the current page or navigate through its own actions.
import { chromeCommands, keyboardHelp, keysLabel, keysMatch, searchCommands, shortcutCommand } from "./chrome.js";
import {
  $,
  copyText,
  currentStatus,
  focusMain,
  h,
  icon,
  mount,
  openLayer,
  openLayers,
  openSettings,
  setTheme,
  themePreference,
  toast,
  trapTab,
} from "./common.js";

const commandGroups = new Map();
let installed = null;

// A provider may read the current view. The release only removes this registration, even if it was replaced.
export function registerCommands(groupId, commands, { shortcuts = true } = {}) {
  const provide = typeof commands === "function" ? commands : () => commands;
  const group = { provide, shortcuts };
  commandGroups.set(groupId, group);
  return () => {
    if (commandGroups.get(groupId) === group) commandGroups.delete(groupId);
  };
}

// The object URL is released after the browser starts downloading.
export function downloadBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  const link = h("a", { href: url, download: filename, style: { display: "none" } });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadText(filename, text, mime = "text/plain") {
  downloadBlob(filename, new Blob([text], { type: `${mime};charset=utf-8` }));
}

async function runCommand(command) {
  try {
    await command.run();
  } catch (error) {
    toast(error.message, "error");
  }
}

function renderPalette(commands, mac, close) {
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
              command.keys ? h("kbd", {}, keysLabel(command.keys, mac)) : null,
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
  return { node, input };
}

function renderKeyboardHelp(commands, mac, close) {
  const rows = keyboardHelp(commands);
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
        { class: "panel-body grid", style: { gap: "10px" } },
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
                  { "data-palette-command": row.key },
                  h(
                    "td",
                    {},
                    row.keys ? h("kbd", {}, keysLabel(row.keys, mac)) : h("span", { class: "faint" }, "Palette"),
                  ),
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
  return { node, button };
}

const macKeyboard = () => /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || "");

// Escape and focus return are handled by the shared layer stack.
export function installPalette({ mac = macKeyboard() } = {}) {
  if (installed) return installed;
  let close = null;
  let closeHelp = null;
  const commands = (shortcutsOnly = false) => [
    ...globalCommands,
    ...[...commandGroups.values()].flatMap(({ provide, shortcuts }) => (!shortcutsOnly || shortcuts ? provide() : [])),
  ];
  const openHelp = () => {
    if (closeHelp) return;
    const { node, button } = renderKeyboardHelp(commands(), mac, () => closeHelp?.());
    const release = openLayer("help", () => closeHelp?.());
    closeHelp = () => {
      closeHelp = null;
      node.remove();
      release();
    };
    document.body.append(node);
    button.focus();
  };
  const globalCommands = chromeCommands({
    path: () => location.pathname,
    url: () => location.href,
    status: currentStatus,
    theme: themePreference,
    go: (path) => {
      location.href = path;
    },
    openSettings: () => openSettings(),
    setTheme,
    copy: copyText,
    openHelp,
    focusMain,
    openOfficial: (url) => window.open(url, "_blank", "noopener"),
    toast,
  });
  const open = () => {
    if (close) return;
    const { node, input } = renderPalette(commands(), mac, () => close?.());
    const release = openLayer("palette", () => close?.());
    close = () => {
      close = null;
      node.remove();
      release();
    };
    document.body.append(node);
    input.focus();
  };
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing) return;
    if (keysMatch(event, "Mod+K")) {
      event.preventDefault();
      if (close) close();
      else open();
      return;
    }
    if (openLayers().length) return;
    const command = shortcutCommand(commands(true), event);
    if (command) {
      event.preventDefault();
      runCommand(command);
    }
  });
  $(".palette-button").addEventListener("click", open);
  installed = { open, close: () => close?.(), openHelp };
  return installed;
}
