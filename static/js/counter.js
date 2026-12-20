import { api, handleError } from "./api.js";
import { initChrome } from "./chrome.js";
import { inspect } from "./dialogs.js";
import { $, debounce, focusLost, h, mount } from "./dom.js";
import { callStats } from "./icons.js";

// draft: the customer message being typed. It survives re-renders and failed sends; a sent turn or a new chat clears it.
const S = {
  setup: null,
  policy: {},
  transcript: [],
  turns: [],
  decisions: [],
  sample: null,
  running: false,
  rev: 0,
  replay: "ready",
  note: "",
  draft: "",
};

function reset(sample, focus = true) {
  S.rev++;
  Object.assign(S, { transcript: [], turns: [], decisions: [], sample, replay: "ready", note: "", draft: "" });
  render();
  if (focus) $("#compose textarea").focus();
}
// The example chips, then "New chat".
function renderSamples() {
  mount(
    "#samples",
    S.setup.examples.map((ex) =>
      h("button", { class: "chip", disabled: S.running, onclick: () => reset(ex) }, ex.label),
    ),
    h("button", { class: "chip", disabled: S.running, onclick: () => reset(null) }, "New chat"),
  );
}
function turnNode(i) {
  const t = S.turns[i];
  return h(
    "div",
    { class: "chat-turn" },
    h("b", {}, `Customer · turn ${i + 1}`),
    h("p", {}, S.transcript[i * 2].text),
    h("b", {}, "Bot · fixed template"),
    h("p", {}, S.transcript[i * 2 + 1].text),
    h("p", { class: "muted" }, `Current policy: ${S.decisions[i].action} · ${S.decisions[i].reason}`),
    callStats(t.meta, () => inspect(t.trace, `Counter · turn ${i + 1}`)),
  );
}
// The chat turns, oldest first.
function renderChat() {
  if (!S.turns.length)
    return mount(
      "#chat",
      h("p", { class: "empty" }, "Pick a sample and step through it, or write a customer message."),
    );
  mount(
    "#chat",
    S.turns.map((_, i) => turnNode(i)),
  );
}
function stopReason() {
  if (S.turns.at(-1)?.decisions.at(-1)?.action === "handoff")
    return "This chat was handed to a person. Start a new chat.";
  if (S.turns.length >= 20) return "This chat reached its 20-turn limit. Start a new chat.";
  if (S.replay === "ready" && S.decisions.at(-1)?.action === "handoff")
    return "The current policy hands this chat to a person. Adjust the policy or start a new chat.";
  return "";
}
function syncCompose() {
  const reason = stopReason();
  const stopped = S.running || Boolean(reason);
  const sendBlocked = stopped || S.replay !== "ready";
  const input = $("#compose textarea");
  const moveDraftFocus = stopped && document.activeElement === input;
  input.disabled = stopped;
  $("#send-turn").disabled = sendBlocked || !S.draft.trim();
  const next = $("#sample-turn");
  if (next) next.disabled = sendBlocked;
  const hint = $("#compose-hint");
  const message =
    reason ||
    {
      ready: "Up to 20 customer turns, 2,000 characters each. Each send makes one live call.",
      pending: "Checking this chat under the current policy…",
      failed: "Policy replay failed. Retry to check whether this chat can continue.",
    }[S.replay];
  if (hint.textContent !== message) hint.textContent = message;
  if (moveDraftFocus) hint.focus();
  $("#retry-policy").hidden = S.replay !== "failed";
  $("#retry-policy button").disabled = S.running;
}
function renderCompose() {
  const input = h("textarea", {
    class: "input",
    maxlength: 2000,
    "aria-label": "Customer message",
    "aria-describedby": "compose-hint",
  });
  input.value = S.draft;
  input.addEventListener("input", () => {
    S.draft = input.value;
    syncCompose();
  });
  const send = h(
    "button",
    { id: "send-turn", class: "btn primary", onclick: () => run(input.value, true) },
    S.running ? "Reading…" : "Send customer turn",
  );
  const next = S.sample?.turns[S.turns.length];
  mount(
    "#compose",
    h("p", { class: "muted", id: "compose-hint", role: "status", tabindex: -1 }),
    h(
      "span",
      { id: "retry-policy", hidden: true },
      h("button", { class: "btn sm", onclick: retryReplay }, "Retry policy replay"),
    ),
    next
      ? h("button", { class: "btn", id: "sample-turn", onclick: () => run(next) }, `Next sample turn: ${next}`)
      : null,
    input,
    send,
  );
  syncCompose();
}
function render() {
  renderSamples();
  renderChat();
  renderCompose();
  renderResult();
}
async function run(text, typed = false) {
  if (!text.trim() || S.running || S.replay !== "ready" || stopReason()) return;
  const rev = S.rev;
  S.running = true;
  render();
  const transcript = [...S.transcript, { speaker: "customer", text }];
  try {
    const r = await api("/api/counter/turn", {
      transcript,
      turn_answers: S.turns.map((t) => t.answers),
      policy: S.policy,
    });
    // The sent reply belongs to the policy used by this call. Subsequent replay never rewrites it.
    S.turns.push(r);
    S.transcript = [...transcript, { speaker: "bot", text: r.decisions.at(-1).text }];
    S.decisions = r.decisions;
    if (typed) S.draft = "";
    const needsReplay = rev !== S.rev;
    S.rev++;
    S.note = "";
    if (needsReplay) {
      S.replay = "pending";
      void decideAgain(S.rev);
    }
  } catch (e) {
    handleError(e);
  } finally {
    S.running = false;
    render();
    if (focusLost()) {
      const target = stopReason() ? $("#samples button:last-child") : $("#compose textarea");
      target.focus();
    }
  }
}
async function decideAgain(rev) {
  // A queued or in-flight replay belongs only to the chat and policy that scheduled it.
  if (rev !== S.rev) return;
  try {
    const r = await api("/api/counter/decide", { turn_answers: S.turns.map((t) => t.answers), policy: S.policy });
    if (rev !== S.rev) return;
    S.decisions = r.decisions;
    S.replay = "ready";
    S.note = `Re-decided in ${r.compute_ms} ms · no Jev call`;
    renderChat();
    renderResult();
    syncCompose();
  } catch (e) {
    if (rev !== S.rev) return;
    S.replay = "failed";
    syncCompose();
    handleError(e);
  }
}
const redecide = debounce(decideAgain, 120);
function policyChanged() {
  S.rev++;
  if (!S.turns.length) return;
  S.replay = "pending";
  syncCompose();
  redecide(S.rev);
}
function retryReplay() {
  S.replay = "pending";
  $("#compose-hint").focus();
  syncCompose();
  void decideAgain(S.rev);
}
// Sets the whole policy (the Reset button) and re-decides, as moving the sliders does.
function applyPolicy(next) {
  S.policy = { ...next };
  policyChanged();
  renderPolicy();
  $("#policy button").focus();
}
function renderPolicy() {
  const fields = [
    ["person_at", "Ask for a person at P ≥", 1, 0.05],
    ["frustration_at", "Frustration at score ≥", 4, 0.1],
    ["streak_turns", "Consecutive frustrated turns", 20, 1],
    ["missed_at", "Missed the point at P ≥", 1, 0.05],
    ["missed_turns", "Total missed turns", 20, 1],
    ["intent_min", "Clarify below intent P", 1, 0.05],
    ["resolved_at", "Close at resolved P ≥", 1, 0.05],
  ];
  mount(
    "#policy",
    fields.map(([key, label, max, step]) => {
      const out = h("output", {}, String(S.policy[key]));
      const input = h("input", {
        id: `policy-${key}`,
        type: "range",
        min: key.endsWith("turns") ? 1 : 0,
        max,
        step,
        value: S.policy[key],
        "aria-label": label,
      });
      input.addEventListener("input", () => {
        S.policy[key] = Number(input.value);
        out.textContent = input.value;
        policyChanged();
      });
      return h("div", { class: "slider" }, h("label", { for: input.id }, label), input, out);
    }),
    h("button", { class: "btn sm", onclick: () => applyPolicy(S.setup.policy) }, "Reset policy"),
  );
}
// The chart's lines in order. counter.css gives each its color, and MARKS its shape, so color is never the only cue.
const SERIES = [
  ["asks_for_person", "Asks for a person", "person_at", 1],
  ["frustration", "Frustration, out of 4", "frustration_at", 4],
  ["missed", "Missed the point", "missed_at", 1],
  ["resolved", "Resolved", "resolved_at", 1],
  ["intent_prob", "Top intent", "intent_min", 1],
];
const MARKS = [
  "M-4 0a4 4 0 1 0 8 0a4 4 0 1 0 -8 0z",
  "M-4 -4h8v8h-8z",
  "M0 -5l5 9h-10z",
  "M0 -5.5l5.5 5.5l-5.5 5.5l-5.5 -5.5z",
  "M-1.5 -5h3v3.5h3.5v3h-3.5v3.5h-3v-3.5h-3.5v-3h3.5z",
];
function svg(tag, attrs, ...children) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}
const mark = (series, x, y) => svg("path", { class: "mark", d: MARKS[series], transform: `translate(${x} ${y})` });

function chart() {
  // Drawn at the panel's width, so the labels keep their size on a phone.
  const width = Math.max(280, $("#result").clientWidth - 32 || 520);
  const right = width - 12;
  const x = (i) => 44 + (i * (right - 56)) / Math.max(1, S.decisions.length - 1);
  const y = (v) => 215 - v * 190;
  const label = (at, top, text, anchor = "middle") => svg("text", { x: at, y: top, "text-anchor": anchor }, text);
  return svg(
    "svg",
    {
      class: "chart",
      viewBox: `0 0 ${width} 270`,
      role: "img",
      "aria-label": "Judgments per customer turn; dashed lines are policy cuts",
    },
    svg("path", { class: "axis", d: `M32 20V215H${right}` }),
    ...[0, 0.5, 1].map((v) => label(24, y(v) + 4, String(v), "end")),
    ...SERIES.map(([key, , cut, scale], n) => {
      const points = S.decisions.map((d, i) => [x(i), y(d.evidence[key] / scale)]);
      const at = y(S.policy[cut] / scale);
      return svg(
        "g",
        { class: `series-${n + 1}` },
        svg("path", { class: "cut", d: `M32 ${at}H${right}` }),
        svg("polyline", { class: "trend", points: points.join(" ") }),
        ...points.map((point) => mark(n, ...point)),
      );
    }),
    ...S.decisions.map((_, i) => label(x(i), 236, String(i + 1))),
    label(width / 2, 262, "Customer turn · dashed = cut"),
  );
}

function renderResult() {
  if (!S.turns.length) return mount("#result", h("p", { class: "empty" }, "Judgments appear after your first call."));
  const cost = S.turns.reduce((n, t) => n + (t.meta.cost_usd || 0), 0);
  const latency = S.turns.reduce((n, t) => n + t.meta.latency_ms, 0);
  mount(
    "#result",
    chart(),
    h(
      "div",
      { class: "legend" },
      SERIES.map(([, name, cut], n) =>
        h(
          "span",
          {},
          svg(
            "svg",
            { class: `chart series-${n + 1}`, viewBox: "0 0 24 12", "aria-hidden": "true" },
            svg("path", { class: "trend", d: "M0 6H24" }),
            mark(n, 12, 6),
          ),
          `${name} · cut ${S.policy[cut]}`,
        ),
      ),
    ),
    h("p", {}, `${S.turns.length} calls · $${cost.toFixed(6)} · ${latency.toFixed(0)} ms total`),
    S.note ? h("p", { class: "muted" }, S.note) : null,
    S.decisions.map((d, i) =>
      h(
        "p",
        {},
        `Turn ${i + 1}: ${d.action} · ${d.reason} Streak ${d.streak}, misses ${d.misses}.`,
        h(
          "small",
          { class: "muted" },
          ` Person ${d.evidence.asks_for_person.toFixed(2)} · frustration ${d.evidence.frustration.toFixed(2)}/4 · missed ${d.evidence.missed.toFixed(2)} · resolved ${d.evidence.resolved.toFixed(2)} · intent ${d.evidence.intent_prob.toFixed(2)}`,
        ),
      ),
    ),
  );
}
async function boot() {
  initChrome();
  S.setup = await api("/api/counter/setup");
  S.policy = { ...S.setup.policy };
  reset(S.setup.examples[0], false);
  renderPolicy();
  window.addEventListener("resize", debounce(renderResult, 120));
}
boot().catch(handleError);
