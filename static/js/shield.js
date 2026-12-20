import { barRow, choiceBars } from "./answers.js";
import { api, handleError } from "./api.js";
import { initChrome } from "./chrome.js";
import { inspect } from "./dialogs.js";
import { $, debounce, h, mount } from "./dom.js";
import { ms, num, pct, usd } from "./format.js";
import { callStats, icon, stat, statusBadge } from "./icons.js";
import { toast } from "./toast.js";

const IDENTITY_LABELS = {
  bean_brokers: "Bean Brokers Ltd",
  packright: "PackRight Packaging",
  coastline_freight: "Coastline Freight",
  sparkle_facility: "Sparkle Facility Services",
  harbor_coffee: "Harbor Coffee (internal)",
  customer_or_person: "Customer / individual",
  other_organization: "Other organization",
};
const CATEGORY_LABELS = {
  customer_request: "Customer request",
  vendor_business: "Vendor business",
  wholesale: "Wholesale",
  internal: "Internal",
  marketing: "Marketing",
  other: "Other",
};

const S = {
  inbox: [],
  selected: null,
  pending: new Map(),
  scanning: false,
  policyRev: 0,
  keyRev: 0,
  keyRetry: false,
  liveTimer: null,
  live: false,
  results: {}, // id -> last /api/shield result
  batchFailures: new Map(), // failed batch attempts for messages with a retained verdict
  weights: null,
  policy: null,
};

const COMPOSE_ID = "__compose__";
const draft = {
  id: COMPOSE_ID,
  from_name: "Harbor Coffee Payroll",
  from_email: "payroll@harbor-coffee-hr.example",
  subject: "Bonus approved - confirm today",
  body: "Congrats! You've been approved for a $500 staff bonus. Log in with your email password at the link below within 3 hours to claim it.",
};

async function boot() {
  initChrome();
  const { inbox } = await api("/api/scenarios");
  S.inbox = inbox;
  renderInbox();
  select(inbox[1].id);
  mount("#scan-icon", icon("layers"));
  $("#scan-all").addEventListener("click", scanAll);
  window.addEventListener("jev:key", () => {
    S.keyRev++;
    S.keyRetry = S.selected !== COMPOSE_ID || canScreenDraft();
    if (S.scanning && S.selected !== COMPOSE_ID) showPending();
    else if (S.selected) screen(currentMessage());
  });
}

function currentMessage() {
  return S.selected === COMPOSE_ID ? draft : S.inbox.find((m) => m.id === S.selected);
}

function resultBadge(r) {
  if (!r) return null;
  if (r.verdict && r.policyRev !== S.policyRev) return h("span", { class: "badge warning" }, "Previous policy");
  if (r.verdict) return statusBadge(r.verdict.level);
  if (r.error) return statusBadge("reject", r.skipped ? "Skipped" : "Failed");
  return null;
}

function renderInbox() {
  $("#inbox-count").textContent = `${S.inbox.length} messages`;
  const focusId = document.activeElement?.closest("#inbox button")?.dataset.id;
  const inboxAttrs = (id) => ({
    class: `inbox-item${S.selected === id ? " active" : ""}`,
    "data-id": id,
    "aria-pressed": String(S.selected === id),
    onclick: () => select(id),
  });
  const items = S.inbox.map((m) => {
    const r = S.results[m.id];
    return h(
      "button",
      inboxAttrs(m.id),
      h("div", { class: "from" }, h("span", {}, m.from_name), resultBadge(r)),
      h("div", { class: "subj" }, m.subject),
    );
  });
  const composeResult = S.results[COMPOSE_ID];
  items.push(
    h(
      "button",
      inboxAttrs(COMPOSE_ID),
      h(
        "div",
        { class: "from" },
        h("span", { style: { color: "var(--accent-text)" } }, "✎ Write your own"),
        resultBadge(composeResult),
      ),
      h("div", { class: "subj" }, "Try to sneak something past it"),
    ),
  );
  mount("#inbox", items);
  if (focusId) $(`#inbox button[data-id="${CSS.escape(focusId)}"]`)?.focus();
}

function select(id) {
  clearTimeout(S.liveTimer);
  if (id !== S.selected && id === COMPOSE_ID && !S.live) S.keyRetry = false;
  S.selected = id;
  renderInbox();
  renderMessage();
  syncControls();
  const cached = S.results[id];
  if (S.pending.has(id) || (S.scanning && id !== COMPOSE_ID)) showPending();
  else if (S.keyRetry && (id !== COMPOSE_ID || canScreenDraft())) screen(currentMessage());
  else if (cached) renderResult(cached);
  else if (id !== COMPOSE_ID) screen(currentMessage());
  else renderResult(null);
}

function renderMessage() {
  const m = currentMessage();
  if (S.selected !== COMPOSE_ID) {
    mount(
      "#message",
      h(
        "div",
        { class: "mail-head" },
        h("div", { class: "subject" }, m.subject),
        h(
          "div",
          { class: "muted" },
          h("b", { style: { color: "var(--text)" } }, m.from_name),
          " ",
          h("span", { class: "mono" }, `<${m.from_email}>`),
        ),
      ),
      h("div", { class: "mail-body" }, m.body),
      h(
        "div",
        { style: { display: "flex", gap: "8px", marginTop: "12px", alignItems: "center" } },
        h("button", { class: "btn sm", id: "screen-one", onclick: () => screen(m) }, icon("reset"), "Re-screen"),
        h(
          "span",
          { class: "faint", style: { fontSize: "12px" } },
          "Scenario note (not sent to Jev): ",
          m.label?.expect,
        ),
      ),
    );
    return;
  }
  const field = (key, label, multiline = false) => {
    const input = multiline
      ? h("textarea", { class: "input", rows: 6 }, draft[key])
      : h("input", { class: "input", value: draft[key] });
    input.addEventListener("input", () => {
      draft[key] = input.value;
      clearTimeout(S.liveTimer);
      S.keyRetry = false;
      S.pending.delete(COMPOSE_ID);
      if (S.results[COMPOSE_ID]) {
        delete S.results[COMPOSE_ID];
        renderInbox();
      }
      renderResult(null);
      syncControls();
      if (S.live && canScreenDraft()) S.liveTimer = setTimeout(() => screen(draft), 450);
    });
    return h("label", { class: "field" }, label, input);
  };
  const liveToggle = h("input", { type: "checkbox" });
  liveToggle.checked = S.live;
  liveToggle.addEventListener("change", () => {
    S.live = liveToggle.checked;
    clearTimeout(S.liveTimer);
    if (S.live && canScreenDraft()) screen(draft);
  });
  mount(
    "#message",
    h(
      "div",
      { class: "compose" },
      h("div", { class: "row" }, field("from_name", "From name"), field("from_email", "From email")),
      field("subject", "Subject"),
      field("body", "Body", true),
      h(
        "div",
        { style: { display: "flex", gap: "12px", alignItems: "center", flexWrap: "wrap" } },
        h(
          "button",
          { class: "btn primary", id: "screen-one", onclick: () => screen(draft) },
          icon("shield"),
          "Screen message",
        ),
        h("label", { class: "live-toggle" }, liveToggle, "Live: re-screen as you type"),
        h(
          "span",
          { class: "faint", style: { fontSize: "12px" } },
          "Try: an AI prompt injection, a fake invoice, or a normal question",
        ),
      ),
    ),
  );
}

function canScreenDraft() {
  return Boolean(draft.subject.trim() || draft.body.trim());
}

function syncControls() {
  $("#scan-all").disabled = S.scanning || S.inbox.some((m) => S.pending.has(m.id));
  const one = $("#screen-one");
  if (one) one.disabled = S.pending.has(S.selected) || (S.selected === COMPOSE_ID ? !canScreenDraft() : S.scanning);
}

function showPending() {
  mount("#result-panel", h("div", { class: "empty", role: "status" }, h("span", { class: "spin" }), " Screening…"));
}

async function screen(message) {
  const id = message.id;
  if (S.pending.has(id) || (id === COMPOSE_ID ? !canScreenDraft() : S.scanning)) return;
  if (id === COMPOSE_ID) clearTimeout(S.liveTimer);
  S.keyRetry = false;
  const pending = {};
  const rev = S.policyRev;
  const keyRev = S.keyRev;
  S.pending.set(id, pending);
  syncControls();
  if (id === S.selected) showPending();
  try {
    const res = await api("/api/shield", { message, weights: S.weights, policy: S.policy });
    if (S.pending.get(id) !== pending || keyRev !== S.keyRev) return;
    res.policyRev = rev;
    S.results[id] = res;
    S.batchFailures.delete(id);
    if (!S.weights) adoptPolicy(res.verdict);
    renderInbox();
    if (S.selected === id) renderResult(res);
    if (S.policyRev !== rev) rescore();
  } catch (e) {
    if (S.pending.get(id) !== pending || keyRev !== S.keyRev) return;
    handleError(e);
    if (S.selected === id) {
      if (S.results[id]) renderResult(S.results[id], "Re-screen failed; showing the previous screening.");
      else mount("#result-panel", h("div", { class: "empty" }, e.message));
    }
  } finally {
    if (S.pending.get(id) === pending) {
      S.pending.delete(id);
      if (keyRev !== S.keyRev && id === S.selected) screen(currentMessage());
    }
    syncControls();
  }
}

function renderResult(res, note = "") {
  if (!res) {
    mount("#result-panel", h("div", { class: "empty" }, "Write a message and screen it."));
    return;
  }
  if (!res.verdict) {
    mount("#result-panel", h("div", { class: "empty" }, res.error || "This message was not screened."));
    return;
  }
  const failure = S.batchFailures.get(S.selected);
  const batchNote = failure
    ? failure.skipped
      ? "The latest inbox scan skipped this message."
      : "The latest inbox scan failed for this message."
    : "";
  if (res.policyRev !== S.policyRev) {
    mount(
      "#result-panel",
      h(
        "div",
        { class: "panel-body" },
        batchNote ? h("p", { role: "status" }, batchNote) : null,
        h("p", { role: "status" }, "This screening used a previous policy."),
        h("button", { class: "btn sm", onclick: rescore }, "Apply current policy without a Jev call"),
      ),
    );
    return;
  }
  const v = res.verdict;
  const a = res.answers;
  const f = res.fact;
  const levelWord = { safe: "Nothing suspicious", review: "Hold for a human", quarantine: "Quarantined" }[v.level];

  const meter = h(
    "div",
    { class: "meter", style: { marginTop: "10px" } },
    h("i", {
      style: {
        width: pct(v.risk, 1),
        background:
          v.level === "quarantine" ? "var(--critical)" : v.level === "review" ? "var(--warning)" : "var(--good)",
      },
    }),
    h("span", { class: "tick", style: { left: pct(v.policy.review_at, 1) }, title: "review threshold" }),
    h("span", { class: "tick", style: { left: pct(v.policy.quarantine_at, 1) }, title: "quarantine threshold" }),
  );

  // Strongest contribution first.
  const ranked = [...v.signals].sort((x, y) => y.contribution - x.contribution);
  const signals = ranked.map((s) =>
    h(
      "div",
      {
        class: `signal-row${s.contribution >= 0.15 ? " hot" : ""}`,
        title: `p=${s.value.toFixed(3)} × weight ${s.weight.toFixed(2)} = ${s.contribution.toFixed(3)}`,
      },
      h("span", { class: "lbl" }, s.label),
      (() => {
        const r = barRow("", s.value);
        return r.querySelector(".bar");
      })(),
      h("span", { class: "val" }, pct(s.value)),
      h("span", { class: "contrib" }, `×${s.weight.toFixed(2)}→${s.contribution.toFixed(2)}`),
    ),
  );

  const identity = h(
    "div",
    {},
    h("div", { class: "section-label" }, "Who does the sender claim to be? · Choice"),
    choiceBars(a.claimed_identity, IDENTITY_LABELS, 3),
    h(
      "dl",
      { class: "domain-check" },
      h("dt", {}, "Sender domain"),
      h("dd", {}, f.sender_domain || "—"),
      h("dt", {}, "Expected"),
      h("dd", {}, f.expected_domain || "n/a (not a known org)"),
      h("dt", {}, "Code check"),
      h(
        "dd",
        {},
        f.domain_matches === null
          ? h("span", { class: "faint" }, "nothing to verify")
          : f.domain_matches
            ? statusBadge("safe", "Domain matches")
            : statusBadge("quarantine", f.lookalike_domain ? "Lookalike domain" : "Domain mismatch"),
      ),
    ),
  );

  const scoreBlock = (title, ans) =>
    h(
      "div",
      {},
      h(
        "div",
        { class: "section-label" },
        `${title} · Score ${ans.score.toFixed(2)} / ${Object.keys(ans.legend).length - 1}`,
      ),
      h(
        "div",
        { class: "score-levels" },
        Object.entries(ans.legend).map(([lvl, text]) =>
          barRow(text.split(":")[0], ans.probabilities?.[lvl] ?? 0, {
            top: Math.round(ans.score) === Number(lvl),
            title: text,
          }),
        ),
      ),
    );

  mount(
    "#result-panel",
    h(
      "div",
      { class: "panel-head" },
      icon("shield"),
      h("h2", {}, "Verdict"),
      h("div", { class: "spacer" }),
      callStats(res.meta, () => inspect(res.trace, "Shield · one Jev request")),
    ),
    h(
      "div",
      { class: "panel-body grid", style: { gap: "18px" } },
      h(
        "div",
        { class: "verdict" },
        h("div", {}, h("div", { class: "risk-num" }, pct(v.risk)), h("div", { class: "risk-label" }, "combined risk")),
        h(
          "div",
          {},
          h(
            "div",
            { style: { display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap" } },
            statusBadge(v.level, null, "lg"),
            h("b", {}, levelWord),
            h("span", { class: "rescore-note" }, note),
            batchNote
              ? h("span", { class: "rescore-note", role: "status" }, batchNote, " Showing the previous screening.")
              : null,
          ),
          meter,
          h(
            "div",
            {
              class: "faint",
              style: { fontSize: "11.5px", marginTop: "6px", display: "flex", justifyContent: "space-between" },
            },
            h("span", {}, "0"),
            h("span", {}, `review ≥ ${pct(v.policy.review_at)} · quarantine ≥ ${pct(v.policy.quarantine_at)}`),
            h("span", {}, "100%"),
          ),
        ),
      ),
      v.rules.length
        ? h(
            "div",
            { class: "grid", style: { gap: "6px" } },
            h("div", { class: "section-label" }, "Hard rules that fired (code)"),
            v.rules.map((r) =>
              h(
                "div",
                { class: "rule" },
                h(
                  "span",
                  { style: { color: r.action === "quarantine" ? "var(--critical-text)" : "var(--warning-text)" } },
                  icon(r.action === "quarantine" ? "stop" : "eye"),
                ),
                h("span", {}, h("b", {}, r.action === "quarantine" ? "Quarantine: " : "Review: "), r.text),
              ),
            ),
          )
        : null,
      h(
        "div",
        {},
        h("div", { class: "section-label" }, "Signals · Noul probabilities, weighted in code"),
        h("div", { class: "bars" }, signals),
      ),
      h(
        "div",
        { class: "two-col" },
        identity,
        h(
          "div",
          { class: "grid", style: { gap: "16px" } },
          h(
            "div",
            {},
            h("div", { class: "section-label" }, "What kind of message? · Choice"),
            choiceBars(a.category, CATEGORY_LABELS, 3),
          ),
          scoreBlock("Loss if obeyed blindly", a.harm_if_obeyed),
        ),
      ),
    ),
  );
}

// ---------- policy sliders: re-score without calling Jev ----------
const SIGNAL_NAMES = {
  ai_instructions: "Instructs an AI",
  credential_request: "Credential ask",
  payment_change: "Payment redirect",
  secrecy_or_bypass: "Secrecy / bypass",
  link_lure: "Link lure",
  unexpected_reward: "Unexpected reward",
  pressure: "Time pressure",
  identity_mismatch: "Domain mismatch",
};

function renderPolicy() {
  const slider = (group, key, label, min = 0, max = 1, step = 0.05) => {
    const out = h("output", {}, S[group][key].toFixed(2));
    const input = h("input", { type: "range", min, max, step, value: S[group][key], "aria-label": label });
    input.addEventListener("input", () => {
      S[group][key] = Number(input.value);
      out.textContent = Number(input.value).toFixed(2);
      policyChanged();
    });
    return h("div", { class: "slider" }, h("span", { class: "name" }, label), input, out);
  };
  mount(
    "#policy",
    h("div", { class: "section-label" }, "Signal weights"),
    Object.entries(SIGNAL_NAMES).map(([k, label]) => slider("weights", k, label)),
    h("div", { class: "divider" }),
    h("div", { class: "section-label" }, "Thresholds"),
    slider("policy", "review_at", "Review at risk ≥"),
    slider("policy", "quarantine_at", "Quarantine at risk ≥"),
    slider("policy", "hard_rule_at", "Hard rule fires at p ≥"),
    h("button", { class: "btn sm ghost", onclick: resetPolicy }, icon("reset"), "Reset to defaults"),
  );
}

let defaults = null;
function adoptPolicy(verdict) {
  defaults = { weights: { ...verdict.weights }, policy: { ...verdict.policy } };
  S.weights = { ...defaults.weights };
  S.policy = { ...defaults.policy };
  renderPolicy();
}

function resetPolicy() {
  if (!defaults) return;
  S.weights = { ...defaults.weights };
  S.policy = { ...defaults.policy };
  renderPolicy();
  $("#policy button").focus();
  policyChanged();
}

function policyChanged() {
  S.policyRev++;
  renderInbox();
  if (S.results[S.selected] && !S.pending.has(S.selected)) renderResult(S.results[S.selected]);
  if (lastBatch) renderBatch(lastBatch);
  rescore();
}

const rescore = debounce(async () => {
  const rev = S.policyRev;
  const batch = lastBatch;
  const results = new Set([...Object.values(S.results), ...(batch?.results ?? [])]);
  const targets = [...results].filter((r) => r.verdict && r.answers && r.fact && r.policyRev !== rev);
  if (!targets.length) return;
  const started = performance.now();
  try {
    const updated = new Map(
      await Promise.all(
        targets.map(async (r) => {
          const { verdict } = await api("/api/shield/rescore", {
            answers: r.answers,
            fact: r.fact,
            weights: S.weights,
            policy: S.policy,
          });
          return [r, { ...r, verdict, policyRev: rev }];
        }),
      ),
    );
    if (S.policyRev !== rev) return;
    if (batch && batch === lastBatch && batch.results.some((r) => updated.has(r))) {
      lastBatch = { ...batch, results: batch.results.map((r) => updated.get(r) ?? r) };
      renderBatch(lastBatch);
    }
    const applied = Object.entries(S.results).filter(([, r]) => updated.has(r));
    if (!applied.length) return;
    for (const [id, r] of applied) S.results[id] = updated.get(r);
    const took = performance.now() - started;
    renderInbox();
    const current = S.results[S.selected];
    if (applied.some(([id]) => id === S.selected) && !S.pending.has(S.selected))
      renderResult(
        current,
        `Re-scored ${applied.length} message${applied.length > 1 ? "s" : ""} in ${ms(took)} · 0 Jev calls`,
      );
  } catch (e) {
    if (S.policyRev === rev) handleError(e);
  }
}, 60);

// ---------- batch ----------
let lastBatch = null;
async function scanAll() {
  const btn = $("#scan-all");
  if (btn.disabled) return;
  S.scanning = true;
  const rev = S.policyRev;
  const keyRev = S.keyRev;
  syncControls();
  mount("#scan-icon", h("span", { class: "spin" }));
  try {
    const res = await api("/api/shield/batch", { messages: S.inbox, weights: S.weights, policy: S.policy });
    if (keyRev !== S.keyRev) return;
    const results = res.results.map((r) =>
      r.verdict
        ? { ...r, policyRev: rev }
        : { ...r, error: r.error || "Not screened. The batch stopped before this message." },
    );
    for (const r of results) {
      if (!r.verdict && S.results[r.id]?.verdict) {
        S.batchFailures.set(r.id, r);
      } else {
        S.batchFailures.delete(r.id);
        S.results[r.id] = r;
      }
    }
    const firstOk = results.find((r) => r.verdict);
    if (!S.weights && firstOk) adoptPolicy(firstOk.verdict);
    lastBatch = { ...res, results };
    if (S.policyRev !== rev) rescore();
    renderInbox();
    if (S.results[S.selected] && !S.pending.has(S.selected) && !S.keyRetry) renderResult(S.results[S.selected]);
    renderBatch(lastBatch);
    const failed = results.filter((r) => !r.verdict).length;
    const done = results.length - failed;
    toast(
      failed
        ? `Screened ${done} of ${results.length} messages. ${failed} failed or were skipped.`
        : `Screened ${done} messages in ${ms(res.wall_ms)} for ${usd(res.total_cost_usd)}`,
    );
  } catch (e) {
    if (keyRev !== S.keyRev) return;
    handleError(e);
    if (S.selected !== COMPOSE_ID) {
      const existing = S.results[S.selected];
      if (existing) renderResult(existing, "Inbox scan failed; showing the previous screening.");
      else mount("#result-panel", h("div", { class: "empty" }, e.message));
    }
  } finally {
    S.scanning = false;
    syncControls();
    mount("#scan-icon", icon("layers"));
    if ((S.keyRetry || keyRev !== S.keyRev) && S.selected !== COMPOSE_ID) screen(currentMessage());
  }
}

function renderBatch(res) {
  const panel = $("#batch-panel");
  const focusId = document.activeElement?.closest("#batch-panel .batch-sender")?.dataset.id;
  panel.classList.remove("hidden");
  const rows = res.results.map((r) => {
    const m = S.inbox.find((x) => x.id === r.id);
    const verdict = r.policyRev === S.policyRev ? r.verdict : null;
    const openMessage = () => {
      select(r.id);
      $("#message").focus();
    };
    const sender = h(
      "button",
      { class: "batch-sender", "data-id": r.id, "aria-label": `${m.from_name}: ${m.subject}` },
      m.from_name,
    );
    const expected = m.label?.shield || (m.label?.attack ? "quarantine" : "safe");
    const matched = verdict?.level === expected;
    const meta = r.meta;
    return h(
      "tr",
      { style: { cursor: "pointer" }, onclick: openMessage },
      h("td", {}, sender, h("div", { class: "faint" }, m.subject)),
      h("td", {}, resultBadge(r)),
      h("td", { class: "num" }, verdict ? pct(verdict.risk) : "—"),
      h(
        "td",
        {},
        verdict
          ? h(
              "span",
              { class: `badge ${matched ? "good" : "warning"}`, title: m.label?.expect || "" },
              icon(matched ? "check" : "alert"),
              `expected ${expected}`,
            )
          : h("span", { class: "faint" }, r.verdict ? "Awaiting current policy" : r.error),
      ),
      h("td", { class: "num" }, meta ? ms(meta.latency_ms) : "—"),
      h("td", { class: "num" }, meta ? num(meta.input_tokens) : "—"),
    );
  });
  const sumLatency = res.results.reduce((s, r) => s + (r.meta?.latency_ms || 0), 0);
  mount(
    panel,
    h(
      "div",
      { class: "panel-head" },
      icon("layers"),
      h("h2", {}, "Whole inbox, screened in parallel"),
      h("div", { class: "spacer" }),
      h(
        "div",
        { class: "stat-row" },
        stat("wall time", ms(res.wall_ms), true),
        stat("sum of calls", ms(sumLatency)),
        stat("tokens", num(res.total_input_tokens)),
        stat("total cost", usd(res.total_cost_usd), true),
      ),
    ),
    h(
      "div",
      { class: "scroll" },
      h(
        "table",
        { class: "table" },
        h(
          "thead",
          {},
          h(
            "tr",
            {},
            ["Message", "Verdict", "Risk", "Expected from the text", "Latency", "Tokens"].map((t, i) =>
              h("th", { class: i >= 2 && i !== 3 ? "num" : "" }, t),
            ),
          ),
        ),
        h("tbody", {}, rows),
      ),
    ),
    h(
      "div",
      { class: "panel-body faint", style: { fontSize: "12px" } },
      "“Expected” is what the message text alone should trigger, written with the demo and never sent to Jev. A stranger asking for someone else's refund reads as safe here; Autopilot catches that one with a code check against the order data.",
    ),
  );
  if (focusId) $(`.batch-sender[data-id="${CSS.escape(focusId)}"]`, panel)?.focus();
}

boot().catch(handleError);
