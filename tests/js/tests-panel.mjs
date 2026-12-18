// The Workbench's Tests panel rebuilt from the page's source, for tests that read the tree renderTests() returns.
// `helpers` must hold W and h and may replace any stub below; `extra` names more functions to rebuild.
import * as tools from "../../static/js/test-selection.js";
import { workbenchSource as source } from "./workbench-source.mjs";

const body = (name) =>
  source.match(new RegExp(`(?:export )?(?:async )?function ${name}\\([^]*?\\n\\}`))[0].replace(/^export /, "");

export function testsPanel(helpers, extra = []) {
  const scope = {
    ...tools,
    $: () => null,
    api: () => {},
    callStats: () => null,
    downloadText: () => {},
    estimateLine: () => null,
    icon: () => null,
    ms: String,
    render: () => {},
    statusBadge: () => null,
    usd: String,
    ...helpers,
  };
  const names = ["reconcileTests", "shownTests", "unsuccessfulTestIds", "testCountText", "refreshTestVisibility"];
  return new Function(
    ...Object.keys(scope),
    `
    ${source.match(/^const testFilterDefaults\b[\s\S]*?;$/m)[0]}
    ${source.match(/^const testView\b[\s\S]*?;$/m)[0]}
    ${[...names, ...extra, "renderTests"].map(body).join("\n")}
    return { renderTests, refreshTestVisibility, testView, W };
  `,
  )(...Object.values(scope));
}
