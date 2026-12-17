// The policy sliders Claims and Reviews share. Moving one updates it in place, so the slider under the pointer is
// not rebuilt.
import { h } from "./common.js";

// `policy` is the page's policy object, written in place. `moved(key, set)` runs after each change; a page whose cuts
// must stay in order calls `set` to move the other cut too.
export function policySliders(policy, idPrefix, moved) {
  const els = {};
  const set = (key, value) => {
    policy[key] = value;
    els[key].input.value = value;
    els[key].out.textContent = els[key].fmt(value);
  };
  return (key, label, min, max, step, fmt = (v) => v.toFixed(2)) => {
    const out = h("output", {}, fmt(policy[key]));
    const input = h("input", {
      id: `${idPrefix}${key}`,
      type: "range",
      min,
      max,
      step,
      value: policy[key],
      "aria-label": label,
    });
    els[key] = { input, out, fmt };
    input.addEventListener("input", () => {
      set(key, Number(input.value));
      moved(key, set);
    });
    return h("div", { class: "slider" }, h("label", { class: "name", for: input.id }, label), input, out);
  };
}
