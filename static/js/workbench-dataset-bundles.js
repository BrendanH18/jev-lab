// Portable ZIP bundles for saved Workbench datasets.
import { $, api, h, handleError, toast } from "./common.js";
import { slugOf } from "./dataset-catalog.js";
import { W } from "./workbench-state.js";
import { render } from "./workbench.js";
import { confirmReviewDiscard } from "./workbench-review.js";

export async function exportBundle(id) {
  try {
    const { filename, data } = await api("/api/workbench/datasets/bundle/export", { id });
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: "application/zip" }));
    const link = h("a", { href: url, download: filename });
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (e) {
    handleError(e);
  }
}

async function previewBundle(file) {
  if (!file) return;
  const b = W.bulk.bundle;
  b.data = b.report = null;
  b.busy = true;
  render();
  try {
    if (file.size > 8 * 1024 * 1024) throw new Error("Dataset bundles must be at most 8 MiB.");
    const data = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(new Error("Could not read the bundle."));
      reader.readAsDataURL(file);
    });
    b.report = await api("/api/workbench/datasets/bundle/preview", { data });
    b.data = data;
    b.name = b.report.dataset.name;
  } catch (e) {
    handleError(e);
  }
  b.busy = false;
  render();
}

async function importBundle() {
  const bulk = W.bulk;
  const b = bulk.bundle;
  if (b.busy || !b.report) return;
  const name = b.name.trim();
  if (!slugOf(name)) return toast("Give the imported dataset a name", "error");
  b.busy = true;
  render();
  try {
    if (b.report.dataset.name !== name || b.report.revision === undefined) {
      b.report = await api("/api/workbench/datasets/bundle/preview", { data: b.data, name });
    }
    const { dataset, exists: replace, revision } = b.report;
    const id = dataset.id;
    if (!confirmReviewDiscard(id)) return;
    if (
      replace &&
      !confirm(`Replace the saved dataset “${id}” with this bundle, including its check and test history?`)
    )
      return;
    const spec = { data: b.data, name, replace };
    if (replace) spec.preview_revision = revision;
    delete b.report.revision; // An attempted write needs a fresh preview before retrying.
    const { dataset: saved } = await api("/api/workbench/datasets/bundle/import", spec);
    // Reports and linked editors for an overwritten dataset refer to the old file.
    delete bulk.checkRuns[id];
    delete bulk.agreeRuns[id];
    if (bulk.dataset.id === id) {
      bulk.dataset.id = null;
      bulk.testScore = null;
    }
    b.data = b.report = null;
    bulk.datasets = bulk.datasets.some((entry) => entry.id === id)
      ? bulk.datasets.map((entry) => (entry.id === id ? saved : entry))
      : [...bulk.datasets, saved];
    toast(`Imported “${name}”. Load it to work with its rows; run it to get answers.`);
    render();
    // The import is already saved. Keep its returned summary if the broader refresh fails.
    const catalog = await api("/api/workbench/datasets").catch(() => null);
    if (catalog) bulk.datasets = catalog.datasets;
  } catch (e) {
    handleError(e);
  } finally {
    b.busy = false;
    render();
    if (b.report) $("#dataset-bundle-import")?.focus();
  }
}

export function bundleImportForm() {
  const b = W.bulk.bundle;
  const file = h("input", {
    type: "file",
    accept: ".zip,application/zip",
    disabled: b.busy,
    "aria-label": "Choose dataset bundle",
    onchange: () => previewBundle(file.files[0]),
  });
  const name = h("input", { class: "input", value: b.name, disabled: b.busy, "aria-label": "Imported dataset name" });
  name.addEventListener("input", () => {
    b.name = name.value;
  });
  const d = b.report?.dataset;
  return h(
    "div",
    { class: "grid", style: { gap: "6px" } },
    h("b", {}, "Import dataset bundle"),
    file,
    h(
      "p",
      { class: "faint", style: { fontSize: "12px", margin: 0 } },
      "Preview a ZIP before saving. Bundles carry rows, human labels, questions, gate settings, test history, and pictures. The preview hides held-out labels. No model calls. Limit: 8 MiB. Review your input data before sharing it.",
    ),
    b.busy ? h("p", { class: "faint" }, "Reading or saving bundle…") : null,
    d
      ? h(
          "div",
          { class: "grid", style: { gap: "6px" } },
          h(
            "span",
            { class: "muted" },
            `${d.rows.length} rows · ${Object.keys(d.questions || {}).length} questions · ${b.report.images} pictures · ${d.check ? "saved check" : "no check"} · ${d.test ? `${d.test.looks.length} test evaluations` : "no test history"}`,
          ),
          h(
            "details",
            {},
            h("summary", {}, "Preview dataset contents"),
            h("pre", { class: "code", style: { maxHeight: "240px", overflow: "auto" } }, JSON.stringify(d, null, 2)),
          ),
          name,
          h(
            "div",
            {},
            h(
              "button",
              { id: "dataset-bundle-import", class: "btn sm primary", disabled: b.busy, onclick: importBundle },
              "Import bundle",
            ),
            h(
              "button",
              {
                class: "btn sm ghost",
                disabled: b.busy,
                onclick: () => {
                  b.data = b.report = null;
                  render();
                },
              },
              "Cancel",
            ),
          ),
        )
      : null,
  );
}
