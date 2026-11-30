import {
  $,
  answerCard,
  api,
  barRow,
  callStats,
  choiceBars,
  h,
  handleError,
  icon,
  initChrome,
  inspect,
  mount,
  statusBadge,
  toast,
} from "./common.js";
import { installLab } from "./lab/env.js";
import { LAB } from "./lab/pages/reviews.js";

const S = {
  setup: null,
  review: null,
  result: null,
  policy: {},
  policyRev: 0,
  decisionTimer: null,
  pendingDecision: null,
  running: false,
  inputRev: 0,
  note2: "",
};

const TOPIC_LABELS = {
  roast_flavor: "Roast and flavor",
  freshness: "Freshness",
  packaging_shipping: "Packaging and shipping",
  delivery_timing: "Delivery timing",
  cafe_service: "Café service",
  subscription_billing: "Subscription and billing",
  equipment: "Equipment",
  other: "Other",
};
const FLAG_LABELS = {
  safety: "Safety risk",
  not_about_us: "Not about us",
  rating_mismatch: "Stars disagree with words",
};
const PRIORITY_TONE = { P1: "critical", P2: "warning", P3: "" };
const stars = (n) => "★".repeat(n) + "☆".repeat(5 - n);

async function boot() {
  await initChrome("/reviews");
  installLab(LAB);
  S.setup = await api("/api/reviews/setup");
  S.policy = { ...S.setup.policy };
  useExample(S.setup.examples[0], false);
  renderPolicy();
}

function useExample(ex, focus = true) {
  S.inputRev++;
  S.review = { stars: ex.stars, channel: ex.channel, about: ex.about || "", text: ex.text };
  S.result = null;
  renderForm();
  renderResult();
  if (focus) $("#review-form textarea").focus();
}

// The answers belong to the words they were asked about, so editing the text, channel, or subject clears them.
// The stars never reach Jev, so changing them re-decides from the same answers.
function edited(key, value) {
  S.inputRev++;
  S.review[key] = value;
  $("#run").disabled = S.running || !S.review.text.trim();
  if (S.result) {
    S.result = null;
    renderResult();
  }
}

function setStars(n) {
  S.review.stars = n;
  S.policyRev++;
  if (S.result) {
    S.result.review.stars = n;
    decideAgain();
  }
}

// ---------- review form ----------
function renderForm() {
  const r = S.review;
  const starSelect = h(
    "select",
    { class: "input", "aria-label": "Stars" },
    [5, 4, 3, 2, 1].map((n) =>
      h("option", { value: n, selected: n === r.stars, "aria-label": `${n} of 5 stars` }, `${stars(n)} ${n}`),
    ),
  );
  starSelect.addEventListener("change", () => setStars(Number(starSelect.value)));
  const channel = h(
    "select",
    { class: "input", "aria-label": "Channel" },
    Object.entries(S.setup.channels).map(([k, label]) => h("option", { value: k, selected: k === r.channel }, label)),
  );
  channel.addEventListener("change", () => edited("channel", channel.value));
  const about = h("input", {
    class: "input",
    value: r.about,
    placeholder: "A product or café (optional)",
    maxlength: 200,
  });
  about.addEventListener("input", () => edited("about", about.value));
  const text = h("textarea", { class: "input", placeholder: "What the reviewer wrote", maxlength: 2000 }, r.text);
  text.addEventListener("input", () => edited("text", text.value));

  const run = h("button", { class: "btn primary", id: "run" });
  run.addEventListener("click", check);

  mount(
    "#review-form",
    h(
      "div",
      { class: "chips" },
      S.setup.examples.map((ex) => h("button", { class: "chip", onclick: () => useExample(ex) }, ex.label)),
    ),
    h(
      "div",
      { class: "field-row" },
      h("label", { class: "field" }, h("span", {}, "Stars"), starSelect),
      h("label", { class: "field" }, h("span", {}, "Channel"), channel),
    ),
    h("label", { class: "field" }, h("span", {}, "About"), about),
    h("label", { class: "field" }, h("span", {}, "Review"), text),
    run,
  );
  syncRun();
}

function syncRun() {
  const run = $("#run");
  run.disabled = S.running || !S.review.text.trim();
  mount(run, S.running ? [h("span", { class: "spin" }), " Reading…"] : [icon("eye"), "Triage review"]);
}

// ---------- the call ----------
async function check() {
  if (S.running) return;
  if (!S.review.text.trim()) return toast("Write or pick a review first.");
  const rev = S.policyRev;
  const inputRev = S.inputRev;
  S.running = true;
  syncRun();
  try {
    const result = await api("/api/reviews/check", { review: { ...S.review }, policy: S.policy });
    if (S.inputRev !== inputRev) return;
    S.result = result;
    S.note2 = "";
    // A slider or the stars moved while the call ran: decide again with the current settings before showing anything.
    if (S.policyRev !== rev) {
      S.result.review.stars = S.review.stars;
      await decideAgain();
    } else renderResult();
  } catch (e) {
    if (S.inputRev === inputRev) handleError(e);
  } finally {
    S.running = false;
    syncRun();
    if (S.inputRev === inputRev && document.activeElement === document.body) $("#run").focus();
  }
}

// ---------- result ----------
function checkRow(c) {
  const cls = c.ok
    ? "ok"
    : c.level === "escalate"
      ? "blk"
      : c.level === "moderate" || c.level === "info"
        ? "info"
        : "no";
  const ic = c.ok
    ? "check"
    : c.level === "escalate"
      ? "alert"
      : c.level === "moderate"
        ? "eye"
        : c.level === "info"
          ? "minus"
          : "hand";
  return h(
    "div",
    { class: "check" },
    h("span", { class: cls }, icon(ic)),
    h("div", {}, h("b", {}, c.label), " ", h("span", { class: "muted" }, c.detail)),
  );
}

function answerDisclosure(result) {
  return h(
    "details",
    { open: $("#result details")?.open },
    h(
      "summary",
      { class: "muted", style: { cursor: "pointer", fontSize: "12.5px" } },
      `All ${Object.keys(result.answers).length} answers from the one call`,
    ),
    h(
      "div",
      { class: "answers", style: { marginTop: "10px" } },
      Object.entries(result.answers).map(([qid, value]) => answerCard(qid, value, result.trace.request.questions[qid])),
    ),
  );
}

function renderResult() {
  const r = S.result;
  if (!r)
    return mount(
      "#result",
      h("div", { class: "empty" }, "Pick or write a review and triage it. One call answers every question at once."),
    );
  const t = r.triage;
  const ev = t.evidence;
  const p = r.policy;
  const focusDisclosure = document.activeElement?.matches("#result summary, #retry-decision");
  const legend = (qid, value) => (r.answers[qid]?.legend || {})[String(Math.round(value))] || "";

  mount(
    "#result",
    h(
      "div",
      { class: "panel-head" },
      icon("eye"),
      h("h2", {}, "Review decision"),
      h("div", { class: "spacer" }),
      callStats(r.meta, () => inspect(r.trace, "Reviews · one Jev request")),
    ),
    h(
      "div",
      { class: "panel-body grid", style: { gap: "16px" } },
      h(
        "div",
        { class: "decision" },
        statusBadge(t.action, t.action_label, "lg"),
        h("span", { class: "team" }, t.team_label),
        h("span", { class: `badge ${PRIORITY_TONE[t.priority] || ""}` }, t.priority),
        t.flags.map((f) => h("span", { class: "badge accent" }, icon("alert"), FLAG_LABELS[f] || f)),
        h("div", { style: { flex: 1 } }),
        h("span", { class: "redecide-note" }, S.note2),
      ),
      h(
        "ul",
        { class: "reasons" },
        t.reasons.map((x) => h("li", {}, x)),
        h(
          "li",
          {},
          t.auto_reply_allowed ? "A public auto-reply is allowed: the thank-you template." : "No public auto-reply.",
        ),
      ),
      h(
        "div",
        { class: "result-grid" },
        h(
          "div",
          { class: "checks" },
          h("div", { class: "section-label" }, "Checks · plain code"),
          t.checks.map(checkRow),
        ),
        h(
          "div",
          { class: "grid", style: { gap: "14px" } },
          h(
            "div",
            {},
            h("div", { class: "section-label" }, "Judgments · Noul"),
            h(
              "div",
              { class: "bars" },
              barRow("Safety or health risk", ev.safety, { top: ev.safety >= p.safety_at }),
              barRow("About Harbor Coffee Co.", ev.about_us, { top: ev.about_us >= p.about_us_min }),
              barRow("Wants a reply", ev.wants_reply, { top: ev.wants_reply >= p.wants_reply_at }),
            ),
          ),
          h(
            "div",
            {},
            h("div", { class: "section-label" }, `Severity · Score ${ev.severity.toFixed(2)} / 3`),
            h("div", { class: "scale-note" }, legend("severity", ev.severity)),
          ),
          h(
            "div",
            {},
            h("div", { class: "section-label" }, `Tone of the words · Score ${ev.tone.toFixed(2)} / 4`),
            h("div", { class: "scale-note" }, legend("tone", ev.tone)),
            h(
              "div",
              { class: "scale-note" },
              `${stars(ev.stars)} is level ${ev.stars - 1} of 4 · ${ev.rating_gap.toFixed(2)} levels apart`,
            ),
          ),
          h(
            "div",
            {},
            h("div", { class: "section-label" }, "Topic · Choice"),
            choiceBars(r.answers.topic, TOPIC_LABELS, 3),
          ),
        ),
      ),
      answerDisclosure(r),
    ),
  );
  if (focusDisclosure) $("#result summary").focus();
}

// ---------- policy: re-decide without a call ----------
function renderPolicy() {
  const els = {};
  const set = (key, value) => {
    // in place, so a slider being dragged is not rebuilt under the pointer
    S.policy[key] = value;
    els[key].input.value = value;
    els[key].out.textContent = els[key].fmt(value);
  };
  const slider = (key, label, min, max, step, fmt = (v) => v.toFixed(2)) => {
    const out = h("output", {}, fmt(S.policy[key]));
    const input = h("input", {
      id: `policy-${key}`,
      type: "range",
      min,
      max,
      step,
      value: S.policy[key],
      "aria-label": label,
    });
    els[key] = { input, out, fmt };
    input.addEventListener("input", () => {
      set(key, Number(input.value));
      // P1 never sits below P2 (jev/reviews.py enforces it too): moving one cut past the other moves both.
      if (key === "p1_at" && S.policy.p1_at < S.policy.p2_at) set("p2_at", S.policy.p1_at);
      if (key === "p2_at" && S.policy.p2_at > S.policy.p1_at) set("p1_at", S.policy.p2_at);
      S.policyRev++;
      if (S.result) redecide(S.result, S.policyRev);
    });
    return h("div", { class: "slider" }, h("label", { class: "name", for: input.id }, label), input, out);
  };
  mount(
    "#policy",
    h("div", { class: "section-label" }, "Judgment thresholds"),
    slider("safety_at", "Escalate a safety risk at P ≥", 0, 1, 0.05),
    slider("about_us_min", "Moderate when about us is below P", 0, 1, 0.05),
    slider("wants_reply_at", "Reviewer wants a reply at P ≥", 0, 1, 0.05),
    h("div", { class: "divider" }),
    h("div", { class: "section-label" }, "Priority and actions"),
    slider("p1_at", "P1 at severity ≥", 0, 3, 0.1, (v) => v.toFixed(1)),
    slider("p2_at", "P2 and a reply at severity ≥", 0, 3, 0.1, (v) => v.toFixed(1)),
    slider("mismatch_gap", "Stars and words disagree at a gap ≥", 0.5, 4, 0.25),
    slider("thank_tone_at", "Thank-you template at tone ≥", 0, 4, 0.1, (v) => v.toFixed(1)),
    h(
      "button",
      { class: "btn sm ghost", onclick: () => applyPolicy(S.setup.policy) },
      icon("reset"),
      "Reset to defaults",
    ),
  );
}

// A whole new policy at once (the Reset button): redraw the sliders and re-decide.
function applyPolicy(next) {
  S.policy = { ...next };
  S.policyRev++;
  renderPolicy();
  $("#policy button").focus();
  if (S.result) redecide(S.result, S.policyRev);
}

// Apply the current policy and stars to the current answers. A response is dropped when the policy or the
// result changed while it was in flight; the newer change has its own request.
async function decideAgain() {
  clearTimeout(S.decisionTimer);
  const r = S.result;
  const rev = S.policyRev;
  if (!r || (S.pendingDecision?.result === r && S.pendingDecision.revision === rev)) return;
  const pending = { result: r, revision: rev };
  S.pendingDecision = pending;
  try {
    const out = await api("/api/reviews/decide", { answers: r.answers, review: r.review, policy: S.policy });
    if (S.result !== r || S.policyRev !== rev) return;
    Object.assign(r, { triage: out.triage, policy: out.policy });
    S.note2 = `Re-decided in ${out.compute_ms} ms · no Jev call`;
    renderResult();
  } catch (e) {
    if (S.result !== r || S.policyRev !== rev) return;
    handleError(e);
    const focusSummary = document.activeElement?.matches("#result summary");
    const focusRetry = document.activeElement?.matches("#retry-decision");
    mount(
      "#result",
      h(
        "div",
        { class: "panel-body grid" },
        h("p", { role: "status" }, "The current decision could not be calculated. Your review answers are available."),
        h("button", { class: "btn", id: "retry-decision", onclick: decideAgain }, "Retry decision without a Jev call"),
        callStats(r.meta, () => inspect(r.trace, "Reviews · one Jev request")),
        answerDisclosure(r),
      ),
    );
    if (focusSummary) $("#result summary").focus();
    else if (focusRetry) $("#retry-decision").focus();
  } finally {
    if (S.pendingDecision === pending) S.pendingDecision = null;
  }
}
function redecide(result, revision) {
  clearTimeout(S.decisionTimer);
  S.decisionTimer = setTimeout(() => {
    if (result === S.result && revision === S.policyRev) decideAgain();
  }, 120);
}

boot().catch(handleError);
