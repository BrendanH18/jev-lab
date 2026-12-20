import { barRow } from "./answers.js";
import { api, handleError } from "./api.js";
import { initChrome } from "./chrome.js";
import { inspect } from "./dialogs.js";
import { $, focusLost, h, mount } from "./dom.js";
import { money, ms, pct } from "./format.js";
import { callStats, icon, statusBadge } from "./icons.js";
import { toast } from "./toast.js";

const S = { world: null, last: null, pending: null, timer: null, busy: false };

const editor = crypto.randomUUID();
let sequence = 0;

const TOOL_PREFIX = {
  refund_order: "refund.",
  reschedule_meeting: "reschedule.",
  pay_vendor: "pay.",
  create_task: "task.",
  send_info: "info.",
};
const MISSING_VALUES = new Set(["not_identified", "not_stated"]);

async function boot() {
  initChrome();
  mount("#cmd-icon", icon("bolt"));
  mount("#reset-icon", icon("reset"));
  const [{ commands }, world] = await Promise.all([api("/api/scenarios"), api("/api/dispatch/world")]);
  S.world = world;
  renderWorld();
  mount(
    "#examples",
    commands.map((c) => h("button", { class: "chip", onclick: () => useExample(c) }, c)),
  );

  const input = $("#cmd");
  input.addEventListener("input", () => {
    clearPreview();
    input.setCustomValidity([...input.value.trim()].length > 1000 ? "Use 1,000 characters or fewer." : "");
    if (input.validity.valid && $("#live").checked && input.value.trim().length > 3) {
      S.timer = setTimeout(() => ask(input.value.trim(), false), 380);
    }
  });
  input.addEventListener("keydown", (e) => {
    // A held Enter repeats, and focus returns here after an action, so a repeat must not run the next plan.
    if (e.key === "Enter" && !e.isComposing && !e.repeat) run();
  });
  $("#live").addEventListener("change", () => {
    if (!$("#live").checked) clearTimeout(S.timer);
  });
  $("#run-command").addEventListener("click", run);
  $("#reset").addEventListener("click", resetWorld);
  syncControls();
  input.focus();
}

function syncControls() {
  $("#run-command").disabled = S.busy || !$("#cmd").value.trim() || Boolean(S.last?.done);
  $("#cmd").readOnly = S.busy;
  $("#reset").disabled = S.busy;
  for (const btn of document.querySelectorAll("#examples button, #read .decision button")) btn.disabled = S.busy;
  // Once the plan offers its own action, that one is the page's primary button.
  $("#run-command").classList.toggle("primary", !$("#read .primary"));
}

// An action is over: give focus back if the button that started it was disabled or is gone.
function settle(control = "#cmd") {
  S.busy = false;
  syncControls();
  if (focusLost()) $(control).focus();
}

function clearPreview() {
  clearTimeout(S.timer);
  S.pending = null;
  S.last = null;
  mount("#cmd-status");
  mount("#read", h("div", { class: "empty" }, "Enter a command or pick an example to see its plan."));
  syncControls();
}

async function resetWorld() {
  if (S.busy) return;
  S.busy = true;
  clearPreview();
  try {
    S.world = await api("/api/dispatch/reset", {});
    renderWorld();
    toast("World reset");
  } catch (e) {
    handleError(e);
  } finally {
    settle("#reset");
  }
}

function useExample(text) {
  const input = $("#cmd");
  input.value = text;
  input.setCustomValidity("");
  clearPreview();
  input.focus();
  ask(text, false);
}

async function ask(text, execute) {
  clearTimeout(S.timer);
  if (!text || S.busy) return;
  if (S.pending?.text === text) {
    if (execute) S.pending.execute = true;
    return;
  }
  const pending = { text, execute };
  S.pending = pending;
  mount("#cmd-status", h("span", { class: "spin" }), " Reading…");
  try {
    const res = await api("/api/dispatch", { text, editor, sequence: ++sequence, execute: false });
    if (pending !== S.pending) return;
    S.last = { text, res, plan: res.plan, override: null };
    renderRead();
    if (pending.execute) await maybeExecute();
  } catch (e) {
    if (pending === S.pending) handleError(e);
  } finally {
    if (pending === S.pending) {
      S.pending = null;
      mount("#cmd-status");
      syncControls();
    }
  }
}

async function run() {
  const input = $("#cmd");
  if (!input.reportValidity()) return;
  const text = input.value.trim();
  if (!text || S.busy || S.last?.done) return;
  if (S.last?.text === text) await maybeExecute();
  else await ask(text, true);
}

async function maybeExecute() {
  const plan = S.last?.plan;
  if (!plan) return;
  if (plan.decision === "execute") await execute(plan);
  else if (plan.decision === "confirm") toast("This one needs your confirmation. See the reasons below.");
  else if (plan.decision === "clarify") toast("Jev isn't sure. Pick an option below; no new Jev call needed.");
}

async function execute(plan) {
  if (S.busy || S.last?.plan !== plan || S.last.done) return;
  S.busy = true;
  syncControls();
  try {
    const { executed, world } = await api("/api/dispatch/execute", {
      tool: plan.tool,
      exec_args: plan.exec_args,
      editor,
      preview: S.last.res.preview,
      generation: S.last.res.generation,
    });
    S.world = world;
    renderWorld(executed.kind);
    toast(executed.text);
    S.last.done = true;
    renderRead();
  } catch (e) {
    if (e.status === 400) clearPreview();
    handleError(e);
  } finally {
    settle();
  }
}

async function replan(override) {
  if (S.busy || !S.last) return;
  S.busy = true;
  syncControls();
  const merged = {
    tool: override.tool ?? S.last.override?.tool,
    args: { ...(S.last.override?.args || {}), ...(override.args || {}) },
  };
  if (override.tool) merged.args = {};
  const started = performance.now();
  try {
    const { plan, preview } = await api("/api/dispatch/replan", {
      override: merged,
      editor,
      preview: S.last.res.preview,
      generation: S.last.res.generation,
    });
    S.last.res.preview = preview;
    S.last.plan = plan;
    S.last.override = merged;
    S.last.replanMs = performance.now() - started;
    renderRead();
  } catch (e) {
    if (e.status === 400) clearPreview();
    handleError(e);
  } finally {
    settle();
  }
}

// ---------- labels ----------
function valueLabel(name, value) {
  const w = S.world;
  if (value === null || value === undefined) return "—";
  switch (name) {
    case "order":
      return w.orders[value] ? `${value} · ${w.customers[w.orders[value].customer].name}` : value;
    case "meeting":
      return w.meetings[value]?.title || value;
    case "vendor":
      return w.vendors[value]?.name || value;
    case "customer":
      return w.customers[value]?.name || value;
    case "day":
      return value.replace(/^\w/, (c) => c.toUpperCase());
    default:
      return String(value).replace(/_/g, " ");
  }
}

function renderCall(plan) {
  if (plan.tool === "none")
    return h(
      "div",
      { class: "code-call" },
      h("span", { class: "dim" }, "# no action"),
      " ",
      h("span", { class: "fn" }, "no_action"),
      "()",
    );
  const parts = [];
  Object.entries(plan.exec_args).forEach(([k, v]) => {
    if (k === "text" || v === null || v === undefined) return;
    if (parts.length) parts.push(h("span", { class: "dim" }, ", "));
    const unknown = MISSING_VALUES.has(v);
    parts.push(
      h("span", { class: "k" }, `${k}=`),
      unknown
        ? h("span", { class: "missing", title: "Jev couldn't identify this argument" }, "?")
        : h("span", { class: "val" }, typeof v === "number" ? v.toFixed(2) : `"${v}"`),
    );
  });
  return h("div", { class: "code-call" }, h("span", { class: "fn" }, plan.tool), "(", parts, ")");
}

function renderRead() {
  const { res, plan, text } = S.last;
  const meta = plan.tool_meta[plan.tool] || { label: plan.tool, risk: "none", threshold: 0 };
  const argChips = Object.entries(plan.args).map(([name, a]) => {
    const shown = a.resolved !== undefined && a.resolved !== null ? money(a.resolved) : valueLabel(name, a.value);
    return h(
      "span",
      {
        class: `arg${a.prob < meta.threshold && !a.ungated && !a.picked_by_user ? " weak" : ""}`,
        title: a.picked_by_user ? "picked by you" : "",
      },
      h("span", { class: "n" }, name),
      shown,
      h("span", { class: "p" }, a.ungated ? `score ${a.score.toFixed(2)}` : a.picked_by_user ? "you" : pct(a.prob)),
    );
  });

  const actions = [];
  if (S.last.done) actions.push(statusBadge("handled", "Executed"));
  else if (plan.decision === "execute")
    actions.push(
      h("button", { class: "btn primary", onclick: () => execute(plan) }, icon("bolt"), "Run now"),
      h("span", { class: "faint text-xs" }, "or press ", h("kbd", {}, "Enter")),
    );
  else if (plan.decision === "confirm")
    actions.push(h("button", { class: "btn primary", onclick: () => execute(plan) }, icon("check"), "Confirm & run"));

  const clarify = [];
  if (plan.decision === "clarify") {
    if (plan.tool_prob < 0.5 || plan.tool === "none") {
      clarify.push(
        h("div", { class: "section-label" }, "Which did you mean?"),
        h(
          "div",
          { class: "chips" },
          plan.tool_ranking
            .filter((t) => t.value !== "none")
            .slice(0, 3)
            .map((t) =>
              h(
                "button",
                { class: "chip", onclick: () => replan({ tool: t.value }) },
                `${plan.tool_meta[t.value].label} · ${pct(t.prob)}`,
              ),
            ),
        ),
      );
    }
    for (const name of plan.missing) {
      const options = (plan.args[name]?.options || []).filter(
        (o) => !MISSING_VALUES.has(o.value) && o.value !== "open_invoice",
      );
      clarify.push(
        h("div", { class: "section-label mt-2" }, `Which ${name}?`),
        options.length
          ? h(
              "div",
              { class: "chips" },
              options
                .slice(0, 3)
                .map((o) =>
                  h(
                    "button",
                    { class: "chip", onclick: () => replan({ args: { [name]: o.value } }) },
                    `${valueLabel(name, o.value)} · ${pct(o.prob)}`,
                  ),
                ),
            )
          : h("p", { class: "muted" }, `Add the ${name} to your command.`),
      );
    }
  }

  const prefix = TOOL_PREFIX[plan.tool];
  const fanout = Object.entries(res.answers).map(([qid, ans]) => fanoutCard(qid, ans, prefix));

  mount(
    "#read",
    h(
      "div",
      { class: "panel-head" },
      icon("code"),
      h("h2", {}, "Jev's read"),
      h("div", { class: "spacer" }),
      callStats(res.meta, () => inspect(res.trace, "Dispatch · one Jev request")),
    ),
    h(
      "div",
      { class: "panel-body grid" },
      h(
        "div",
        {},
        h("div", { class: "section-label" }, `“${text}” becomes`),
        renderCall(plan),
        h("div", { class: "args" }, argChips),
        S.last.override
          ? h(
              "p",
              { class: "faint text-xs mt-2" },
              `Re-planned from the answers Jev already gave, in ${ms(S.last.replanMs || 0)} with 0 new Jev calls.`,
            )
          : null,
      ),
      h(
        "div",
        { class: "decision" },
        h(
          "div",
          { class: "cluster" },
          statusBadge(plan.decision, null, "lg"),
          h(
            "span",
            { class: "muted" },
            `${meta.label} · ${meta.risk} risk · needs ≥ ${pct(meta.threshold)} · call confidence ${pct(plan.confidence)}`,
          ),
          h("div", { class: "spacer" }),
          actions,
        ),
        h(
          "ul",
          {},
          plan.reasons.map((r) => h("li", {}, r)),
        ),
        clarify.length ? h("div", {}, clarify) : null,
        plan.checks.length
          ? h(
              "div",
              {},
              h("div", { class: "section-label" }, "Policy checks · plain code"),
              h("div", { class: "checks" }, plan.checks.map(checkRow)),
            )
          : null,
      ),
      h(
        "div",
        {},
        h("div", { class: "section-label" }, "Which function? · one Choice across 6 options"),
        h(
          "div",
          { class: "bars" },
          plan.tool_ranking.map((t, i) => barRow(plan.tool_meta[t.value]?.label || t.value, t.prob, { top: i === 0 })),
        ),
      ),
      h(
        "div",
        {},
        h(
          "div",
          { class: "section-label" },
          `All ${fanout.length} answers from the same call · highlighted = used by code, faded = ignored`,
        ),
        h("div", { class: "fanout" }, fanout),
      ),
    ),
  );
}

function checkRow(c) {
  const [tone, ic] = c.ok ? ["ok", "check"] : c.level === "block" ? ["blk", "stop"] : ["no", "hand"];
  return h(
    "div",
    { class: "check" },
    h("span", { class: tone }, icon(ic)),
    h("b", {}, c.label),
    h("span", { class: "muted" }, c.detail),
  );
}

function fanoutCard(qid, ans, prefix) {
  const used = qid === "tool" || (prefix && qid.startsWith(prefix));
  let value, p;
  if (ans.type === "choice") {
    value = ans.choice;
    p = pct(ans.probabilities[ans.choice]);
  } else if (ans.type === "score") {
    value = `score ${ans.score.toFixed(2)}`;
    p = pct(ans.confidence);
  } else {
    value = ans.noul >= 0.5 ? "yes" : "no";
    p = pct(ans.noul);
  }
  return h(
    "div",
    { class: `fq ${used ? "used" : "unused"}` },
    h("div", { class: "id" }, qid),
    h("div", { class: "v" }, h("span", {}, String(value).replace(/_/g, " ")), h("span", {}, p)),
  );
}

// ---------- world ----------
const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday"];
const ACTIVITY_ICONS = { refund: "money", payment: "money", calendar: "calendar", task: "list", reply: "send" };

const part = (ic, title, body, cls = "") => h("div", { class: cls }, h("h3", {}, icon(ic), title), body);
const rowTable = (rows) => h("table", { class: "table" }, h("tbody", {}, rows));

function renderWorld(flashKind) {
  const w = S.world;
  const flash = (...kinds) => (kinds.includes(flashKind) ? " flash" : "");
  const invoices = Object.values(w.vendors).flatMap((v) =>
    Object.entries(v.invoices).map(([id, inv]) => ({ vendor: v.name, id, ...inv })),
  );

  mount(
    "#world",
    h(
      "div",
      { class: "tiles" },
      h(
        "div",
        { class: `tile${flash("payment", "refund")}` },
        h("div", { class: "k" }, "Bank balance"),
        h("div", { class: "v" }, money(w.balance)),
      ),
      h(
        "div",
        { class: `tile${flash("task")}` },
        h("div", { class: "k" }, "Open tasks"),
        h("div", { class: "v" }, String(w.tasks.length)),
        h("div", { class: "s" }, w.tasks[0] ? `${w.tasks[0].area} · ${w.tasks[0].priority}` : "none yet"),
      ),
    ),
    part(
      "calendar",
      "This week",
      h(
        "div",
        { class: "cal" },
        DAYS.map((d) =>
          h(
            "div",
            { class: "day" },
            h("b", {}, d.slice(0, 3)),
            Object.values(w.meetings)
              .filter((m) => m.day === d)
              .map((m) =>
                h(
                  "div",
                  { class: `evt${m.moved ? " moved" : ""}` },
                  h("div", { class: "t" }, m.time, m.moved ? " · moved" : null),
                  m.title,
                ),
              ),
          ),
        ),
      ),
      flash("calendar").trim(),
    ),
    part(
      "box",
      "Orders",
      rowTable(
        Object.entries(w.orders).map(([id, o]) =>
          h(
            "tr",
            {},
            h("td", { class: "mono" }, id),
            h("td", {}, w.customers[o.customer].name, h("div", { class: "faint" }, o.items)),
            h("td", {}, o.refunded ? statusBadge("handled", "Refunded") : h("span", { class: "badge" }, o.status)),
            h("td", { class: "num" }, money(o.total)),
          ),
        ),
      ),
    ),
    part(
      "money",
      "Vendor invoices",
      rowTable(
        invoices.map((i) =>
          h(
            "tr",
            {},
            h("td", {}, i.vendor, h("div", { class: "faint mono" }, i.id)),
            h("td", {}, i.paid ? statusBadge("handled", "Paid") : h("span", { class: "badge warning" }, "Open")),
            h("td", { class: "num" }, money(i.amount)),
          ),
        ),
      ),
    ),
    part(
      "list",
      "Activity",
      w.activity.length
        ? h(
            "div",
            { class: "activity" },
            w.activity.map((a, i) =>
              h(
                "div",
                { class: `a${i === 0 && flashKind ? " flash" : ""}` },
                icon(ACTIVITY_ICONS[a.kind] || "check"),
                a.text,
              ),
            ),
          )
        : h("div", { class: "faint text-sm" }, "Nothing has run yet."),
    ),
  );
}

boot().catch(handleError);
