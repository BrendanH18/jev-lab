// Short messages at the bottom of the page.
import { $, h } from "./dom.js";

// Toasts are announced: the host is a polite live region that reads each new toast by itself, and an error toast
// is an alert, which interrupts. initChrome() adds the host up front, since a region added together with its
// first message is often not read out.
export function toastHost() {
  let host = $(".toast-host");
  if (!host) {
    host = h("div", { class: "toast-host", role: "status", "aria-live": "polite", "aria-atomic": "false" });
    document.body.append(host);
  }
  return host;
}
// Rapid actions must not stack a column of toasts over the page: the same message again restarts the timer of the one
// already shown (in place, so it isn't announced twice), and past TOAST_LIMIT the oldest notice goes first, then the
// oldest error.
const TOAST_LIMIT = 3;
const toastTimers = new WeakMap();
export function toast(message, kind = "") {
  const host = toastHost();
  const text = String(message);
  const shown = [...host.children];
  const kindOf = (el) => el.getAttribute("data-kind");
  let t = shown.find((el) => kindOf(el) === kind && el.textContent === text);
  if (!t) {
    t = h("div", { class: `toast pop ${kind}`, role: kind === "error" ? "alert" : null, "data-kind": kind }, text);
    host.append(t);
    const rest = [...host.children];
    while (rest.length > TOAST_LIMIT) {
      const old = rest.find((el) => el !== t && kindOf(el) !== "error") || rest[0];
      clearTimeout(toastTimers.get(old));
      old.remove();
      rest.splice(rest.indexOf(old), 1);
    }
  }
  clearTimeout(toastTimers.get(t));
  toastTimers.set(
    t,
    setTimeout(() => t.remove(), kind === "error" ? 7000 : 3200),
  );
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("Copied");
  } catch {
    toast("Copy failed. Select the text and copy it manually.", "error");
  }
}
