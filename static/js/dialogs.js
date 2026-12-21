// Dialogs: their code loads the first time one opens, Escape closes only the newest, and closing one returns focus to
// what opened it.
import { $, FOCUSABLE } from "./dom.js";
import { toast } from "./toast.js";

// ---------- loading on first use ----------

const loaded = new Map();
const loading = new Map();
const failures = new Map();

// A browser may answer a second import() of a failed address from memory, so each retry asks under a new one.
async function fetchModule(file, what) {
  const failed = failures.get(file) || 0;
  try {
    const module = await import(failed ? `${file}?retry=${failed}` : file);
    loaded.set(file, module);
    return module;
  } catch (error) {
    console.error(error);
    failures.set(file, failed + 1);
    throw new Error(
      `Could not load ${what}. Check that Jev Lab is running and try again. If it still fails, reload the page.`,
    );
  } finally {
    loading.delete(file);
  }
}

// The module in `file`. `what` names it in the error a failed load throws.
export async function load(file, what) {
  if (loaded.has(file)) return loaded.get(file);
  if (!loading.has(file)) loading.set(file, fetchModule(file, what));
  return loading.get(file);
}

// Open a dialog from its module and pass it the control to return focus to, which may lose focus while the module
// loads. Clicks while it loads change nothing. Once it has loaded, the dialog opens at once.
export function openDialog(file, what, open) {
  const opener = document.activeElement;
  if (loaded.has(file)) open(loaded.get(file), opener);
  else if (!loading.has(file))
    load(file, what).then(
      (module) => open(module, opener),
      (error) => toast(error.message, "error"),
    );
}

export const openSettings = (reason = "") =>
  openDialog("./settings.js", "the settings", (module, opener) => module.openSettings(reason, opener));

// Show a call's request and response. `source` names the page in the Workbench (default: the title before " · ").
// `uploads` holds the base64 of pictures this page uploaded, since the trace leaves their bytes out and Open in
// Workbench needs them.
export const inspect = (trace, title = "Jev request", { source = title.split(" · ")[0], uploads = [] } = {}) =>
  openDialog("./inspector.js", "the request inspector", (module, opener) =>
    module.openInspector({ trace, title, source, uploads }, opener),
  );

// ---------- open dialogs ----------

const layers = []; // { name, close }, newest last

export const openLayers = () => layers.map(({ name }) => name);

// Capture phase, so the newest layer closes before a handler under it sees the key.
document.addEventListener(
  "keydown",
  (event) => {
    if (event.key !== "Escape" || event.isComposing || !layers.length) return;
    event.preventDefault();
    event.stopPropagation();
    layers.at(-1).close();
  },
  true,
);

// Register a dialog before it takes focus. The function this returns ends the layer and gives focus back.
export function openLayer(name, close, opener = document.activeElement) {
  // The menu would stay above the dialog, in the browser's top layer. Hiding it gives focus back to its Demos button.
  const menu = $("#demos-menu");
  menu?.hidePopover?.();
  // A redraw while the dialog loaded may have replaced the opener, and a link in the hidden menu can't take focus.
  // Either way, what holds focus now gets it back.
  const returnTo = opener?.isConnected && !menu?.contains(opener) ? opener : document.activeElement;
  const layer = { name, close };
  layers.push(layer);
  return () => {
    const at = layers.indexOf(layer);
    if (at < 0) return;
    layers.splice(at, 1);
    if (returnTo?.isConnected) returnTo.focus();
  };
}

// Keep Tab and Shift+Tab inside an open dialog: call from its keydown handler. The browser makes every move except
// those past the first or last control.
export function trapTab(event, container) {
  if (event.key !== "Tab") return;
  const list = [...container.querySelectorAll(FOCUSABLE)].filter((node) => node.checkVisibility?.() ?? true);
  if (!list.length) return;
  const [edge, target] = event.shiftKey ? [list[0], list.at(-1)] : [list.at(-1), list[0]];
  if (document.activeElement !== edge && list.includes(document.activeElement)) return;
  event.preventDefault();
  target.focus();
}
