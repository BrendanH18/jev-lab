import { api, handleError } from "./api.js";
import { initChrome } from "./chrome.js";
import { inspect } from "./dialogs.js";
import { $, focusLost, h, mount } from "./dom.js";
import { ms, pct, usd } from "./format.js";
import { icon } from "./icons.js";

const S = { game: null, pending: "", draft: "", unavailable: "" };
const SUGGESTIONS = [
  "Is it alive?",
  "Is it bigger than a car?",
  "Can you eat it?",
  "Is it man-made?",
  "Would I find it in a kitchen?",
  "Does it have wheels?",
];

async function boot() {
  initChrome();
  await newGame();
}

function newGame() {
  return updateGame("new", {});
}

// Python str.split() treats Unicode White_Space and the four information separators as whitespace.
function normalizedQuestion(text) {
  return text
    .split(/[\p{White_Space}\u001c-\u001f]+/u)
    .filter(Boolean)
    .join(" ");
}

function ask(text) {
  const question = normalizedQuestion(text);
  if (!question || !S.game || S.game.over || S.unavailable) return;
  return updateGame("ask", { id: S.game.id, text: question, expected_turn: S.game.turns.length + 1 });
}

function giveUp() {
  if (!S.game || S.unavailable) return;
  return updateGame("giveup", { id: S.game.id });
}

function announceGame(notice = "") {
  const turn = S.game.turns.at(-1);
  const status = S.game.over
    ? `Game over. The secret was ${S.game.secret}.`
    : turn
      ? `Turn ${turn.n}. ${turn.reply} ${S.game.turns_left} questions left.`
      : `New game. The category is ${S.game.category}.`;
  $("#game-status").textContent = notice ? `${notice} ${status}` : status;
}

async function updateGame(action, payload) {
  if (S.pending) return;
  S.pending = action;
  render();
  let notice = "";
  try {
    S.game = await api(`/api/play/${action}`, payload);
    S.unavailable = "";
    if (action !== "ask" || S.game.over || normalizedQuestion(S.draft) === payload.text) S.draft = "";
    announceGame();
  } catch (e) {
    if (action === "ask" && e.reason === "turn_conflict" && e.data?.game?.id === payload.id) {
      S.game = e.data.game;
      notice = "Your new question wasn’t sent to Jev.";
      if (!S.game.over) {
        // A suggestion may have been clicked while the previous question was still in the input.
        const draft = normalizedQuestion(S.draft);
        if (!draft || draft === S.game.turns[payload.expected_turn - 1]?.text) S.draft = payload.text;
        notice = `Previous turn restored. ${notice} Pressing Ask sends the text in the box.`;
      }
      announceGame(notice);
    } else if (e.status === 404 && e.reason === "game_missing") {
      S.unavailable = e.message;
      $("#game-status").textContent = e.message;
    } else handleError(e);
  } finally {
    S.pending = "";
    render(notice);
    if (focusLost()) $("#ask-input, #next-game")?.focus();
  }
}

function toneFor(turn) {
  if (turn.kind === "win") return "win";
  if (turn.kind === "invalid" || turn.kind === "guess") return "";
  // The last turn's reply goes on with "That was your last question."; the answer is the part before it.
  const answer = turn.reply.split(".")[0];
  if (answer === "Yes" || answer === "Probably") return "yes";
  if (answer === "No" || answer === "Probably not") return "no";
  return "maybe";
}

function turnNode(t) {
  return h(
    "div",
    { class: "turn pop" },
    h("span", { class: "n" }, `#${t.n}`),
    h("span", { class: "q" }, t.text),
    h("span", { class: `r ${toneFor(t)}` }, t.reply),
    h(
      "div",
      { class: "probs" },
      h("span", { title: "answer_is_yes" }, `P(yes) ${pct(t.probs.answer_is_yes)}`),
      h("span", { title: "is_yes_no_question" }, `yes/no-question ${pct(t.probs.is_yes_no_question)}`),
      h("span", { title: "names_a_guess" }, `guess ${pct(t.probs.names_a_guess)}`),
      t.probs.names_a_guess >= 0.6
        ? h("span", { title: "guess_matches" }, `match ${pct(t.probs.guess_matches)}`)
        : null,
      h("span", {}, ms(t.meta.latency_ms)),
    ),
  );
}

// Fills the turn list, newest first.
function renderTurns() {
  const box = $("#turns");
  if (!box || !S.game) return;
  const turns = S.game.turns.filter((turn) => turn && typeof turn === "object").reverse();
  mount(box, turns.map(turnNode));
}

function render(notice = "") {
  const g = S.game;
  if (S.unavailable) {
    mount(
      "#board",
      h(
        "div",
        { class: "ends" },
        h("div", {}, S.unavailable),
        h(
          "button",
          { class: "btn primary", id: "next-game", disabled: Boolean(S.pending), onclick: newGame },
          S.pending ? "Picking a secret…" : "New game",
        ),
      ),
      h("div", { class: "turns", id: "turns" }),
    );
    renderTurns();
    return;
  }
  if (!g) {
    return mount(
      "#board",
      S.pending
        ? h("div", { class: "empty", role: "status" }, h("span", { class: "spin" }), " Picking a secret…")
        : h("button", { class: "btn primary", id: "next-game", onclick: newGame }, "Retry starting game"),
    );
  }
  const cost = g.turns.reduce((s, t) => s + (t.meta?.cost_usd || 0), 0);
  const avg = g.turns.length ? g.turns.reduce((s, t) => s + (t.meta?.latency_ms || 0), 0) / g.turns.length : 0;
  const input = h("input", {
    id: "ask-input",
    class: "input",
    placeholder: g.over ? "Game over" : "Ask a yes/no question, or name your guess…",
    disabled: g.over || Boolean(S.pending),
    autocomplete: "off",
    "aria-label": "Question or guess",
    value: S.draft,
  });
  const submit = () => {
    const tooLong = [...normalizedQuestion(input.value)].length > 200;
    input.setCustomValidity(tooLong ? "Use 200 characters or fewer." : "");
    if (input.reportValidity()) ask(input.value);
  };
  const send = h(
    "button",
    { class: "btn primary", disabled: Boolean(S.pending) || !normalizedQuestion(S.draft), onclick: submit },
    S.pending === "ask" ? h("span", { class: "spin" }) : icon("send"),
    S.pending === "ask" ? "Asking…" : "Ask",
  );
  input.addEventListener("input", () => {
    S.draft = input.value;
    input.setCustomValidity("");
    send.disabled = !normalizedQuestion(S.draft);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) submit();
  });
  mount(
    "#board",
    h(
      "div",
      { style: { display: "flex", gap: "12px", alignItems: "center", flexWrap: "wrap" } },
      h(
        "div",
        { class: "thinking" },
        "I'm thinking of ",
        h("em", {}, /^[aeiou]/i.test(g.category) ? `an ${g.category}` : `a ${g.category}`),
        ".",
      ),
      h("div", { style: { flex: 1 } }),
      h("span", { class: "stat" }, "questions left", h("b", {}, String(g.turns_left))),
      g.turns.length ? h("span", { class: "stat" }, "avg", h("b", {}, ms(avg))) : null,
      g.turns.length ? h("span", { class: "stat" }, "game cost", h("b", {}, usd(cost))) : null,
    ),
    notice ? h("p", {}, notice) : null,
    g.over
      ? h(
          "div",
          { class: "ends pop" },
          h(
            "div",
            {},
            g.won
              ? "🎉 You got it in " + g.turns.length + (g.turns.length === 1 ? " question." : " questions.")
              : "It was:",
          ),
          h("div", { class: "secret" }, g.secret),
          h(
            "div",
            { style: { display: "flex", gap: "8px", flexWrap: "wrap" } },
            h(
              "button",
              { class: "btn primary", id: "next-game", disabled: Boolean(S.pending), onclick: newGame },
              icon("play"),
              S.pending ? "Picking a secret…" : "Play again",
            ),
            g.traces?.length
              ? h(
                  "button",
                  {
                    class: "btn",
                    onclick: () => inspect(g.traces[g.traces.length - 1], "Play · last turn (secret now revealed)"),
                  },
                  icon("code"),
                  "Inspect a turn's JSON",
                )
              : null,
          ),
        )
      : h("div", { class: "ask" }, input, send),
    !g.over && g.turns.length === 0
      ? h(
          "div",
          { class: "chips" },
          SUGGESTIONS.map((s) =>
            h("button", { class: "chip", disabled: Boolean(S.pending), onclick: () => ask(s) }, s),
          ),
        )
      : null,
    h("div", { class: "turns", id: "turns" }),
    !g.over
      ? h(
          "div",
          { style: { display: "flex", gap: "8px" } },
          h(
            "button",
            { class: "btn ghost sm", disabled: Boolean(S.pending), onclick: giveUp },
            S.pending === "giveup" ? "Revealing…" : "Give up & reveal",
          ),
          h(
            "button",
            { class: "btn ghost sm", disabled: Boolean(S.pending), onclick: newGame },
            icon("reset"),
            S.pending === "new" ? "Picking a secret…" : "New game",
          ),
        )
      : null,
  );
  renderTurns();
}

boot().catch(handleError);
