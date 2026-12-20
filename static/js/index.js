import { answerCard } from "./answers.js";
import { api, currentStatus, handleError } from "./api.js";
import { initChrome } from "./chrome.js";
import { inspect, openSettings } from "./dialogs.js";
import { $, $$, debounce, h, mount } from "./dom.js";
import { callStats, icon } from "./icons.js";

let seq = 0;
let examples = [];

async function boot() {
  $$(".ic[data-i]").forEach((el) => el.append(icon(el.dataset.i)));
  const status = initChrome();
  const input = $("#play-text");
  try {
    examples = (await api("/api/scenarios")).hello_examples;
  } catch {
    examples = [];
  }
  mount(
    "#play-examples",
    examples.map((e) =>
      h(
        "button",
        {
          class: "chip",
          onclick: () => {
            setText(e.text);
          },
        },
        e.label,
      ),
    ),
  );
  const askAfterEdit = debounce((revision) => {
    if (revision === seq) ask();
  }, 450);
  input.addEventListener("input", () => {
    const revision = ++seq;
    clearAnswers(input.value.trim() ? "Waiting for you to finish typing…" : "Enter a customer message.");
    if (input.value.trim()) askAfterEdit(revision);
  });
  window.addEventListener("jev:key", ask);
  window.addEventListener("jev:status", (e) => renderOnboarding(e.detail));
  renderOnboarding(status);
  ask();
}

function renderOnboarding(status) {
  const panel = $("#onboard");
  if (status.configured) {
    panel.classList.add("hidden");
    return;
  }
  panel.classList.remove("hidden");
  $("#onboard-note").textContent = "every answer is a live Jev call";
  $("#onboard-title").textContent = "Get set up in about a minute";
  const step = (n, title, body, action) =>
    h(
      "div",
      { class: "step" },
      h("div", { class: "n" }, n),
      h("b", {}, title),
      h("div", { class: "muted" }, body),
      action,
    );
  mount(
    "#onboard-steps",
    step(
      "STEP 1",
      "Get a TypeSafe API key",
      "Sign up and create a key in the console. New accounts come with free credits; a whole run of these demos costs well under a cent.",
      h(
        "a",
        { class: "btn sm", href: "https://console.typesafe.ai/settings/keys", target: "_blank", rel: "noopener" },
        "Open console.typesafe.ai",
      ),
    ),
    step(
      "STEP 2",
      "Connect it here",
      "The key is validated against TypeSafe, kept on this local server, and optionally saved to a gitignored .env with owner-only permissions. It is never sent to the browser.",
      h("button", { class: "btn sm primary", onclick: () => openSettings() }, icon("key"), "Connect API key"),
    ),
    step(
      "STEP 3",
      "Run the inbox",
      "Open Autopilot and press “Run the inbox” to watch ten emails get handled, or start with the playground above.",
      h("a", { class: "btn sm", href: "/autopilot" }, "Open Autopilot"),
    ),
  );
}

// What an example chip does: put the text in the playground and ask about it.
function setText(text) {
  $("#play-text").value = text;
  return ask();
}

function clearAnswers(message) {
  mount("#play-status");
  mount("#play-stats");
  mount("#play-answers", h("div", { class: "empty" }, message));
}

async function ask() {
  const text = $("#play-text").value.trim();
  const mine = ++seq;
  if (!text) return clearAnswers("Enter a customer message.");
  if (!currentStatus().configured) return clearAnswers("Connect an API key to run the playground.");
  clearAnswers("Waiting for answers…");
  mount("#play-status", h("span", { class: "spin" }), " Asking Jev…");
  try {
    const res = await api("/api/hello", { text });
    if (mine !== seq) return;
    render(res);
  } catch (e) {
    if (mine !== seq) return;
    clearAnswers(e.message || "The request failed. Edit the message to try again.");
    handleError(e);
  } finally {
    if (mine === seq) mount("#play-status");
  }
}

function render(res) {
  const q = res.trace.request.questions;
  mount(
    "#play-answers",
    Object.entries(res.answers).map(([qid, a]) => answerCard(qid, a, q[qid])),
  );
  mount(
    "#play-stats",
    callStats(res.meta, () => inspect(res.trace, "Playground · one Jev request")),
  );
}

boot().catch(handleError);
