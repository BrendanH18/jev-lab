import { answerCard } from "./answers.js";
import { api, currentStatus, handleError } from "./api.js";
import { initChrome } from "./chrome.js";
import { inspect, openSettings } from "./dialogs.js";
import { $, debounce, h, mount } from "./dom.js";
import { callStats } from "./icons.js";

let seq = 0;
let examples = [];

async function boot() {
  const status = initChrome();
  const input = $("#play-text");
  try {
    examples = (await api("/api/scenarios")).hello_examples;
  } catch {
    examples = [];
  }
  mount(
    "#play-examples",
    examples.map((e) => h("button", { class: "chip", onclick: () => setText(e.text) }, e.label)),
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
  $("#onboard-connect").addEventListener("click", () => openSettings());
  renderOnboarding(status);
  ask();
}

// Until a key is connected, the setup steps show and connecting one is the page's primary action.
function renderOnboarding({ configured }) {
  $("#onboard").classList.toggle("hidden", configured);
  $("#open-autopilot").classList.toggle("primary", configured);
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
