# Architecture

Jev Lab is a local web application. One Python process serves static pages, accepts JSON API
requests, holds simulation state, and calls TypeSafe through a shared client. The frontend uses
native JavaScript modules and browser APIs; no compilation is required.

## Request flow

```mermaid
flowchart LR
    Browser[Browser UI] -->|same-origin request| Server[Python HTTP server]
    Server --> Checks[Request checks]
    Checks --> Logic[Demo or Workbench logic]
    Logic -->|state and typed questions| Client[JevClient and SpendGuard]
    Client --> SDK[TypeSafe SDK]
    SDK --> API[Configured TypeSafe API]
    API -->|typed answers and usage| Logic
    Logic -->|composed result and trace| Browser
    Logic --> World[Local simulation state]
```

[`server.py`](../server.py) builds one `App` from the settings and serves it. The `App` holds everything the
routes share: the settings, the client, the simulation state and the session token. Each request passes the checks in
`jev/security.py`, then its route gets the `App` and the JSON body and returns the JSON to answer with.

| Module | Responsibility |
| --- | --- |
| [`jev/web/app.py`](../jev/web/app.py) | `App`: shared state, and the connection status shown in the top bar |
| [`jev/web/http.py`](../jev/web/http.py) | The socket side: request framing, size and time limits, connection limit, security headers, and the log |
| [`jev/web/response.py`](../jev/web/response.py) | Answers, and the status and `reason` each exception maps to |
| [`jev/web/pages.py`](../jev/web/pages.py) | Pages, static files, asset versions, module preloads, and the Content Security Policy |
| [`jev/web/routes/`](../jev/web/routes/__init__.py) | JSON routes by area: connection, demos, Workbench, datasets, checks, and scoring |
| [`jev/web/fields.py`](../jev/web/fields.py) | Request fields that several routes read |

`render_page` sends each page with what its first paint needs: a per-process token, the connection
status, the top bar ([`static/partials/topbar.html`](../static/partials/topbar.html)), the stored theme and
preload links for the modules it imports. Scripts and styles are requested under `/v/<asset version>/`. The
version changes when a file in `static/js` or `static/css` does, so browsers keep those files until then.
[`static/js/api.js`](../static/js/api.js) adds that token to requests. The trace drawer's
**Open in Workbench** passes the inspected request to the Workbench through the browser's `localStorage`
([`static/js/handoff.js`](../static/js/handoff.js)). Each click stores its request under a random ID.
The receiving tab reads the ID from the URL fragment, replaces the fragment with `#build` and
removes the matching entry. The handoff needs no server route.
Compare's **Reverse A's options** builds its order-check variant in the browser
([`static/js/variants.js`](../static/js/variants.js)), and Label agreement shapes the labels it sends
([`static/js/agreement.js`](../static/js/agreement.js)). These modules have no DOM code, so `tests/js` tests them under Node.
The Workbench page's entry, [`static/js/workbench.js`](../static/js/workbench.js), boots the page, switches
tabs and renders; each panel (Build, Tests, Bulk, CSV import and health, labeling, datasets, checks, drift, the
review queue, Calibrate, costs, Policy, Compare) lives in a `static/js/workbench-*.js` module, and all of them
share the page state `W` from [`static/js/workbench-state.js`](../static/js/workbench-state.js). The browser
loads them as ES modules. Bulk, Tests, Compare, and Examples load on demand. Bulk brings its
guidelines and Policy and Review Lab builders. Build loads its result renderer on the first
Run, Check questions, or Export code action. The guide and Compare share Bulk's row helpers
without loading the panel. Compare's **Load sample rows**
action loads the Bulk code that checks for unsaved dataset repairs before replacing rows.
The saved-test catalog loads when Tests opens or after Build saves a test. There is no build step.

[`jev/client.py`](../jev/client.py) is the application boundary for external API access. It
constructs requests, translates transport errors into `JevError`, records latency and usage,
estimates cost, and checks the local budget and rate window. It uses the official SDK on Python 3.10+.
Requests with images or Box questions carry TypeSafe's images header, and the SDK uploads pictures
as multipart file parts. Request traces replace image bytes with a short description.

## Shared frontend modules

Pages import what they use from these modules in `static/js`. The server preloads every module a page's entry
imports, so keep static imports in the form `import { a } from "./name.js";`.

| Module | Holds |
| --- | --- |
| `dom.js` | `h()`, selectors, `mount()`, which keeps focus across redraws, and `more()`, a disclosure that stays open |
| `api.js` | Requests with the session token, the connection status and its pill |
| `chrome.js` | The top bar, commands and keyboard shortcuts. Every page calls `initChrome()` |
| `dialogs.js` | Loading on first use, Escape, the Tab wrap and focus return |
| `format.js` `icons.js` `answers.js` `photos.js` `toast.js` `theme.js` `download.js` | One kind of output each |

`settings.js`, `palette.js` (with keyboard help), `inspector.js` and `photo-prepare.js` load the first time someone
uses them, through `load()` in `dialogs.js`. They import only what every page has already loaded, so each opens with
one request. A failed load shows a message, and the next try asks for the file again under a new address.
`tests/js/startup-modules.test.mjs` keeps them off the startup path, and `workbench-startup.spec.mjs` limits the
JavaScript a page loads at startup. No module may turn text into HTML or into a `style` attribute: the Content
Security Policy in `jev/web/pages.py` blocks both.

## Judgments and policy

Demo modules build typed questions, consume answers, and combine them with deterministic rules.
Questions should ask about one dimension at a time. Model answers do not replace code-level
arithmetic, lookups, or authorization checks.

| Module | Responsibility |
| --- | --- |
| [`jev/hello.py`](../jev/hello.py) | Homepage playground: four questions against one message |
| [`jev/shield.py`](../jev/shield.py) | Email questions, sender facts, weights, verdict rules, and screening one message or a batch |
| [`jev/dispatch.py`](../jev/dispatch.py) | Candidate extraction, typed action resolution, policy checks, and confidence thresholds |
| [`jev/approvals.py`](../jev/approvals.py) | Dispatch approvals: the plan each open page was shown, and the only action that page may run |
| [`jev/autopilot.py`](../jev/autopilot.py) | Combined Shield/Dispatch requests, comparison worlds, approvals, and call benchmark |
| [`jev/claims.py`](../jev/claims.py) | Photo questions, a Box for the damage, order facts, and the refund decision |
| [`jev/counter.py`](../jev/counter.py) | Per-turn chat judgments, fixed reply templates, and a pure replay of the frustration streak, missed count, and sticky handoff policy |
| [`jev/reviews.py`](../jev/reviews.py) | Review questions about the words alone, the topic-to-team table, priority cuts, the stars-versus-tone mismatch, and the triage action |
| [`jev/find.py`](../jev/find.py) | Document line IDs, ranking, and answer-existence judgments |
| [`jev/play.py`](../jev/play.py) | Game sessions, hidden words, turn limits, and probability-based replies |
| [`jev/workbench.py`](../jev/workbench.py) | Request validation, saved tests, expectations, saved datasets of labeled rows, bulk calls, and code exports |
| [`jev/lint.py`](../jev/lint.py) | Question checks: plain-code findings about a request before it is run, such as backticked paths the state lacks, repeated questions, options or levels, and compound questions, each linked to TypeSafe's guide |
| [`jev/csvimport.py`](../jev/csvimport.py) | CSV import: delimiter detection, a use for each column, and label cells checked against the questions and put under `_expect` |
| [`jev/calibrate.py`](../jev/calibrate.py) | Accuracy, confusion, reliability, threshold sweeps, and 95% Wilson intervals over labeled Bulk answers |
| [`jev/policy.py`](../jev/policy.py) | A gate over several questions at once: automation, joint accuracy, per-question holds and errors, and a threshold search for target accuracies, measured or at 95% confidence |
| [`jev/holdout.py`](../jev/holdout.py) | Five-fold cross-validation of tuned thresholds: deterministic folds by row, tuning on the other folds, and pooled accuracy on held-out rows |
| [`jev/cost.py`](../jev/cost.py) | Thresholds chosen by price: per-row costs from a review price, a default mistake price, and prices for specific mistakes; the cheapest gates on one or several questions; the cost at every threshold; and a cross-validated cost on held-out rows |
| [`jev/checks.py`](../jev/checks.py) | Checks: a gate saved with a dataset, rerun over its rows and judged against an accuracy and an automation target; used by the Workbench and `scripts/check.py` |
| [`jev/history.py`](../jev/history.py) | Dataset revision history: keeps the file each dataset write replaces or deletes under `data/workbench/datasets/.history/` (newest 20, gitignored), lists revisions by counts only, and previews and restores one through the replacement preview's validation and file-token check |
| [`jev/testsplit.py`](../jev/testsplit.py) | Test split: marks a random share of a dataset's labeled rows `"_test": true`, held out of every tuning panel and Compare, and scores a gate on them on request, recording each look but never its answers |
| [`jev/upgrade.py`](../jev/upgrade.py) | Upgrade: a check's dataset asked of its tuned-on version and a candidate, both live; the saved gate judged on each, a paired McNemar comparison, changed answers, and the gate retuned on the candidate at the check's targets, cross-validated |
| [`jev/drift.py`](../jev/drift.py) | Drift: a check's dataset and unlabeled new rows, both run live, compared through its gate: automated share, answer mix, and confidence, each with a Holm-adjusted test, and an estimated accuracy on the new rows |
| [`jev/decisions.py`](../jev/decisions.py) | Review queue: an exported gate's decision lines read back as rows to label (every review row, starting from the answers it cleared, and a seeded random audit sample of automated rows, starting empty), appended to the check's dataset as rows and labels, with the audit's accuracy and 95% interval against the check's target |
| [`jev/gate.py`](../jev/gate.py) | Gate export: a Policy gate or a saved check written as a Python or JavaScript module whose `decide(state)` asks the questions and routes the row by the thresholds |
| [`jev/slices.py`](../jev/slices.py) | Accuracy by slice: scored rows grouped by a field of their input, with intervals and a one-sided Fisher exact test against the other slices |
| [`jev/rules.py`](../jev/rules.py) | Consistency rules: "if A = x then B in y, z" over one row's answers, which rows break each rule, and on labeled rows whether those rows' answers are wrong more often; Policy and its relatives send rows that break one to review |
| [`jev/agreement.py`](../jev/agreement.py) | Label agreement: a seeded random sample of a dataset's labeled rows without their labels (also as CSV), a second person's labels compared per question (agreement with a 95% interval, Cohen's kappa, the rows that differ), and settled labels written back; rows matched by a hash of their content |
| [`jev/review.py`](../jev/review.py) | Label review: answers that disagree with their labels, ranked by the probability the label got, and unlabeled rows ranked by distance to a threshold |
| [`jev/compare.py`](../jev/compare.py) | Side-by-side calibration of two variants, paired right/wrong counts, McNemar's test, disagreements, a cascade sweep, and agreement by question, including the order check for reordered Choice options and the input check for perturbed rows |
| [`jev/orders.py`](../jev/orders.py) | Order averaging: a question set's Choice options reversed, and the two calls' answers averaged option by option, for a Compare variant that asks in both orders |
| [`jev/perturb.py`](../jev/perturb.py) | Seeded rewrites of a Bulk row that keep its meaning (typos, lowercase, an unrelated sentence, shuffled fields), for Compare's input check |
| [`jev/examples.py`](../jev/examples.py) | Workbench example question sets |
| [`jev/world.py`](../jev/world.py) | Fictional business state, deterministic action checks, and mutations |
| [`jev/scenarios.py`](../jev/scenarios.py) | Synthetic inbox messages, labels, and commands |
| [`jev/config.py`](../jev/config.py) | Project paths and environment/`.env` configuration |
| [`jev/envfile.py`](../jev/envfile.py) | Git safety checks and atomic key-file writes |
| [`jev/images.py`](../jev/images.py) | Image validation against TypeSafe's limits, sample pictures, references, and trace placeholders |
| [`jev/security.py`](../jev/security.py) | Loopback Host, Origin, Fetch Metadata, session-token, and content-type checks |

Shield reweighting, Dispatch replanning, and Workbench calibration, costs, label review, slices, policy, holdout, and comparison
scoring reuse existing model answers without another API call. CSV import only reads the file into rows. A Workbench comparison run makes one call per row
and variant, interleaved by row; scoring uses only rows that both variants answered. The cascade
reads each threshold's accuracy, cost, and latency from those same answers and per-call usage.
Autopilot merges both sets of questions into a single request with prefixed IDs, splits the
answers, and evaluates integrated and Dispatch-alone paths against separate worlds. The
Dispatch-alone comparison reuses those answers; it does not make an additional model call.
The explicit benchmark makes five calls: two sequential, two parallel, and one merged. The
summary compares the merged call's measured input tokens with each two-call mode.
When an email has a photo attached, Claims' photo questions join the same merged request, and an
emailed damage refund needs the photo to show the damage it describes. Claims displays the order
facts used by the last successful check for that order. Claims changes its policy without another
call, the same way Shield reweights.
Reviews does too, and so does changing a review's stars: they never reach the request, because
code compares them with the tone Jev reads from the words.

## State and persistence

- Dispatch has one in-memory `World`. Autopilot has independent integrated and comparison worlds.
  Resets and server restarts restore their seed state. Actions do not call real business systems.
- Games and Autopilot processing records also live in memory. When a game is evicted, Play keeps
  the turns already shown and offers a new game. Starting it makes no model call.
- Workbench items are written to `data/workbench/<id>.json`. They persist across restarts and are
  intentionally available for version control. They contain input data and expectations.
- `.env` stores optional local configuration and an API key; it must stay gitignored and untracked.
- Workbench pictures are saved in `data/workbench/images/`, named by a hash of their bytes: a saved test's
  images, and the pictures **Add pictures** stores for Bulk rows, which name them under `_image`.
- Workbench datasets are written to `data/workbench/datasets/<id>.json`: Bulk rows, their `_expect`
  labels, optionally the question set, consistency rules, and a saved check. The directory and its
  `.history/` revisions are gitignored. Dataset files hold inputs, human labels, and configuration.
- Bundled sample documents and rows live in `data/samples/`; the Bulk tickets in `tickets.jsonl`
  carry `_expect` labels for Calibrate. Sample pictures live in `static/img/samples/` and are drawn
  by [`scripts/draw_samples.py`](../scripts/draw_samples.py). Screenshots live in `docs/screenshots/` as lossless WebP files.

The HTTP server uses one thread per connection, up to 64. Shield batch and Workbench evaluation use bounded thread pools;
Workbench bulk concurrency is eight. A 401 or 402 stops either batch from starting further calls,
and a single Shield failure stays on that message instead of failing the whole batch. Dispatch
will only run a call that this process has already planned, and it re-checks block rules against
the current world first. The client synchronizes spend accounting (including in-flight budget
holds) and SDK creation, and worlds use locks for mutations. This is still a single-user demo,
with no database, durable job queue, or multi-process coordination.

## Offline tools

Build checkpoints, Policy rule effects, Review identical inputs and Toolbox calculators
load from their Workbench panels as needed. They use page-session inputs and results. The
command palette provides navigation and guarded page actions without sending a model request.
Toolbox calculators and Compare's retry estimate use numeric helpers in `static/js/stats.js`.

On the server, `jev/lint.py`, `jev/health.py` and `jev/preflight.py` call advisory checks
directly. Findings under `advisory` are outside the built-in counts and Bulk run confirmations.
These checks use the supplied questions, row metadata and input types without a model call.
They run through `jev/advisory.py`'s `run_checks`, which logs a check that raises and reports it
as a `<prefix>/check-failed` finding naming the check, so the rest of the report stays available.

## Test boundaries

The offline suite feeds API-shaped fake answers through real policy code, exercises the SDK
through an in-memory transport, and checks the HTTP handler over loopback. It verifies program
behavior without depending on live model judgments.

[`scripts/validate.py`](../scripts/validate.py) exercises the bundled scenarios using real API
calls and reports observations and mismatches for human review. With `--strict`, it exits nonzero
when an expectation is missed or a scenario fails to finish. Workbench saved expectations provide another
way to compare actual model results over time. [`scripts/check.py`](../scripts/check.py) is a
gate: it reruns the checks saved with Workbench datasets and exits nonzero when one misses its
targets, but only on the rows and labels its datasets hold. Its `--drift` mode compares unlabeled rows
with a dataset, which says when those rows stop looking like it, not whether the gate is still right on them.

For setup and contribution checks, see [CONTRIBUTING.md](../CONTRIBUTING.md). For trust boundaries,
key handling, and the limitations of estimated spending guards, see [SECURITY.md](../SECURITY.md).

Counter sends the labeled conversation and latest customer message in one request per turn. The
browser owns the transcript and the server stores no chats. `/api/counter/decide` replays saved
answers without a call. Policy replay shows alternative decisions and preserves sent replies and the
context of later judgments. Sending pauses until replay succeeds for the current policy. The turn
endpoint checks the transcript for a sent handoff and applies the current policy to the prior answers
before calling Jev.
