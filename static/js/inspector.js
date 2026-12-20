// The request inspector: a drawer with one call's request and response. inspect() in dialogs.js loads it.
import { load, openLayer, trapTab } from "./dialogs.js";
import { h, mount } from "./dom.js";
import { ms, num, usd } from "./format.js";
import { icon, stat } from "./icons.js";
import { copyText, toast } from "./toast.js";

// A key with its colon, a string, a literal or a number.
const TOKENS = /"(?:[^"\\]|\\.)*"(?:\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?/g;

// JSON text with its tokens in colored spans.
function highlight(json) {
  const nodes = document.createDocumentFragment();
  let end = 0;
  for (const { 0: token, index } of json.matchAll(TOKENS)) {
    if (index > end) nodes.append(json.slice(end, index));
    end = index + token.length;
    const span = document.createElement("span");
    if (token[0] === '"') span.className = token.endsWith(":") ? "j-key" : "j-str";
    else span.className = /^[tfn]/.test(token) ? "j-lit" : "j-num";
    span.textContent = token;
    nodes.append(span);
  }
  nodes.append(json.slice(end));
  return nodes;
}

let shown; // { trace, title, source, uploads }
let which = "request";
let release = null;

// Put the inspected request in the Workbench's Build tab, in a new tab so the demo keeps its place.
async function openInWorkbench() {
  const { trace, source, uploads } = shown;
  let url;
  try {
    const { HANDOFF_HASH, handoffFromTrace, writeHandoff } = await load("./handoff.js", "the Workbench link");
    url = `/workbench${HANDOFF_HASH}${writeHandoff(localStorage, await handoffFromTrace(trace, source, uploads))}`;
  } catch (e) {
    return toast(e.message, "error");
  }
  if (!window.open(url, "_blank")) location.href = url;
}

const tabs = ["request", "response"].map((name) =>
  h(
    "button",
    { class: "tab", "data-tab": name, "aria-pressed": "false", onclick: () => show(name) },
    name === "request" ? "Request" : "Response",
  ),
);
const figures = h("div", { class: "stat-row" });
const heading = h("h3");
const pre = h("pre", { tabindex: "0", role: "region", "aria-label": "Request and response JSON" });
const backdrop = h("div", { class: "drawer-backdrop", onclick: close });
const workbenchButton = h(
  "button",
  {
    class: "btn sm",
    title: "Edit and rerun this request in the Workbench, in a new tab. Its answers stay here.",
    onclick: openInWorkbench,
  },
  icon("arrow"),
  "Open in Workbench",
);
const copyButton = h(
  "button",
  {
    class: "btn ghost sm",
    title: "Copy JSON",
    onclick: () => copyText(JSON.stringify(shown.trace[which], null, 2)),
  },
  icon("copy"),
);
const closeButton = h("button", { class: "btn ghost sm", onclick: close, "aria-label": "Close" }, icon("x"));
// Closed, the drawer is inert: it sits off screen, so nothing in it may take focus or be read out.
const panel = h(
  "aside",
  {
    class: "drawer",
    role: "dialog",
    "aria-modal": "true",
    "aria-label": "Request inspector",
    inert: true,
    onkeydown: (e) => trapTab(e, panel),
  },
  h(
    "div",
    { class: "panel-head" },
    icon("code"),
    heading,
    h("div", { class: "spacer" }),
    h("div", { class: "tabs" }, tabs),
    workbenchButton,
    copyButton,
    closeButton,
  ),
  h("div", { class: "panel-head" }, figures),
  pre,
);
document.body.append(backdrop, panel);

function show(name) {
  which = name;
  for (const tab of tabs) {
    const on = tab.getAttribute("data-tab") === which;
    tab.classList.toggle("active", on);
    tab.setAttribute("aria-pressed", String(on));
  }
  pre.replaceChildren(highlight(JSON.stringify(shown.trace[which], null, 2)));
  pre.scrollTop = 0;
}

// Escape (through the layer), the backdrop and the Close button all end here. Focus goes back to the opener.
function close() {
  if (!release) return;
  panel.classList.remove("open");
  backdrop.classList.remove("open");
  panel.setAttribute("inert", "");
  const done = release;
  release = null;
  done();
}

export function openInspector(call, opener) {
  shown = call;
  const { request, meta = {} } = call.trace;
  heading.textContent = call.title;
  workbenchButton.classList.toggle("hidden", location.pathname === "/workbench" || !request?.questions);
  mount(
    figures,
    stat("model", meta.model),
    stat("questions", meta.question_count),
    stat("latency", ms(meta.latency_ms)),
    stat("input tokens", num(meta.input_tokens)),
    stat("cost", usd(meta.cost_usd), true),
  );
  show("request");
  release ||= openLayer("inspector", close, opener);
  panel.removeAttribute("inert");
  panel.classList.add("open");
  backdrop.classList.add("open");
  closeButton.focus();
}
