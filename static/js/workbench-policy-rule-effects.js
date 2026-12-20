// Describe consistency rules on the current Policy report using only scored tuning rows.
import { h } from "./dom.js";
import { downloadText } from "./download.js";
import { pct } from "./format.js";
import { stat } from "./icons.js";
import { policyRuleEffects, policyRuleEffectsCsv } from "./policy-rule-report.js";

const formatRuleCost = (value) => `$${value !== 0 && Math.abs(value) < 0.01 ? value.toPrecision(2) : value.toFixed(2)}`;

export function renderPolicyRuleEffects(report, tuningIndexes, rulesText, cost) {
  const effects = policyRuleEffects(report, tuningIndexes, rulesText, cost);
  if (!effects.rows) return h("p", { class: "faint" }, "No tuning rows have been scored at these gates.");
  const missed = effects.lines.filter((line) => !line.holds);
  const share = (numerator, denominator) =>
    denominator ? `${pct(numerator / denominator, 1)} · ${numerator} of ${denominator}` : "—";
  return h(
    "div",
    { class: "grid", style: { gap: "8px" } },
    h(
      "div",
      { class: "stat-row" },
      stat("Rule-only reviews with a wrong answer", share(effects.caught.length, effects.heldByRulesOnly)),
      stat("Coverage with gates alone", share(effects.gatesClear, effects.rows)),
      stat("Accuracy with gates alone", share(effects.gatesCorrect, effects.gatesClear)),
      stat(
        "Cost added by rules per 1,000 rows",
        effects.costPer1000 === null ? "—" : formatRuleCost(effects.costPer1000),
      ),
    ),
    effects.costDelta === null
      ? null
      : h(
          "p",
          { class: "faint" },
          `At the prices in Costs, rules ${effects.costDelta < -1e-9 ? "save" : "add"} ${formatRuleCost(Math.abs(effects.costDelta))} over ${effects.rows} scored rows.`,
        ),
    effects.caught.length || missed.length
      ? h(
          "ul",
          {},
          effects.caught.map((row) =>
            h(
              "li",
              {},
              `Row ${row.index + 1}: every gate clears this row, yet ${row.wrong.join(", ") || "a gated answer"} is wrong. Rule ${row.rules.length === 1 ? "line" : "lines"} ${row.rules.join(", ")} ${row.rules.length === 1 ? "sends" : "send"} it to review.`,
            ),
          ),
          missed.map((line) => h("li", {}, `Rule line ${line.line} (${line.text}) holds none of the scored rows.`)),
        )
      : null,
    effects.lines.length
      ? h(
          "button",
          {
            class: "btn sm",
            onclick: () => downloadText("policy-rule-lines.csv", policyRuleEffectsCsv(effects.lines), "text/csv"),
          },
          "Download per-rule CSV",
        )
      : null,
  );
}
