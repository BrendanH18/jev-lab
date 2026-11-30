import { $, api, callStats, debounce, h, handleError, initChrome, inspect, mount } from "./common.js";
import { installLab } from "./lab/env.js";
import { LAB } from "./lab/pages/counter.js";

// draft: the customer message being typed. It survives re-renders and failed sends; a sent turn or a new chat clears it.
const S = {
  setup: null,
  policy: {},
  transcript: [],
  turns: [],
  decisions: [],
  sample: null,
  sampleTurn: 0,
  replay: "",
  running: false,
  rev: 0,
  note: "",
  draft: "",
};

function reset(sample, focus = true) {
  S.rev++;
  Object.assign(S, {
    transcript: [],
    turns: [],
    decisions: [],
    sample,
    sampleTurn: 0,
    replay: "",
    note: "",
    draft: "",
  });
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
    S.replay ? null : h("p", { class: "muted" }, `Current policy: ${S.decisions[i].action} · ${S.decisions[i].reason}`),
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
  if (!S.replay && S.decisions.at(-1)?.action === "handoff")
    return "The current policy hands this chat to a person. Adjust the policy or start a new chat.";
  return "";
}
function syncCompose() {
  const reason = stopReason();
  const stopped = S.running || Boolean(reason);
  $("#compose textarea").disabled = Boolean(reason);
  $("#send-turn").disabled = stopped || Boolean(S.replay) || !S.draft.trim();
  const next = $("#sample-turn");
  if (next) next.disabled = stopped || Boolean(S.replay);
  const replayHint =
    S.replay === "failed"
      ? "Retry the policy under Judgments over time before sending another turn."
      : S.replay
        ? "Checking previous turns against the current policy before another send."
        : "";
  $("#compose-hint").textContent =
    reason || replayHint || "Up to 20 customer turns, 2,000 characters each. Each send makes one live call.";
}
function renderCompose() {
  const previous = $("#compose textarea");
  const selection =
    previous && document.activeElement === previous ? [previous.selectionStart, previous.selectionEnd] : null;
  const input = h("textarea", {
    class: "input",
    "aria-label": "Customer message",
    "aria-describedby": "compose-hint",
  });
  input.value = S.draft;
  input.addEventListener("input", () => {
    S.draft = input.value;
    input.setCustomValidity("");
    syncCompose();
  });
  const send = h(
    "button",
    { id: "send-turn", class: "btn primary", onclick: () => run(input.value, true) },
    S.running ? "Reading…" : "Send customer turn",
  );
  const next = S.sample?.turns[S.sampleTurn];
  mount(
    "#compose",
    h("p", { class: "muted", id: "compose-hint" }),
    next
      ? h("button", { class: "btn", id: "sample-turn", onclick: () => run(next) }, `Next sample turn: ${next}`)
      : null,
    input,
    send,
  );
  syncCompose();
  if (selection && !input.disabled) {
    input.focus({ preventScroll: true });
    input.setSelectionRange(...selection);
  }
}
function render() {
  renderSamples();
  renderChat();
  renderCompose();
  renderResult();
}
async function run(text, typed = false) {
  if (!text.trim() || S.running || S.replay || stopReason()) return;
  if (typed) {
    const input = $("#compose textarea");
    input.setCustomValidity([...text].length > 2000 ? "Use 2,000 characters or fewer for this turn." : "");
    if (!input.reportValidity()) return;
  }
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
    if (!typed) S.sampleTurn++;
    else if (S.draft === text) S.draft = "";
    const policyChanged = rev !== S.rev;
    S.rev++;
    S.note = "";
    if (policyChanged) {
      S.replay = "pending";
      await decideAgain();
    }
  } catch (e) {
    handleError(e);
  } finally {
    S.running = false;
    render();
    if (document.activeElement === document.body) {
      const target = stopReason() ? $("#samples button:last-child") : $("#compose textarea");
      target.focus();
    }
  }
}
async function decideAgain() {
  const rev = S.rev;
  if (!S.turns.length) return;
  try {
    const r = await api("/api/counter/decide", { turn_answers: S.turns.map((t) => t.answers), policy: S.policy });
    if (rev !== S.rev) return;
    S.decisions = r.decisions;
    S.replay = "";
    S.note = `Re-decided in ${r.compute_ms} ms · no Jev call`;
    renderChat();
    renderResult();
    syncCompose();
  } catch (e) {
    if (rev !== S.rev) return;
    S.replay = "failed";
    renderResult();
    syncCompose();
    handleError(e);
  }
}
const redecide = debounce((rev) => {
  if (rev === S.rev) decideAgain();
}, 120);

function changedPolicy() {
  S.rev++;
  if (!S.turns.length) return;
  S.replay = "pending";
  renderChat();
  renderResult();
  syncCompose();
  redecide(S.rev);
}
// Sets the whole policy (the Reset button) and re-decides, as moving the sliders does.
function applyPolicy(next) {
  S.policy = { ...next };
  renderPolicy();
  $("#policy button").focus();
  changedPolicy();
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
        changedPolicy();
      });
      return h("div", { class: "slider" }, h("label", { for: input.id }, label), input, out);
    }),
    h("button", { class: "btn sm", onclick: () => applyPolicy(S.setup.policy) }, "Reset policy"),
  );
}
function renderResult() {
  if (!S.turns.length) return mount("#result", h("p", { class: "empty" }, "Judgments appear after your first call."));
  if (S.replay)
    return mount(
      "#result",
      h(
        "p",
        { role: "status" },
        S.replay === "failed" ? "Could not apply the current policy." : "Applying the current policy…",
      ),
      S.replay === "failed"
        ? h("button", { class: "btn", onclick: changedPolicy }, "Retry policy without a Jev call")
        : null,
    );
  const series = [
    ["asks_for_person", "Asks for a person", "person_at", 1, "#9966cc"],
    ["frustration", "Frustration / 4", "frustration_at", 4, "#d05a40"],
    ["missed", "Missed the point", "missed_at", 1, "#b18a19"],
    ["resolved", "Resolved", "resolved_at", 1, "#21856a"],
    ["intent_prob", "Top intent", "intent_min", 1, "#377cbd"],
  ];
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 520 280");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "Judgments per customer turn; dashed lines are policy cuts");
  const add = (tag, attrs, text = "") => {
    const el = document.createElementNS(ns, tag);
    Object.entries(attrs).forEach(([k, v]) => el.setAttribute(k, v));
    el.textContent = text;
    svg.append(el);
  };
  const x = (i) => 40 + (i * 450) / Math.max(1, S.decisions.length - 1);
  const y = (v) => 215 - v * 190;
  add("path", { d: "M40 20V215H500", fill: "none", stroke: "currentColor" });
  [0, 0.5, 1].forEach((v) => add("text", { x: 4, y: y(v), fill: "currentColor", "font-size": 12 }, String(v)));
  series.forEach(([key, label, cut, scale, color]) => {
    add("line", {
      x1: 40,
      x2: 500,
      y1: y(S.policy[cut] / scale),
      y2: y(S.policy[cut] / scale),
      stroke: color,
      "stroke-dasharray": "5 5",
      opacity: 0.6,
    });
    add("polyline", {
      points: S.decisions.map((d, i) => `${x(i)},${y(d.evidence[key] / scale)}`).join(" "),
      fill: "none",
      stroke: color,
      "stroke-width": 2,
    });
    S.decisions.forEach((d, i) => add("circle", { cx: x(i), cy: y(d.evidence[key] / scale), r: 3, fill: color }));
  });
  S.decisions.forEach((_, i) => add("text", { x: x(i), y: 238, fill: "currentColor", "font-size": 12 }, String(i + 1)));
  add("text", { x: 180, y: 268, fill: "currentColor", "font-size": 12 }, "Customer turn · dashed = cut");
  const cost = S.turns.reduce((n, t) => n + (t.meta.cost_usd || 0), 0);
  const latency = S.turns.reduce((n, t) => n + t.meta.latency_ms, 0);
  mount(
    "#result",
    svg,
    h(
      "div",
      { class: "chips" },
      series.map(([, label, , , color]) => h("span", { style: { color } }, label)),
    ),
    h("p", {}, `${S.turns.length} calls · $${cost.toFixed(6)} · ${latency.toFixed(0)} ms total`),
    h("p", { class: "muted" }, S.note),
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
  await initChrome("/counter");
  installLab(LAB);
  S.setup = await api("/api/counter/setup");
  S.policy = { ...S.setup.policy };
  reset(S.setup.examples[0], false);
  renderPolicy();
}
boot().catch(handleError);
