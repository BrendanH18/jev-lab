// Shared page chrome helpers for navigation, themes, connection status, keyboard commands,
// and modal focus. Callers supply browser state and actions, so the helpers can run under Node.

export const NAV_LINKS = Object.freeze(
  [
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
  ].map((link) => Object.freeze(link)),
);

// The id the skip link targets when the page's <main> has none of its own.
export const MAIN_ID = "main-content";

// ---------- theme preference ----------
// The one localStorage key the chrome owns. It holds "light" or "dark" and nothing else; "system" is the absence
// of the key. Never store keys, inputs or answers here or under any other key.
export const THEME_KEY = "jev:theme";
export const THEMES = Object.freeze(["system", "light", "dark"]);
export const THEME_LABELS = Object.freeze({ system: "System", light: "Light", dark: "Dark" });

// Anything that is not exactly "light" or "dark" reads as "system", so a damaged or foreign value changes nothing.
export const normalizeTheme = (value) => (value === "light" || value === "dark" ? value : "system");

// The stored preference. A missing key, a blocked storage and an unknown value all read as "system".
export function readTheme(storage) {
  try {
    return normalizeTheme(storage?.getItem(THEME_KEY));
  } catch {
    return "system";
  }
}

// Remember a preference: "light" or "dark" is stored, "system" removes the key. Returns whether the browser kept
// it (false when storage is missing or refuses). Throws on anything that is not one of THEMES.
export function writeTheme(storage, preference) {
  if (!THEMES.includes(preference)) throw new Error("Choose system, light or dark.");
  if (!storage) return false;
  try {
    if (preference === "system") storage.removeItem(THEME_KEY);
    else storage.setItem(THEME_KEY, preference);
    return true;
  } catch {
    return false;
  }
}

// Show a preference on the <html> element. app.css reads data-theme: "light" and "dark" force a scheme, and no
// attribute follows the device (prefers-color-scheme).
export function applyTheme(root, preference) {
  const theme = normalizeTheme(preference);
  if (theme === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", theme);
  return theme;
}

// The next choice in the theme menu.
export const nextTheme = (preference) => THEMES[(THEMES.indexOf(normalizeTheme(preference)) + 1) % THEMES.length];

// ---------- navigation ----------

// A path on this server, as given: it starts with one "/" and holds no scheme, host, backslash, whitespace or
// control character. Throws otherwise, so a command can never send the browser to another origin.
export function localPath(path) {
  const text = typeof path === "string" ? path : "";
  if (!/^\/(?!\/)/.test(text) || /[\\\s\u0000-\u001f\u007f]/.test(text))
    throw new Error("Choose a page of this app (a path that starts with /).");
  return text;
}

// The nav links as [{ path, label, current }], `current` marking the link for `path` (query and hash ignored).
export function pageLinks(links, path) {
  const here = String(path ?? "")
    .split(/[?#]/)[0]
    .replace(/(.)\/+$/, "$1");
  return (links || []).map(([href, label]) => ({ path: href, label, current: href === here }));
}

// Official pages the chrome may open in a new tab. Anything else is refused.
export const EXTERNAL_HOSTS = Object.freeze(["console.typesafe.ai", "docs.typesafe.ai"]);
export function externalUrl(url) {
  let parsed = null;
  try {
    parsed = new URL(String(url));
  } catch {
    /* refused below */
  }
  if (
    !parsed ||
    parsed.protocol !== "https:" ||
    !EXTERNAL_HOSTS.includes(parsed.hostname) ||
    parsed.username ||
    parsed.password ||
    parsed.port
  ) {
    throw new Error("Only official TypeSafe pages can open in a new tab.");
  }
  return parsed.href;
}

// The address of the page being shown, for "copy the current page link": an http(s) URL with any user name and
// password removed (the hash is kept, since the Workbench names its tab there). null for anything else.
export function pageUrl(href) {
  let parsed = null;
  try {
    parsed = new URL(String(href ?? ""));
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  parsed.username = "";
  parsed.password = "";
  return parsed.href;
}

// ---------- keyboard help ----------

// The shortcuts the chrome itself handles, in the order the keyboard help lists them.
export const BUILT_IN_SHORTCUTS = Object.freeze([
  Object.freeze({ keys: "Mod+K", title: "Open or close the command palette", group: "Every page" }),
  Object.freeze({
    keys: "Escape",
    title: "Close the newest dialog, drawer or palette and return focus",
    group: "Every page",
  }),
  Object.freeze({
    keys: "Tab",
    title: "Move through a dialog; focus wraps at its last and first control",
    group: "Every page",
  }),
  Object.freeze({
    keys: "Tab",
    title: "From the top of a page, the first Tab reaches Skip to content",
    group: "Every page",
  }),
]);

// What the keyboard help lists: the built-in shortcuts, then every command with a shortcut, then every command
// reachable only from the palette (keys null). Rows are { keys, title, group, key }; key is null for built-ins.
export function keyboardHelp(commands) {
  const rows = BUILT_IN_SHORTCUTS.map((row) => ({ ...row, key: null }));
  const list = (Array.isArray(commands) ? commands : []).filter(
    (row) => row && typeof row.title === "string" && row.title,
  );
  const shaped = (row) => ({
    keys: typeof row.keys === "string" && row.keys ? row.keys : null,
    title: row.title,
    group: typeof row.group === "string" && row.group ? row.group : null,
    key: typeof row.id === "string" ? row.id : null,
  });
  return [...rows, ...list.filter((row) => row.keys).map(shaped), ...list.filter((row) => !row.keys).map(shaped)];
}

// "Mod+Shift+K" as this keyboard shows it: Mod is "Cmd" on a Mac and "Ctrl" elsewhere.
export function keysLabel(keys, mac = false) {
  if (typeof keys !== "string" || !keys) return "";
  return keys
    .split("+")
    .map((part) => (part === "Mod" ? (mac ? "Cmd" : "Ctrl") : part === "Meta" ? (mac ? "Cmd" : "Meta") : part))
    .join(" + ");
}

// ---------- status snapshot ----------

const text = (value) => (typeof value === "string" && value !== "" ? value : null);
const number = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const flag = (value) => (typeof value === "boolean" ? value : null);

// Fields the connection commands may read from GET /api/status. `loaded` is false until the first status answer
// of this page load. The summary never reads keys or diagnostic paths.
// `spend.remaining_usd` is budget - spent - reserved, floored at 0, or null when no budget is set (0 or less).
export function statusSnapshot(status) {
  const raw = status && typeof status === "object" ? status : {};
  const loaded = typeof raw.model === "string" && raw.model !== "";
  const spend = raw.spend && typeof raw.spend === "object" ? raw.spend : null;
  const env = raw.env && typeof raw.env === "object" ? raw.env : null;
  const budget = spend ? number(spend.budget_usd) : null;
  const spent = spend ? number(spend.spent_usd) : null;
  const reserved = spend ? number(spend.reserved_usd) : null;
  return {
    loaded,
    configured: loaded ? raw.configured === true : false,
    key_source: ["env", "file", "memory"].includes(raw.key_source) ? raw.key_source : null,
    model: text(raw.model),
    model_source: text(raw.model_source),
    default_model: text(raw.default_model),
    supports_box: flag(raw.supports_box),
    backend: text(raw.backend),
    version: text(raw.version),
    price_per_mtok_input: number(raw.price_per_mtok_input),
    spend: spend
      ? {
          budget_usd: budget,
          spent_usd: spent,
          reserved_usd: reserved,
          live_calls: number(spend.live_calls),
          input_tokens: number(spend.input_tokens),
          rpm: number(spend.rpm),
          remaining_usd:
            budget !== null && budget > 0 && spent !== null ? Math.max(0, budget - spent - (reserved || 0)) : null,
        }
      : null,
    env: env
      ? {
          can_save: flag(env.can_save),
          perms_ok: flag(env.perms_ok),
          problem_count: Array.isArray(env.problems) ? env.problems.length : 0,
        }
      : null,
  };
}

// ---------- layers: what Escape closes ----------

// Layer names in use: "settings" (key and safety), "inspector" (the request drawer), "palette", "help" (keyboard help).
export const LAYER_NAMES = Object.freeze(["settings", "inspector", "palette", "help"]);

// The open overlays (command palette, key and safety settings, request inspector, keyboard help), newest last.
// open(name, close) returns a release function that reports whether the layer was still open. closeTop() calls the
// newest layer's close and returns its name, or null with nothing open: Escape closes one layer at a time.
export function createLayers() {
  const stack = [];
  return {
    open(name, close) {
      const entry = { name, close };
      stack.push(entry);
      return () => {
        const index = stack.indexOf(entry);
        if (index < 0) return false;
        stack.splice(index, 1);
        return true;
      };
    },
    top: () => (stack.length ? stack[stack.length - 1].name : null),
    names: () => stack.map((entry) => entry.name),
    closeTop() {
      const entry = stack[stack.length - 1];
      if (!entry) return null;
      entry.close();
      return entry.name;
    },
  };
}

// ---------- Tab wrap for dialogs ----------

export const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), ' +
  'textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

// Where Tab (or Shift+Tab when `backward`) should go so focus stays inside a dialog: the first element after the
// last, the last before the first, an edge when focus is outside the list, and null when the browser's own move
// already stays inside (or nothing can take focus).
export function trapFocus(list, active, backward = false) {
  if (!list.length) return null;
  const index = list.indexOf(active);
  if (index < 0) return backward ? list[list.length - 1] : list[0];
  if (backward) return index === 0 ? list[list.length - 1] : null;
  return index === list.length - 1 ? list[0] : null;
}

// ---------- command palette ----------

const MODIFIERS = ["Mod", "Ctrl", "Meta", "Alt", "Shift"];

// "Mod+Shift+K" -> { key: "k", mod, ctrl, meta, alt, shift }. Mod is Ctrl or Cmd. One chord, no sequences.
export function parseKeys(keys) {
  const parts = String(keys || "")
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.length) return null;
  const key = parts[parts.length - 1];
  const flags = parts.slice(0, -1);
  if (MODIFIERS.includes(key) || flags.some((flag) => !MODIFIERS.includes(flag))) return null;
  return {
    key: key.length === 1 ? key.toLowerCase() : key,
    mod: flags.includes("Mod"),
    ctrl: flags.includes("Ctrl"),
    meta: flags.includes("Meta"),
    alt: flags.includes("Alt"),
    shift: flags.includes("Shift"),
    bare: !flags.some((flag) => flag !== "Shift"),
  };
}

// The letter or digit of the physical key ("KeyN" -> "n", "Digit2" -> "2"), or null.
function physicalKey(event) {
  const code = String(event.code || "");
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  return null;
}

// Whether a keydown event is exactly this chord. A one-character symbol such as "?" matches whatever Shift state
// the keyboard layout needs to type it. With Alt (Option on a Mac) held, macOS types a composed character such as
// "˜" for Option+Shift+N, so a letter or digit chord with Alt also matches its physical key.
export function keysMatch(event, keys) {
  const chord = typeof keys === "string" ? parseKeys(keys) : keys;
  if (!chord || !event || typeof event.key !== "string") return false;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (key !== chord.key && !(chord.alt && /^[a-z0-9]$/.test(chord.key) && physicalKey(event) === chord.key))
    return false;
  const ctrl = !!event.ctrlKey,
    meta = !!event.metaKey;
  if (chord.mod ? !(ctrl || meta) : ctrl !== chord.ctrl || meta !== chord.meta) return false;
  if (!!event.altKey !== chord.alt) return false;
  const symbol = chord.key.length === 1 && !/[a-z0-9]/.test(chord.key);
  return symbol || !!event.shiftKey === chord.shift;
}

// Typing targets swallow chords that have no Ctrl, Cmd or Alt, so a shortcut never eats a typed character.
export function typingTarget(target) {
  const tag = String(target?.tagName || "").toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || target?.isContentEditable === true;
}

function availableCommand(command) {
  try {
    return command.when?.() !== false;
  } catch {
    return false;
  }
}

export function shortcutCommand(commands, event) {
  return commands.find((command) => {
    const chord = parseKeys(command.keys);
    return chord && !(chord.bare && typingTarget(event.target)) && keysMatch(event, chord) && availableCommand(command);
  });
}

// Every word must appear in the title or group. Prefer title prefixes, then word starts, then other matches.
export function searchCommands(commands, query = "") {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const ranked = [];
  for (const command of commands) {
    if (!availableCommand(command)) continue;
    const title = command.title.toLowerCase();
    const haystack = `${title} ${(command.group || "").toLowerCase()}`;
    if (!words.every((word) => haystack.includes(word))) continue;
    const tokens = title.split(/[^a-z0-9]+/);
    const rank = !words.length
      ? 2
      : title.startsWith(words[0])
        ? 0
        : words.every((word) => tokens.some((token) => token.startsWith(word)))
          ? 1
          : 2;
    ranked.push({ command, rank });
  }
  return ranked.sort((a, b) => a.rank - b.rank).map(({ command }) => command);
}

const THEME_NAMES = { system: "System (follows your device)", light: "Light", dark: "Dark" };

const dollars = (value) =>
  typeof value === "number" && Number.isFinite(value)
    ? `$${value >= 1 ? value.toFixed(2) : value.toFixed(4)}`
    : "unknown";
const whole = (value) =>
  typeof value === "number" && Number.isFinite(value) ? Math.round(value).toLocaleString("en-US") : "unknown";
const KEY_SOURCES = {
  env: "the TYPESAFE_API_KEY environment variable",
  file: ".env in the project folder",
  memory: "this server's memory (until restart)",
};

// The connection summary: model, backend and the spend guard's measured counts for this server run. The status
// snapshot never holds the key, and neither does this text.
export function connectionSummary(status) {
  if (!status?.loaded) return null;
  const lines = ["Jev Lab connection (this server run)"];
  lines.push(
    status.configured
      ? `Key: connected, from ${KEY_SOURCES[status.key_source] || "an unknown source"}`
      : "Key: not connected",
  );
  if (status.model) {
    lines.push(
      status.model_source === "selected"
        ? `Model: ${status.model} (selected for this run; a restart returns to ${status.default_model || "the default"})`
        : `Model: ${status.model} (the default)`,
    );
  }
  if (status.supports_box !== null)
    lines.push(`Box questions: ${status.supports_box ? "answered by this model" : "not answered by this model"}`);
  if (status.backend) lines.push(`Backend: ${status.backend}`);
  const spend = status.spend;
  if (spend) {
    const budget = typeof spend.budget_usd === "number" && spend.budget_usd > 0;
    lines.push(
      budget
        ? `Spent: ${dollars(spend.spent_usd)} of a ${dollars(spend.budget_usd)} budget (${dollars(spend.remaining_usd)} left), measured`
        : `Spent: ${dollars(spend.spent_usd)}, measured (no budget set)`,
    );
    lines.push(
      `Live calls: ${whole(spend.live_calls)} · input tokens: ${whole(spend.input_tokens)} · local cap ${whole(spend.rpm)}/min`,
    );
  }
  return lines.join("\n");
}

function themeMessage(preference, kept) {
  return `Theme: ${THEME_NAMES[preference] || preference}${kept === false ? ". This browser did not keep the choice, so it lasts for this page only." : ""}`;
}

// The browser supplies explicit actions for these page-wide commands. Status and links are read only on demand.
export function chromeCommands({
  path,
  url,
  status,
  theme,
  go,
  openSettings,
  setTheme,
  copy,
  openHelp,
  focusMain,
  openOfficial,
  toast,
}) {
  const changeTheme = (preference) => toast(themeMessage(preference, setTheme(preference)));
  const connection = () => statusSnapshot(status());
  return [
    ...NAV_LINKS.map(([href, label]) => ({
      id: `go_${href.slice(1) || "overview"}`,
      title: `Go to ${label}`,
      group: "Go to",
      when: () => !pageLinks([[href, label]], path())[0].current,
      run: () => go(localPath(href)),
    })),
    {
      id: "go_build",
      title: "Open the Workbench Build tab",
      group: "Go to",
      run: () => go(localPath("/workbench#build")),
    },
    { id: "open_settings", title: "Open API key and safety settings", group: "Settings", run: openSettings },
    ...THEMES.map((preference) => ({
      id: `theme_${preference}`,
      title: `Use the ${preference} theme`,
      group: "Theme",
      when: () => theme() !== preference,
      run: () => changeTheme(preference),
    })),
    {
      id: "cycle_theme",
      title: "Cycle the theme: system, light, dark",
      group: "Theme",
      run: () => changeTheme(nextTheme(theme())),
    },
    {
      id: "copy_link",
      title: "Copy this page's link",
      group: "Page",
      when: () => pageUrl(url()) !== null,
      run: () => {
        const link = pageUrl(url());
        if (link) return copy(link);
        throw new Error("This page has no link to copy.");
      },
    },
    { id: "keyboard_help", title: "Show keyboard shortcuts", group: "Help", keys: "?", run: openHelp },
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
      run: () => openOfficial(externalUrl("https://console.typesafe.ai/settings/keys")),
    },
    {
      id: "open_docs",
      title: "Open the TypeSafe docs",
      group: "TypeSafe",
      run: () => openOfficial(externalUrl("https://docs.typesafe.ai/")),
    },
    {
      id: "copy_status",
      title: "Copy the connection summary (model, backend, measured spend)",
      group: "Settings",
      when: () => connection().loaded,
      run: () => {
        const summary = connectionSummary(connection());
        if (summary) return copy(summary);
        throw new Error("The connection status has not loaded yet.");
      },
    },
    {
      id: "budget_left",
      title: "Show the budget left for this server run",
      group: "Settings",
      when: () => {
        const { loaded, spend } = connection();
        return loaded && spend !== null;
      },
      run: () => {
        const { spend } = connection();
        if (!spend) throw new Error("The spend guard has not reported yet.");
        if (!(spend.budget_usd > 0))
          toast(`No budget is set for this server run. Measured spend so far: ${dollars(spend.spent_usd)}.`);
        else if (spend.remaining_usd === null)
          toast(`Budget for this server run: ${dollars(spend.budget_usd)}. Measured spend has not been reported yet.`);
        else
          toast(
            `Budget left this server run: ${dollars(spend.remaining_usd)} of ${dollars(spend.budget_usd)} (measured; calls in flight count as spent).`,
            spend.remaining_usd === 0 ? "error" : "",
          );
      },
    },
  ];
}
