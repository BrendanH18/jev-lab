// Calculate the effects of applied rules across scored tuning rows.
import { csvText } from "./csv-export.js";

const heldByRuleOnly = (row) => !row.automated && !row.held.length && row.rules.length > 0;
const isPrice = (value) => typeof value === "number" && Number.isFinite(value);
const priceKey = (question, label, answer) => JSON.stringify([question, label, answer].map(String));

function ruleCostDelta(rows, rulesOnly, cost) {
  if (!rows.length || !isPrice(cost?.review) || !isPrice(cost?.error)) return null;
  const prices = new Map(
    (cost.mistakes || [])
      .filter((mistake) => isPrice(mistake.cost))
      .map((mistake) => [priceKey(mistake.question, mistake.label, mistake.answer), mistake.cost]),
  );
  return rulesOnly.reduce((delta, row) => {
    const automated = row.wrong.reduce((worst, qid) => {
      const judgment = row.answers[qid];
      const price = judgment && prices.get(priceKey(qid, judgment.label, judgment.answer));
      return Math.max(worst, price ?? cost.error);
    }, 0);
    return delta + cost.review - automated;
  }, 0);
}

export function policyRuleEffects(report, tuningIndexes, rulesText, cost) {
  const rows = (report?.rows || []).filter((row) => tuningIndexes.has(row.index));
  const clear = rows.filter((row) => !row.held.length);
  const rulesOnly = rows.filter(heldByRuleOnly);
  const caught = rulesOnly.filter((row) => !row.correct);
  const costDelta = ruleCostDelta(rows, rulesOnly, cost);
  const lines = rulesText
    .split(/\r\n|\r|\n/)
    .map((text, index) => ({ line: index + 1, text: text.trim() }))
    .filter(({ text }) => text && !text.startsWith("#"))
    .map(({ line, text }) => {
      const holds = rows.filter((row) => row.rules.includes(line));
      const alone = holds.filter((row) => !row.held.length && row.rules.length === 1);
      return {
        line,
        text,
        holds: holds.length,
        wrong: holds.filter((row) => !row.correct).length,
        alone: alone.length,
        aloneWrong: alone.filter((row) => !row.correct).length,
      };
    });
  return {
    rows: rows.length,
    lines,
    caught,
    heldByRulesOnly: rulesOnly.length,
    gatesClear: clear.length,
    gatesCorrect: clear.filter((row) => row.correct).length,
    costDelta,
    costPer1000: costDelta === null ? null : (costDelta / rows.length) * 1000,
  };
}

export function policyRuleEffectsCsv(lines) {
  if (!lines.length) throw new Error("No rule is in force.");
  return csvText([
    [
      "rule line",
      "rule",
      "shown rows it holds",
      "with a wrong gated answer",
      "held by this rule alone",
      "alone, with a wrong gated answer",
    ],
    ...lines.map(({ line, text, holds, wrong, alone, aloneWrong }) => [line, text, holds, wrong, alone, aloneWrong]),
  ]);
}
