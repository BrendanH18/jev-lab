# Roadmap draft: June 2027 onward

Drafted 2026-12-04 from the state of `main` plus two branches not yet merged (the April second
pruning pass and the route-to-production example). It follows [the December to May plan](roadmap.md),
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
- `scripts/check.py --format json|github` already shipped in 0.3.0 for saved-check reruns. Branch
  `docs/route-to-production` adds a worked example that exports a gate, saves a check and reruns that
  check in CI.
- A second prune removed Choice option sort and reverse buttons, the Score **Reverse levels…** button
  and dataset catalog pins (branch `prune/april-second-pass`).

## Measured state

Measured in this checkout with `wc -l`, `ls` and `git grep`.

| Item | Value |
| --- | --- |
| Largest `static/js` module | 1,124 lines (`workbench-review.js`, `workbench-tests.js`); limit 1,200 |
| `static/js` files / `workbench*.js` modules | 81 / 38 |
| Workbench startup | Spec limit ≤25 files and ≤500,000 decoded bytes; last measured 368,356 bytes in 25 files (2026-11-27) |
| `AGENTS.md` | 238 lines; target ≤250 |
| Browser specs | 21 files in `tests/browser` |
| Node test files | 68 in `tests/js` |
| Python test modules / `def test_` | 56 / 907 |
| Python modules in `jev/` | 59 |
| Open issues and pull requests (`gh`) | none listed on 2026-12-04 |
| Git tags | `v0.3.0` at `e04b26d` |

The startup byte count was not rerun for this draft. Rerun `workbench-startup.spec.mjs` on Boat before
quoting it as current.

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

- Merge the April prune and route-to-production branches, then the owner runs the items above.
- Rerun `workbench-startup.spec.mjs` and update the success-measures table with the result.
- Triage what the walkthrough and live run find. Fix those first.

### July to August: consolidation (P1)

- Use the walkthrough notes to delete Workbench controls that no documented workflow or browser spec uses,
  as in the April pass. Candidates need evidence, not a hunch.
- Add browser coverage only for documented flows that no spec in `tests/browser` exercises.
- Keep `docs/workbench.md` (2,041 lines) shrinking. Move each worked example into the tutorial only if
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
