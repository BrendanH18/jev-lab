// What every page shares around its content: the top bar, the skip link, commands and keyboard shortcuts.
import { currentStatus, setStatus } from "./api.js";
import { openDialog, openLayers, openSettings } from "./dialogs.js";
import { $ } from "./dom.js";
import { followTheme } from "./theme.js";
import { toast, toastHost } from "./toast.js";

// ---------- shortcuts ----------

const MODIFIERS = ["Mod", "Ctrl", "Meta", "Alt", "Shift"];

// "Mod+Shift+K" -> { key: "k", mod, ctrl, meta, alt, shift, bare }. Mod is Ctrl or Cmd. One chord, no sequences.
function parseKeys(keys) {
  const flags = String(keys || "")
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  const key = flags.pop();
  if (!key || MODIFIERS.includes(key) || flags.some((flag) => !MODIFIERS.includes(flag))) return null;
  const chord = { key: key.length === 1 ? key.toLowerCase() : key, bare: flags.every((flag) => flag === "Shift") };
  for (const name of MODIFIERS) chord[name.toLowerCase()] = flags.includes(name);
  return chord;
}

// Whether a keydown event is exactly this chord. A one-character symbol such as "?" matches whatever Shift state
// the keyboard layout needs to type it. With Alt (Option on a Mac) held, macOS types a composed character such as
// "˜" for Option+Shift+N, so a letter or digit chord with Alt also matches its physical key.
function keysMatch(event, chord) {
  if (!chord || typeof event.key !== "string") return false;
  const { key } = chord;
  const plain = /^[a-z0-9]$/.test(key);
  const physical = event.code === (/\d/.test(key) ? `Digit${key}` : `Key${key.toUpperCase()}`);
  if ((event.key.length === 1 ? event.key.toLowerCase() : event.key) !== key && !(chord.alt && plain && physical))
    return false;
  const ctrl = !!event.ctrlKey;
  const meta = !!event.metaKey;
  if (chord.mod ? !ctrl && !meta : ctrl !== chord.ctrl || meta !== chord.meta) return false;
  if (!!event.altKey !== chord.alt) return false;
  return (key.length === 1 && !plain) || !!event.shiftKey === chord.shift;
}

// Typing swallows chords that have no Ctrl, Cmd or Alt, so a shortcut never eats a typed character.
function typingTarget(target) {
  return /^(input|textarea|select)$/i.test(target?.tagName) || target?.isContentEditable === true;
}

// ---------- commands ----------

const commandGroups = new Map();

// A provider may read the current view. The release only removes this registration, even if it was replaced.
export function registerCommands(groupId, commands, { shortcuts = true } = {}) {
  const provide = typeof commands === "function" ? commands : () => commands;
  const group = { provide, shortcuts };
  commandGroups.set(groupId, group);
  return () => {
    if (commandGroups.get(groupId) === group) commandGroups.delete(groupId);
  };
}

export const registeredCommands = (shortcutsOnly = false) =>
  [...commandGroups.values()].flatMap(({ provide, shortcuts }) => (!shortcutsOnly || shortcuts ? provide() : []));

// Whether a command's own check, if it has one, offers it now.
export function commandAvailable(command) {
  try {
    return command.when?.() !== false;
  } catch {
    return false;
  }
}

function shortcutCommand(commands, event) {
  const typing = typingTarget(event.target);
  return commands.find((command) => {
    const chord = parseKeys(command.keys);
    return keysMatch(event, chord) && !(chord.bare && typing) && commandAvailable(command);
  });
}

export async function runCommand(command) {
  try {
    await command.run();
  } catch (error) {
    toast(error.message, "error");
  }
}

// ---------- the command palette and keyboard help ----------

const PALETTE_KEYS = parseKeys("Mod+K");
const openPalette = (opened) => openDialog("./palette.js", "the command palette", opened);

export const helpCommand = {
  id: "keyboard_help",
  title: "Show keyboard shortcuts",
  group: "Help",
  keys: "?",
  run: () => openPalette((module, opener) => module.openHelp(opener)),
};

function onKeydown(event) {
  if (event.defaultPrevented || event.isComposing) return;
  if (keysMatch(event, PALETTE_KEYS)) {
    event.preventDefault();
    openPalette((module, opener) => module.togglePalette(opener));
    return;
  }
  if (openLayers().length) return;
  const command = shortcutCommand([helpCommand, ...registeredCommands(true)], event);
  if (!command) return;
  event.preventDefault();
  runCommand(command);
}

// ---------- the page ----------

// Move focus to the page's <main>, past the top bar. Returns false on a page without one.
export function focusMain() {
  const main = $("main");
  if (!main) return false;
  main.focus();
  main.scrollIntoView({ block: "start" });
  return true;
}

// The server sends the top bar (static/partials/topbar.html) and the connection status with the page, so nothing
// here waits for a request. This wires up what needs JavaScript and returns the status.
export function initChrome() {
  const main = $("main");
  if (main) {
    main.id ||= "main-content"; // the skip link's target
    main.setAttribute("tabindex", "-1");
  }
  // The skip link focuses <main> itself instead of following its href, so the location hash (the Workbench's tab) is
  // left alone.
  $(".skip-link").addEventListener("click", (e) => {
    e.preventDefault();
    focusMain();
  });
  toastHost();
  followTheme();
  setStatus(JSON.parse($("#jev-status").textContent));
  const keyPill = $("#key-pill");
  keyPill.addEventListener("click", () => openSettings());
  keyPill.disabled = false;
  $(".palette-button").addEventListener("click", () => openPalette((module, opener) => module.openPalette(opener)));
  document.addEventListener("keydown", onKeydown);
  return currentStatus();
}
