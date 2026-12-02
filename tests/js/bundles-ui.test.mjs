import assert from "node:assert/strict";
import { test } from "node:test";
import { workbenchSource } from "./workbench-source.mjs";

const source = workbenchSource;
const handler = source.match(/async function importBundle\(\) \{[\s\S]*?\n\}/)[0];

test("the file-read busy state renders before a preview exists", () => {
  const form = source.match(/function bundleImportForm\(\) \{[\s\S]*?\n\}/)[0];
  const W = { bulk: { bundle: { busy: true, name: "", report: null } } };
  const h = (tag, attrs, ...children) => ({ tag, attrs, children, addEventListener() {} });
  const renderForm = new Function("W", "h", `${form}; return bundleImportForm;`)(W, h);
  const result = renderForm();
  assert.ok(JSON.stringify(result).includes("Reading or saving bundle…"));
});

function setup({
  confirm = () => true,
  confirmReviewDiscard = () => true,
  onImport = () => {},
  onRefresh = (datasets) => ({ datasets }),
} = {}) {
  const calls = [];
  const errors = [];
  const toasts = [];
  const bulk = {
    bundle: {
      data: "zip-bytes",
      report: { dataset: { id: "existing-dataset", name: "Existing dataset" }, exists: true, revision: "first" },
      name: "Existing dataset",
      busy: false,
    },
    datasets: [], // the catalog may be stale
    dataset: { id: "existing-dataset" },
    checkRuns: { "existing-dataset": {} },
    agreeRuns: { "existing-dataset": {} },
    testScore: {},
    rowsText: "unsaved input",
    labelsDirty: true,
  };
  const api = async (path, body) => {
    calls.push({ path, body });
    if (path.endsWith("/preview")) {
      return {
        dataset: { id: "renamed-destination", name: body.name },
        exists: true,
        revision: `revision-${calls.length}`,
      };
    }
    if (path.endsWith("/import")) {
      await onImport(body);
      return { dataset: { id: bulk.bundle.report.dataset.id, name: body.name, rows: 2 } };
    }
    return onRefresh(bulk.datasets);
  };
  const run = new Function(
    "W",
    "api",
    "slugOf",
    "confirm",
    "toast",
    "render",
    "handleError",
    "confirmReviewDiscard",
    "$",
    `${handler}; return importBundle;`,
  )(
    { bulk },
    api,
    () => "existing-dataset",
    confirm,
    (message) => toasts.push(message),
    () => {},
    (e) => errors.push(e.message),
    confirmReviewDiscard,
    () => null,
  );
  return { run, bulk, calls, errors, toasts };
}

test("declining bundle replacement sends nothing and retains the preview", async () => {
  const { run, bulk, calls } = setup({ confirm: () => false });
  await run();
  assert.deepEqual(calls, []);
  assert.equal(bulk.bundle.data, "zip-bytes");
  assert.equal(bulk.dataset.id, "existing-dataset");
});

test("confirmed import clears stale saved-dataset reports and preserves unsaved editor rows", async () => {
  const { run, bulk, calls } = setup();
  await run();
  assert.deepEqual(calls[0].body, {
    data: "zip-bytes",
    name: "Existing dataset",
    replace: true,
    preview_revision: "first",
  });
  assert.equal(bulk.rowsText, "unsaved input");
  assert.equal(bulk.labelsDirty, true);
  assert.equal(bulk.dataset.id, null);
  assert.equal(bulk.testScore, null);
  assert.deepEqual(bulk.checkRuns, {});
  assert.deepEqual(bulk.agreeRuns, {});
  assert.equal(bulk.bundle.report, null);
});

test("a successful import updates the catalog and confirms success even if the refresh fails", async () => {
  let atRefresh;
  const { run, bulk, errors, toasts } = setup({
    onRefresh: () => {
      atRefresh = { rows: bulk.datasets[0]?.rows, toast: toasts[0] };
      throw new Error("Catalog unavailable");
    },
  });
  bulk.datasets = [{ id: "existing-dataset", name: "Existing dataset", rows: 1 }];
  await run();
  assert.equal(atRefresh?.rows, 2);
  assert.match(atRefresh?.toast ?? "", /Imported “Existing dataset”/);
  assert.equal(bulk.datasets[0].rows, 2);
  assert.deepEqual(errors, []);
  assert.equal(toasts.length, 1);
  assert.equal(bulk.bundle.report, null);
});

test("a renamed destination is previewed before guarding its unsaved Review edits", async () => {
  const guarded = [];
  const { run, bulk, calls } = setup({
    confirm: () => assert.fail("replacement must wait for the Review guard"),
    confirmReviewDiscard: (id) => {
      guarded.push(id);
      return false;
    },
  });
  bulk.bundle.name = "Renamed destination";
  await run();
  assert.deepEqual(calls, [
    { path: "/api/workbench/datasets/bundle/preview", body: { data: "zip-bytes", name: "Renamed destination" } },
  ]);
  assert.deepEqual(guarded, ["renamed-destination"]);
  assert.equal(bulk.bundle.report.revision, "revision-1");
});

test("retrying a stale replacement previews and confirms the destination again", async () => {
  const confirmations = [];
  const { run, bulk, calls, errors } = setup({
    confirm: (message) => {
      confirmations.push(message);
      return true;
    },
    onImport: ({ preview_revision }) => {
      if (preview_revision === "revision-1") throw new Error("Preview the bundle again.");
    },
  });
  bulk.bundle.name = "Renamed destination";
  await run();
  assert.deepEqual(errors, ["Preview the bundle again."]);
  assert.equal(bulk.bundle.data, "zip-bytes");
  assert.equal(bulk.bundle.report.revision, undefined);
  await run();
  assert.deepEqual(
    calls.map(({ path }) => path.split("/").at(-1)),
    ["preview", "import", "preview", "import", "datasets"],
  );
  assert.equal(calls[1].body.preview_revision, "revision-1");
  assert.equal(calls[3].body.preview_revision, "revision-3");
  assert.equal(confirmations.length, 2);
  assert.ok(confirmations.every((message) => message.includes("renamed-destination")));
  assert.equal(bulk.bundle.report, null);
});
