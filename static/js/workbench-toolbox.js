import { h, mount } from "./dom.js";
import { icon } from "./icons.js";
import { copyText } from "./toast.js";
import { AUDIT_CALCULATORS } from "./audit-calculators.js";
import { formatValue, runCalculator } from "./calculator-inputs.js";
import { INTERVAL_CALCULATORS } from "./interval-calculators.js";

// These keys are also used by existing links to individual calculators.
const calculators = new Map([
  ...AUDIT_CALCULATORS.map((calculator) => [`tb-sample-sizes/${calculator.id}`, calculator]),
  ...INTERVAL_CALCULATORS.map((calculator) => [`workbench-toolbox-starter/${calculator.id}`, calculator]),
]);
const groups = ["Proportions and intervals", "Sample sizes"];
const toolboxState = { drafts: new Map(), activeKey: "", result: null, error: "", query: "", group: "" };

export function hasTool(key) {
  return calculators.has(key);
}

function calculatorField(input, values) {
  const value = values[input.name] ?? input.default;
  const attrs = {
    class: "input sm",
    placeholder: input.placeholder,
    oninput: (event) => {
      values[input.name] = event.target.value;
    },
  };
  let control;
  if (input.type === "select") {
    control = h(
      "select",
      attrs,
      input.options.map(([key, label]) => h("option", { value: key, selected: key === value }, label)),
    );
  } else if (input.type === "textarea") {
    control = h("textarea", { ...attrs, rows: 3, value: value ?? "" });
  } else {
    control = h("input", {
      ...attrs,
      type: "text",
      inputmode: input.type === "integer" ? "numeric" : "decimal",
      value: value ?? "",
    });
  }
  return h("label", { class: "toolbox-field" }, input.label, control);
}

function resultTable(columns, rows) {
  return h(
    "div",
    { class: "scroll" },
    h(
      "table",
      { class: "table" },
      columns
        ? h(
            "thead",
            {},
            h(
              "tr",
              {},
              columns.map((column) => h("th", { scope: "col" }, column)),
            ),
          )
        : null,
      h(
        "tbody",
        {},
        rows.map((row) =>
          h(
            "tr",
            {},
            row.map((cell, index) =>
              index === 0 && !columns ? h("th", { scope: "row" }, cell) : h("td", {}, formatValue(cell)),
            ),
          ),
        ),
      ),
    ),
  );
}

function resultText({ rows = [], table }) {
  const lines = rows.map(([label, value]) => `${label}\t${value == null ? "" : formatValue(value)}`);
  if (table) lines.push(table.columns.join("\t"), ...table.rows.map((row) => row.join("\t")));
  return lines.join("\n");
}

function calculatorForm(calculator, key) {
  const { drafts } = toolboxState;
  if (!drafts.has(key)) drafts.set(key, {});
  const fields = h("div", { class: "toolbox-fields" });
  const output = h("div", { class: "grid", role: "status" });
  const fillFields = () =>
    mount(
      fields,
      calculator.inputs.map((input) => calculatorField(input, drafts.get(key))),
    );
  const fillOutput = () => {
    const { error, result } = toolboxState;
    mount(
      output,
      error ? h("p", { class: "toolbox-error", role: "alert" }, error) : null,
      result?.rows ? resultTable(null, result.rows) : null,
      result?.table ? resultTable(result.table.columns, result.table.rows) : null,
      result?.note ? h("p", { class: "faint" }, result.note) : null,
      result
        ? h(
            "div",
            {},
            h(
              "button",
              { class: "btn sm ghost", type: "button", onclick: () => copyText(resultText(result)) },
              "Copy result",
            ),
          )
        : null,
    );
  };
  fillFields();
  fillOutput();
  return h(
    "form",
    {
      class: "toolbox-form",
      "data-toolbox-form": true,
      onsubmit: (event) => {
        event.preventDefault();
        toolboxState.result = null;
        toolboxState.error = "";
        try {
          toolboxState.result = runCalculator(calculator, drafts.get(key));
        } catch (failure) {
          toolboxState.error = failure.message;
        }
        fillOutput();
      },
    },
    h("h3", {}, calculator.title),
    h("p", { class: "muted" }, calculator.help),
    fields,
    h(
      "div",
      { class: "chips" },
      h("button", { class: "btn sm primary", type: "submit" }, "Calculate"),
      h(
        "button",
        {
          class: "btn sm ghost",
          type: "button",
          onclick: () => copyText(`${location.origin}${location.pathname}#toolbox/${key}`),
        },
        "Copy link",
      ),
      h(
        "button",
        {
          class: "btn sm ghost",
          type: "button",
          onclick: () => {
            drafts.set(key, {});
            toolboxState.result = null;
            toolboxState.error = "";
            fillFields();
            fillOutput();
          },
        },
        "Reset inputs",
      ),
    ),
    output,
  );
}

export function renderToolbox({ key = "", selectTool }) {
  if (key !== toolboxState.activeKey) {
    toolboxState.activeKey = key;
    toolboxState.result = null;
    toolboxState.error = "";
  }
  const picker = h("div", { class: "chips" });
  function fillPicker() {
    const { query, group } = toolboxState;
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matching = [...calculators].filter(([, calculator]) => {
      const text = `${calculator.title} ${calculator.group} ${calculator.help}`.toLowerCase();
      return (!group || calculator.group === group) && words.every((word) => text.includes(word));
    });
    mount(
      picker,
      matching.length
        ? matching.map(([id, calculator]) =>
            h(
              "button",
              {
                class: `chip${id === key ? " active" : ""}`,
                "aria-pressed": String(id === key),
                onclick: () => selectTool(id),
              },
              calculator.title,
            ),
          )
        : h("p", { class: "faint" }, "No tool matches."),
    );
  }
  fillPicker();
  return h(
    "div",
    { class: "panel", id: "toolbox-panel" },
    h("div", { class: "panel-head" }, icon("sparkle"), h("h2", {}, "Toolbox")),
    h(
      "div",
      { class: "panel-body grid" },
      h("p", { class: "muted" }, "Calculate confidence intervals and plan audit sample sizes."),
      h(
        "div",
        { class: "chips" },
        h("input", {
          class: "input sm toolbox-search",
          type: "search",
          "aria-label": "Search tools",
          placeholder: "Search tools",
          value: toolboxState.query,
          oninput: (event) => {
            toolboxState.query = event.target.value;
            fillPicker();
          },
        }),
        h(
          "select",
          {
            class: "input sm toolbox-search",
            "aria-label": "Tool group",
            onchange: (event) => {
              toolboxState.group = event.target.value;
              fillPicker();
            },
          },
          h("option", { value: "" }, "All groups"),
          groups.map((name) => h("option", { value: name, selected: toolboxState.group === name }, name)),
        ),
      ),
      picker,
      calculators.has(key)
        ? calculatorForm(calculators.get(key), key)
        : h("p", { class: "faint" }, "Choose a calculator."),
    ),
  );
}
