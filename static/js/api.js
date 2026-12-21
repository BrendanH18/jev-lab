// Requests to this server and the connection status they keep fresh.
import { openSettings } from "./dialogs.js";
import { $, debounce, h, mount } from "./dom.js";
import { num, usd } from "./format.js";
import { toast } from "./toast.js";

const TOKEN = document.querySelector('meta[name="jev-csrf"]')?.content || "";
let status = { configured: false };

export async function api(path, body) {
  const opts =
    body === undefined
      ? { headers: { "X-Jev-Token": TOKEN } }
      : {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Jev-Token": TOKEN },
          body: JSON.stringify(body),
        };
  // The browser's own words for a refused connection ("Failed to fetch", "Load failed") don't say what to do.
  const res = await fetch(path, opts).catch(() => {
    throw new Error("Could not reach Jev Lab. Check that it is running and try again.");
  });
  let parsed = true;
  const data = await res.json().catch(() => {
    parsed = false;
    return { error: "Invalid response from server" };
  });
  if (!res.ok || !parsed) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.reason = data.reason;
    err.data = data;
    // `shown` tells handleError() that the user has already been told.
    if (res.status === 401 && data.jev_status === 401 && !status.configured) {
      // Later, once the page has enabled the button that made the call again, so closing the dialog focuses it.
      setTimeout(() => openSettings("Connect a key to make live calls."));
      err.shown = true;
    } else if (res.status === 403 && data.reason === "token") {
      toast("Session changed. Reload the page.", "error");
      err.shown = true;
    }
    throw err;
  }
  if (body !== undefined && !path.startsWith("/api/status")) refreshStatusSoon();
  return data;
}

// Shows what went wrong, unless api() already has.
export function handleError(e) {
  console.error(e);
  if (!e.shown) toast(e.message, "error");
}

export function currentStatus() {
  return status;
}

export async function refreshStatus() {
  const before = status;
  try {
    const received = await api("/api/status");
    // A model or key change may have published newer status while this request was in flight.
    if (status !== before) return status;
    status = received;
    renderPill();
    window.dispatchEvent(new CustomEvent("jev:status", { detail: status }));
  } catch (e) {
    console.error(e);
  }
  return status;
}
const refreshStatusSoon = debounce(refreshStatus, 350);

function renderPill() {
  const pill = $("#key-pill");
  if (!pill) return;
  pill.classList.toggle("ok", status.configured);
  const s = status.spend || {};
  const parts = status.configured
    ? [
        h("span", { class: "dot" }),
        h("span", { class: "wide" }, status.model),
        h("span", { class: "spent", title: `${num(s.live_calls)} live calls` }, usd(s.spent_usd)),
      ]
    : [h("span", { class: "dot" }), h("span", {}, "Connect", h("span", { class: "wide" }, " API key"))];
  mount(pill, ...parts);
}
// The status the page came with, or the one a key or model change returns.
export function setStatus(next) {
  status = next;
  renderPill();
}
