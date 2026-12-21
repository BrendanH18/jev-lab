# Roadmap draft: June 2027 onward

Drafted 2026-12-04 from the state of `main`, which includes the April second pruning pass (#163) and
the route-to-production example (#164). It follows [the December to May plan](roadmap.md),
whose success measures are the baseline. This is a draft for the owner to edit. It does not change
the freeze below.

## What shipped

- Lab is gone. Its surviving tools live in their Workbench panels, and advisory findings report under
  `advisory` (0.3.0).
- The official SDK is the only client, system fonts replace Google Fonts, and static files use
  HTTP/1.1 with conditional requests.
- `scripts/validate.py --strict` covers every demo, the sample Bulk tickets and the Reviews rows, and
  checks listed model names and reported versions.
- Workbench has Basic and Advanced views and a guided Reviews walkthrough, and large panels were split.
- `scripts/check.py --format json|github` already shipped in 0.3.0 for saved-check reruns. A worked
  example that exports a gate, saves a check and reruns that check in CI is merged (#164).
- A second prune removed Choice option sort and reverse buttons, the Score **Reverse levels…** button
  and dataset catalog pins (#163).

## Measured state

Measured on `main` at `131cf78` with `wc -l`, `ls` and `git grep`, and updated on 2026-12-07 for the
startup measurement, the four new browser specs, the guide's docs-label test and the guide trim, and on
2026-12-10 for four more browser specs. The table was remeasured on 2026-12-12 at `82391d1`
with the guideline and settlement revision checks and the reference-value audit in the working tree,
again on 2026-12-13 after the `common.js` split, the stale-tab route tests and the guide trim, and the test
counts on 2026-12-14 after the second bug sweep, and again on 2026-12-21 after the sweep that followed the redesign
(#199).

| Item | Value |
| --- | --- |
| Largest `static/js` module | 1,110 lines (`workbench-review.js`, 2026-12-21); limit 1,200 |
| `static/js` files / `workbench*.js` modules | 94 / 38 |
| Workbench startup | Spec limit ≤24 files and ≤190,000 decoded bytes; measured 187,252 bytes in 24 files (2026-12-20) |
| `AGENTS.md` | 240 lines; target ≤250 |
| Browser specs | 38 spec files in `tests/browser`, 189 tests (2026-12-21) |
| Node test files | 78 in `tests/js` (2026-12-21) |
| `docs/workbench.md` | 1,539 lines (2,058 on 2026-12-04) |
| Python test modules / `def test_` | 58 / 996 (2026-12-21) |
| Python modules in `jev/` | 61, plus 13 in `jev/web/` (2026-12-21) |
| Open issues and pull requests (`gh`) | none listed on 2026-12-14 |
| Git tags | `v0.3.0` at `e04b26d` |

The startup figure comes from `workbench-startup.spec.mjs`, run on Boat on 2026-12-07.

## Owner-only items

These need a live key, a decision or a person.

1. **Live validation.** Run `scripts/validate.py --strict` in a `jev-lab-live` Boat sandbox on the
   current model and record the revision, version that answered, pass and miss counts and spend. An
   agent runs it only at the owner's explicit request, using the
   [live model run procedure](../AGENTS.md#live-model-runs).
2. **Release tag.** `v0.3.0` is already tagged. Decide whether the pruning and CI-example changes ship as 0.3.1,
   0.4 or wait. Move the **Unreleased** changelog entries under the chosen heading when tagging.
3. **Newcomer walkthrough.** Human completion time on the Reviews path is still unmeasured. Watch three
   or four people follow the [Workbench guide](workbench.md#route-reviews-by-topic) unaided and record where
   they stop.
4. **Screenshot retake.** `docs/screenshots` predate the second prune and the CI example. Retake them
   with synthetic data once the owner has settled the UI.

## Principles

- **Freeze on breadth continues.** No new Lab-style packs, "N improvements" batches or filter, sort and
  preset micro-controls. Fix, consolidate or remove.
- **Correct before clever.** Quantitative output keeps an independent reference test or is removed.
- **Live evidence for live claims.** Wording, threshold, example and model changes need a recorded
  manual `--strict` run (D3, D7).
- The hard constraints stay: loopback-only stdlib server, no canned answers, no frontend build,
  GitHub-hosted runners, no new dependencies without approval.

## Proposed work

### June: close the loop (P0)

- The April prune (#163) and route-to-production example (#164) are merged. The owner runs the items above.
- Rerun `workbench-startup.spec.mjs` and update the success-measures table with the result. Done
  2026-12-07: 17 files, 221,472 decoded bytes.
- Triage what the walkthrough and live run find. Fix those first.

### July to August: consolidation (P1)

- Use the walkthrough notes to delete Workbench controls that no documented workflow or browser spec uses,
  as in the April pass. Candidates need evidence, not a hunch.
- Add browser coverage only for documented flows that no spec in `tests/browser` exercises. Answer
  sets, labeling gate-routed rows, CSV import and model pinning gained specs on 2026-12-07, then
  calibration, recalibration and cost thresholds, the multi-question Policy gate and its gate check,
  accuracy by slice, dataset health, pre-run labeling, guidelines and label agreement, and then
  Compare's order, averaging and input checks, slice targets, Check on unseen rows, Check questions and
  Export code. Rules, Bulk picture rows and pictures in exported gates, Bulk input checks with label
  repairs and duplicate cleanup, and the spend preview with Compare's cascade followed on 2026-12-10.
  Every control the guide names in bold for those flows is now pressed by a spec.
- A third prune on 2026-12-07 removed Build, Examples, Tests and page-tool controls that were
  undocumented, untested in the browser and duplicated a control that stays. Controls that are
  undocumented and untested but not duplicates were kept for the walkthrough to judge, among them
  Build's shown-question and per-card copy tools, checkpoint Download, Go to and Bring back, the
  Tests pasted-ID and question inventory tools, example pins and the labeling draft download.
- Keep `docs/workbench.md` (1,539 lines, down from 2,058) shrinking. `tests/js/docs-labels.test.mjs`
  fails when a bold UI label in the guide no longer exists in `static/`. Move each worked example into the tutorial only if
  a spec runs it.

### September onward: only if green (P2)

- Consider one new demo only after a fresh passing `scripts/validate.py --strict` run. Strict
  validation must cover the proposed demo before it ships.

## Risks

1. **Silent model regressions.** Live checks run only when someone asks, so an alias can move between runs.
   Mitigation: the strict run records the answering version, and the owner runs it before every tag.
2. **Docs drift again.** `docs/roadmap.md` figures went stale within two weeks. Mitigation: update the
   success-measures table in the same PR as the change it measures.
3. **Pruning removes something a user needed.** Mitigation: delete only controls with no documented use,
   and note each removal in the changelog.
4. **Unmeasured newcomer experience.** Offline agents are not people. Treat the walkthrough as the
   main open question.
