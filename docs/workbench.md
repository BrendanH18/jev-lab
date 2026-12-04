# Workbench guide

Open `/workbench` on your running Jev Lab server. The Workbench lets you edit requests, inspect
answers, save expectations, evaluate batches, and export requests for your own application.

## Route Reviews by topic

Start Jev Lab and set a TypeSafe API key through the [quick start](../README.md#quick-start). This
walkthrough uses four fictional reviews with human labels for `topic`. Triaging one review, running
four Bulk rows, and rerunning the saved check take nine model calls in total.

1. Open **Reviews**, pick a sample, and select **Triage review**. Open **Inspect JSON** on the result,
   then select **Open in Workbench**. In the new tab, **Build** shows the state and six questions the
   demo sent. The handoff carries the request. Build gets its own answers if you select **Run**.
2. Open **Bulk** and choose **Load labeled review rows**. Wait for **Rows · 4** and verify that
   **Current Build questions** is selected. Name the dataset `Review topics`, leave **Save the selected
   questions with the rows** checked, and select **Save rows and labels**. When saving finishes, check
   the spend preview and select **Run 4 rows**. The four [labeled examples](#labeled-review-rows)
   hold human labels in `_expect`. Only `shop` and `review` are sent as state.
3. In **Policy**, leave `topic` as the only selected gate. The threshold controls which `topic` answers go
   to automation. Read **automated** for the share of labeled rows that clear the gate and
   **accuracy** for the fraction of those answers that match their label. Try a tuned threshold
   if Policy finds one at your target. With four rows, treat the numbers as a walkthrough and
   use [held-out rows](#hold-out-test-rows) before relying on the gate.
4. Select **Export as a module**, choose **Python**, and select **Download gate.py**. Its
   [`decide(state)`](#export-a-gate-as-code) sends the Reviews questions and returns `auto` or
   `review` using your Policy threshold. Use the **Close** button on the export panel, then return to
   **Save as a check** in Policy. Choose minimum accuracy and automation targets and select
   **Save check to review-topics**. This stores the
   configuration with the dataset so you can rerun it.
5. Scroll back to the **Datasets** section in **Bulk**. Find **Review topics**, review its spend
   estimate, and select **Run check · 4 calls**. The check makes fresh model calls and reports
   accuracy and automation against your saved targets.

You can also rerun the saved check from the repository root with `scripts/check.py`. Save the key
to `.env` from the app or set `TYPESAFE_API_KEY` in the shell that runs the check.

```sh
uv run --locked scripts/check.py review-topics --estimate
uv run --locked scripts/check.py review-topics
```

See [Keep a gate as a check](#keep-a-gate-as-a-check) for the command's exit statuses.

Try **Autopilot** next to see how two question sets compose in one call. Inspect its request for
the `shield.` and `dispatch.` question prefixes, then see how the two sets feed separate decisions.

### Labeled review rows

The [sample file](../data/samples/reviews.jsonl) contains four fictional Harbor Coffee reviews,
each labeled with its expected `topic`.

## Reference

Use **Basic** for Build and the Bulk path through Policy, export, and saved checks. Switch to
**Advanced** for the other Workbench tools. Expand **Workbench guide** for shortcuts based on your
current workspace. The shortcuts open panels, and you choose when to run, apply, or save.

- [Author a request](#build-a-request), [attach images](#add-images), or [save expectations](#save-expectations).
- [Run Bulk](#evaluate-rows-in-bulk), [import CSV](#import-a-csv), or [save a dataset](#save-rows-and-labels).
- [Tune a threshold](#measure-accuracy-and-choose-a-threshold), [fit a Policy](#gate-several-questions-at-once), or [export a gate](#export-a-gate-as-code).
- [Keep a check](#keep-a-gate-as-a-check), [compare incoming traffic](#compare-new-rows-with-a-checks-dataset), or [review routed rows](#label-the-rows-a-gate-routed).
- [Compare variants](#compare-two-variants) or review the [application limits](#application-limits).

### Build a request

State may be text or a JSON value. Questions are an object keyed by stable question IDs. Start
with this fictional support ticket and paste the questions into the JSON editor:

**State**

```json
{"text": "Order A-1041 arrived damaged. Please refund it."}
```

**Questions**

```json
{
  "department": {
    "type": "choice",
    "instructions": "Which team should handle this ticket?",
    "criteria": {
      "billing": "Refunds, charges, or payment questions",
      "shipping": "Delivery tracking or missing parcels",
      "other": "Anything else"
    }
  },
  "wants_refund": {
    "type": "noul",
    "instructions": "Does the customer explicitly ask for a refund?"
  },
  "urgency": {
    "type": "score",
    "instructions": "How much time pressure does the ticket express?",
    "criteria": [
      "No deadline or time pressure",
      "Soon, without an immediate deadline",
      "Immediate action or an explicit urgent deadline"
    ]
  }
}
```

**Run** makes a live, paid call. Inspect each answer and its probabilities, then open **Inspect
JSON** to see the exact request and response. Adjust the questions or criteria and rerun to
compare. The built-in examples provide thirteen starting patterns.

Use **Duplicate** on a question to make an independent copy with a unique ID. Copies have no
expectations yet. The arrow buttons move questions, Choice options, or Score levels; moving a
Score level changes its numeric meaning. Expectations stay keyed to the question ID. **Undo
remove** restores the last removed question and its expectations unless that ID has been reused.
**Collapse** hides a question's controls while keeping its edits; **Expand** brings them back.

Open **Question diff and checkpoints** to compare authored questions as you edit. Save a checkpoint,
then preview and apply a restore when needed. Checkpoints last for the current page session.

**Format JSON** indents object/array state and leaves plain text unchanged. Valid JSON with
duplicate keys is rejected before running, checking, exporting, or saving, so parsing cannot
silently throw away inputs. The request summary shows counts by question type, UTF-8 state-text
bytes, and pictures; these are input counts, not model usage or a token estimate. Unapplied
Raw JSON edits remain visible as a warning after switching to the editor. Apply them or use
**Discard Raw edits**, which asks before discarding them.

### Check your questions

**Check questions**, beside **Export code**, reads the request for common mistakes before you pay for
a call. It is plain code, so it makes no model call and costs nothing. Each finding names its question
and links to the part of TypeSafe's guide,
[How to build with System One](https://docs.typesafe.ai/concepts/how-to-build-with-system-one), that
the advice comes from.

A **problem** is almost certainly a mistake:

| Finding | What it means |
| --- | --- |
| A path the state lacks | A backticked path, such as `` `ticket.from` `` or `` `lines[2]` ``, names nothing in the state, so the model cannot see what the question points at. A text state has no fields at all. Picture references are not paths |
| The same question twice | Two questions of the same type have the same instructions and criteria, once case and sentence punctuation are ignored. Signs and operators such as `-`, `<`, and `>` count |
| Options or levels alike | Two Choice options, or two Score levels, have the same description, so the model cannot tell them apart |

**Advice** is a pattern the guide recommends against. It may still be what you meant:

| Finding | What it means |
| --- | --- |
| Several questions | The instructions hold more than one question mark. Question marks inside quotes or backticks, such as a quoted search query, do not count |
| Long instructions | Text instructions run past 60 words |
| An option without a description | Some Choice options are described and others are not. Options that all go undescribed, such as weekdays, are fine |
| Options with different fields | Choice options are described by objects with different fields, or by a mix of objects and text |
| A Noul without criteria | A Noul lacks a `true` or a `false` criterion that says what a yes or a no means |
| Fields in text | The state is text with two or more `Key: value` lines, which read better as JSON fields |

The checks read text, so they can question something that works. Run the question and read its
answers before you rewrite it. When the Question checks panel is open, **Run** checks the request it
sends again. A test in `tests/test_lint.py` requires that no demo or example request has a problem.

`POST /api/workbench/lint` takes `state`, `questions`, and optional `images`, the Build tab's pictures
keyed by reference. It returns `findings`, each with its `level` (`problem` or `advice`), `code`,
`question` (or `null` for the state), `message`, and `guide` link, problems first; `counts` per level;
and `guide`. The `advisory` object has additional findings and its own counts. Checking questions
makes no model call.

### Add images

Images and Box questions are early TypeSafe features, labeled
[dreamer-ready](https://docs.typesafe.ai/images): fine for prototypes, but the request format and
accuracy can change between releases.

Add up to four pictures under **Images**, from the sample drawings or by uploading a PNG or JPEG.
Uploads are resized in the browser so each side is 280 to 1568 pixels, and re-encoded as JPEG.
Each picture gets a reference such as `photo-3fa9c1d2e7`. Wherever that reference appears in the
state or in a question, the model sees the picture instead. Adding a picture to an object state
creates a `photo` field for it; questions then point at it as `` `photo` ``. Every picture must be
referenced, or the run is refused before any call is made.

A **Box** question finds one thing in a picture and returns its four edges as fractions of the
picture's width and height. It takes no criteria:

```json
{
  "beans_spilled": {"type": "noul", "instructions": "Are coffee beans spilled outside the bag in `photo`?"},
  "spill_box": {"type": "box", "instructions": "the spilled coffee beans in `photo`"}
}
```

A Box always returns a box, even when the target is missing, so pair it with a Noul that asks
whether the target is present. Box needs Jev 1.14 or later; choose the model from the key menu in
the top bar. Jev Lab sends the `TypeSafe-Danger-Zone-Images: true` header for you, and the
Answers panel draws each Box on the picture its question names. The **Find it in a photo** example
shows the pattern.

### Start from a demo's request

Every demo shows its request in **Inspect JSON**. **Open in Workbench**, at the top of that drawer,
opens the Workbench in a new tab with that request in Build: the state and questions exactly as the
demo sent them, and its pictures. A sample picture comes by name. An uploaded photo, such as one you
checked in Claims, comes from the page that uploaded it, so open it before you reload that page. The
demo's answers do not come along: **Run** asks the model again, with the model chosen in the top bar.

From there, everything in this guide applies to the demo's own questions. Reword one and compare,
save the run as a test, copy the questions into Bulk to run them over your own rows, or export them.
Autopilot's request combines Shield's and Dispatch's questions, with `shield.` and `dispatch.`
prefixes on their IDs. Play's request includes the secret word, so its drawer only opens once the game
is over.

The request moves between the tabs through your browser's local storage and never reaches the
server. The Workbench reads it once when it loads, then removes it; a request not opened within two
minutes is ignored. A request too large to store, usually because of a large photo, shows an error.
In that case, open the Workbench and add the photo there.

### Save expectations

Save a run as a test, name it, and edit its expectations to the behavior you intend. Defaults
reflect the observed answer; review them rather than treating them as ground truth.
If the name produces an ID that is already in use, choose another name and save again. To update
an existing test, open it from **Tests**.

Expectations are keyed by question ID:

```json
{
  "department": {"choice": "billing", "min": 0.7},
  "wants_refund": {"min": 0.8},
  "urgency": {"min": 0, "max": 1}
}
```

| Question type | Supported checks |
| --- | --- |
| Choice | `choice` checks the selected option; `min`/`max` bound the probability of that selected option |
| Noul | `min`/`max` bound the `noul` value between 0 and 1 |
| Score | `min`/`max` bound the returned numeric score |
| Box | `box` holds the expected edges; `iou_min` (default `0.5`) is the least overlap, as intersection over union, that passes |

Bounds are inclusive and must be finite numbers. Use a minimum no greater than the maximum.
Probability bounds, box edges and IoU bounds must be between 0 and 1. Use an option from the
Choice question and order the box edges left to right and top to bottom. Omit the question ID
to leave an answer unchecked. A saved test keeps those answers unchecked when opened in Build.

Saving rejects invalid expectations and unknown expectation IDs. The editor drops expectations
for questions you removed. A saved test with invalid expectations reports an error before making
a model call. Open it from **Tests**, choose **Repair expectations**, and save the corrected JSON.
Valid saved tests make new API calls on each run. Missing answers fail the run. Pin
`TYPESAFE_DEFAULT_MODEL` to a specific version when you want to compare wording changes against
the same model. If a test changes between the spend preview and the run, preview the saved tests
again before running them.

In **Tests**, combine text search with status and question-type filters, then sort by name,
question count, or saved order. Status reflects the latest result for the unchanged saved test
in this page session: passed, failed expectations, error, or not run.

Select individual tests or **Select visible** to add the current matches to your selection.
Hidden selections stay selected, and **Clear selection** empties the selection. **Run selected**
previews and runs exactly those IDs; an empty selection runs nothing. **Run all** still runs
every saved test regardless of filters. **Rerun failed / errors** retries the current session's
unsuccessful tests, including hidden ones. Each run makes fresh paid calls, with duplicate clicks
blocked while its spend preview or run is pending. A changed selection or saved request during
the preview requires another deliberate run.

Partial runs retain the other tests' session results. The summary counts the latest result per
test, while session spend and wall time add every completed batch, including reruns. Deleted
or changed tests lose their stale results; deleting a test also removes it from the selection.
**Clear session results** clears these temporary results and totals without deleting tests.

Tests persist in `data/workbench/` as JSON containing state, questions, expectations, and notes.
Sample drawings are saved by name. Uploaded pictures are saved beside the tests in
`data/workbench/images/`, named by a hash of their bytes. These files can be committed, so use
synthetic data and review each fixture and picture first.

### Evaluate rows in bulk

Supply one row per line or a JSON array. A text line becomes an object using the selected field
name (default `text`); a line that is a JSON object, and every object or array in a JSON array,
is sent as its own state. The same question set is evaluated for every row, with eight concurrent
calls. The results can be sorted and exported as CSV.

Empty rows are removed, and only the first 200 remaining rows are processed. Each row uses a
separate model call. A missing-key or budget error stops new work where possible; already admitted
calls may complete. Per-row errors remain visible in the results.

#### Retry a partial run

After a run with failed or skipped rows, **Retry unanswered rows** sends only those rows again.
Expand the row chooser to select specific unanswered rows. Filter it to failed or skipped rows,
then select or clear the shown rows, or change individual checkboxes. Filters only change what is
shown: selections in other filters stay selected. Clear every selection to disable the retry;
an empty selection never starts the whole batch.
Its spend preview counts just the retry's calls and shows their cost upper bound. Successful answers
stay in the current page session, along with labels you typed in the results table. Row numbers,
duplicate copies, pictures, and held-out markers keep their original positions. Completion counts
update when the retry finishes; cost, input tokens, and wall time include all attempts. Evaluation reports
refresh against the combined answers.

Retry requires the original rows, ordered questions, and model settings. If any changed, run the
whole batch again. When successful answers identify a single model version, retries ask that version
so an alias moving cannot mix versions in one result. These answers live only in the page: reloading
does not restore a partial run. Retry is an explicit paid action, and never saves answers to a dataset.

`POST /api/workbench/bulk` and its `kind: "bulk"` spend preview accept optional `indices` and `model`.
Indices address the original nonempty rows after the 200-row cap, starting at zero; duplicates in the
inputs keep separate indices. A selection must contain unique, valid indices. An empty selection
never runs the whole batch. Bulk returns selected results with their original indices and a `model`
field naming the requested configuration used for every call in that attempt.

#### Preview the spend before a paid run

Next to every paid Workbench run button (Bulk's and Compare's **Run** buttons, a saved check's **Run
check**, the **Compare** buttons under **Compare new rows** and **Try a new version**, and **Run all
tests**) a short line previews the run, for example `120 calls · ≤ $0.0040 · fits the $1.98 left in this session's budget`. Hover it for
the calls per part (each Compare variant, the dataset rows and the new rows, the tuned-on version and the
candidate), the test rows left out, and any notes. It refreshes a moment after you change the rows,
questions, variants or model.

The server (`POST /api/workbench/estimate`, [`jev/estimate.py`](../jev/estimate.py)) builds the requests the
run would send through the same code the run uses, and adds up the high estimate each live call holds
against the session budget until it settles (two characters per token, plus a fixed allowance for each
use of a picture). So the dollar figure is an **upper bound**, rounded up, never a measured cost; the
bill is usually far lower. The call count follows each run: one call per row in Bulk, after the 200-row
cap; one per row and Compare variant, two for a variant that averages both orders, with test rows left
out; checks, drift and upgrades send only the dataset's tuning rows; drift adds the new rows that are not
test rows; an upgrade asks both versions. When the first half of a drift or upgrade run stops early the
run skips the second half; the preview still counts both.

Estimating makes no model call and reserves nothing in the budget. When the upper bound is more than
the budget left, the line turns amber and the run asks you to confirm before it starts; the budget then
stops the run once it is spent, and the remaining rows get no answer. A run that cannot be estimated
(for example, a Box question on a row without a picture) shows no line; starting it shows the preview's
error and asks before it runs, so you can cancel and fix the input or start it anyway. In the terminal, `uv run scripts/check.py <id> --estimate` prints the same preview for a
check, and composes with `--model`, `--drift rows.jsonl` and `--upgrade-to <version>`.

#### Picture rows

A JSON row can carry a picture under `"_image"`: the name of a bundled sample (`torn-bag`,
`intact-bag`, `crushed-box`, `grinder-ok`) or of a picture added with **Add pictures**. The picture is
sent with the row as an image asset, and the row's state names it under `photo`, so a question can
ask about `` `photo` `` as Claims's questions do. `"_image"` never reaches the model as text, and a
picture row cannot have its own `photo` field.

```json
{"customer_note": "The bag arrived torn.", "_image": "torn-bag", "_expect": {"damage_visible": true, "damage_box": {"left": 0.45, "top": 0.36, "right": 0.68, "bottom": 0.58}}}
```

**Add pictures** resizes the chosen PNG or JPEG files in the browser, as Build does, stores them under
`data/workbench/images/` by a hash of their bytes, and adds one row per picture. Review those files
before committing them. To try it without photos of your own, name the samples in rows and open the Claims
demo's request in the Workbench (**Inspect JSON**, then **Open in Workbench**) for its photo questions, Box
included.

Box questions run in Bulk when every row has a picture. Label a Box with its four edges, as fractions
of the picture's width and height. Calibrate counts a Box answer as right when it overlaps its label
with an intersection over union (IoU) of at least 0.5, as a saved test's default does, and shows the
mean overlap. A Box has no options, so its gate reads its confidence under either signal, and it has no
confusion matrix. Policy, the costs, and the check on unseen rows read Choice, Noul, and Score answers
only. Exported gates accept the same picture rows and return Box coordinates, while their thresholds
still read only Choice, Noul, and Score. Copy the pictures into the exported gate's working directory
or pass an image directory to its `decide` function. See [Export a gate](#export-a-gate-as-code). A dataset saved
with Box questions needs a picture on every row. Images are dreamer-ready in TypeSafe's terms, and each
picture adds image tokens to its row's call.

### Check dataset health

Before running Bulk, choose **Check dataset health** to inspect the current rows and selected
questions for duplicate inputs, conflicting labels, missing or invalid labels, and tuning/test
overlap. Findings refer to row numbers and never reveal held-out label values. Inspection makes
no model calls and saves nothing; fixes stay manual.

**Label coverage by slice** offers input fields with 2–20 distinct normalized values. Choose a
field such as channel or language to see each value's row and distinct-input counts, plus valid,
missing, and invalid label counts per question, separately for tuning and held-out rows. Missing
field values form a **(none)** slice. Labels and test markers are excluded from the field selector.
Grouping uses the same full normalized value identity as **By slice**; long values are shortened
only for display. Exact-input identity ignores labels, test markers, and JSON field order while
retaining picture names. Repeated inputs can increase row counts without increasing distinct inputs.

These counts describe label availability, not accuracy, representative coverage, or a saved
check's slice-target pass. Editing rows or selected questions hides the old report; check again
to inspect the changed data.

### Import a CSV

Labeled data usually lives in a spreadsheet. **Import CSV**, beside **Load sample rows**, turns one
into rows. Choose a file or paste the text. The first line must name the columns; commas, tabs, and
semicolons are detected from it. Pick the questions to run first, because label columns are
checked against them.

Each column gets a use, which you can change:

| Use | What happens to the cell |
| --- | --- |
| Model reads it | It becomes a field of the row, named by the column. A row is an object of these fields; empty cells are left out |
| Label for a question | It goes under `_expect`, so the model never sees it |
| Skip | It is left out |

Columns start with a use chosen from their names. `label:department`, `expect:department`, and
`_expect.department` label `department`. A column named like a question, ignoring case, labels it too,
unless a `label:` column for that question exists. The CSV that **Download CSV** writes names its
answer columns by question, so those are skipped. Every other column is read by the model. Its
`row` column holds each row as it was, so when `row` is the only column the model reads, each cell
becomes the row itself. One column labels each question: choosing a label for a column takes it
from the column that had it, and that column becomes Skip.

| Question type | A label cell may be |
| --- | --- |
| Choice | An option key. Case and surrounding spaces are ignored when only one option matches |
| Noul | `yes`/`no`, `true`/`false`, `y`/`n`, or `1`/`0`, in any case |
| Score | A level number, starting at `0` |

An empty label cell leaves that row unlabeled. A value that fits no answer, such as an option the
question does not have, is left out and listed under the column table, so you can fix the file or
the question. Rows with nothing for the model to read are left out, and so is every row after the
first 200. **Put rows in the rows box** replaces the rows box with JSON lines that carry the labels,
asking first if that would lose unsaved rows. Run them, or [save them as a
dataset](#save-rows-and-labels). Importing makes no model calls.

`POST /api/workbench/import` takes `text`, optional `questions`, and optional `columns`, a use for
each column by name: `state`, `skip`, or `label:<question id>`. It returns `delimiter`, `columns`
(each with its `name`, `use`, and first `samples`), `rows`, the counts `dropped` (past 200), `empty`,
and `labeled`, `labels` per question, and `problems`, one per value that fits no answer: its `column`,
`question`, `value`, and number of `rows`.

### Measure accuracy and choose a threshold

A JSON row can carry labels under `_expect`, keyed by question ID. Jev Lab removes them before the
call, so the model never sees them, and returns them beside the answers:

```json
{"text": "I was charged twice. Please fix this today.", "_expect": {"department": "billing", "is_urgent": true, "frustration": 1}}
```

| Question type | Label |
| --- | --- |
| Choice | An option key, such as `"billing"` |
| Noul | `true`/`false`, or `"yes"`/`"no"` |
| Score | A level number, starting at `0` |

**Load sample rows** fills the box with 40 support tickets labeled for the sample questions. After
a run, **Calibrate** scores one question against its labels. It makes no model calls: it reuses the
answers already returned. It shows:

- accuracy, and a confusion matrix of labels against answers;
- a reliability table that compares stated probabilities with observed outcomes, and its average
  gap (expected calibration error);
- a threshold slider and chart. Rows at or above the threshold are automated and the rest go to
  review. The chart shows the share automated, the accuracy of those rows, and a 95% interval
  for that accuracy. The shortcuts give the lowest threshold that reaches 90%, 95%, or 99%
  accuracy;
- the Python gate for the chosen threshold.

An answer counts as right when the selected Choice option equals the label, when P(yes) ≥ 0.5
agrees with a Noul label, or when a Score's most likely level equals the labeled level. You can
gate on `confidence` (the answer's own field; a Noul uses |2p − 1|, so 0.40 matches P(yes) ≥ 0.7
or ≤ 0.3) or on the top probability. See TypeSafe's
[confidence guide](https://docs.typesafe.ai/confidence) for both measures.

A Score's levels are ordered, so answering 1 for a 2 is closer than answering 0. For a Score
question, Calibrate also shows how far off its answers are:

- how often the most likely level is within one level of the label, with a 95% interval;
- the mean error, in levels, of the most likely level and of the expected score (the
  probability-weighted level the answer returns as `score`);
- for each level k above the lowest, the cut on the expected score, in steps of 0.05, that best
  decides "the label is k or above" on these rows: an application that escalates when `score >= 1.5`
  acts on such a cut. The coarse steps keep a cut from fitting the gap between two rows.
  The table gives the cut's accuracy over every labeled row, how many rows it flags, and how many are
  labeled k or above. A level with no rows on one side of it gets no cut.

A cut is chosen on the same rows it is measured on, so its accuracy is optimistic; check it on rows
it was not chosen on before relying on it.

To label rows in the browser, use the label column in the results table. **Keep labels in rows**
rewrites the rows box as JSON lines that carry your labels, so the next run keeps them. To keep
labels past a reload, [save the rows as a dataset](#save-rows-and-labels). Thresholds
from a few dozen rows are a first look: each row of 40 moves accuracy by 2.5 points. Label more of
your own data before relying on a threshold, and pin the model version when you compare runs.

#### Recalibrate probabilities

In Calibrate, choose a question and signal, then **Fit and check probability maps**.
This reuses the current Bulk answers and labels with no extra model calls. Test rows
(`"_test": true`) are excluded and no answers or maps are persisted. Choice, Noul and
Score are supported; Box is excluded. At least 20 valid labeled rows are needed,
including both right and wrong answers and at least five distinct inputs. Invalid labels are excluded as in Calibrate.

Recalibration is for code that uses the chance an answer is right itself: the expected
cost of acting on an answer, a product of two answers' chances of being right, or a
chance shown to a person. The map returns that chance, not P(yes) or a class
probability, so it does not belong in a weighted sum of P(yes) values such as Shield's
verdict. It is not about routing. Calibrate and Policy already
choose thresholds against measured accuracy; monotone maps preserve ordering, though
flat portions can merge signals. Keep thresholds on the raw signals as tuned.

The input is exactly Calibrate's selected signal and whether its prediction was right.
Confidence may be a margin (Noul confidence is `abs(2*p-1)`), so this estimates the
probability of a correct prediction, not P(yes), a new class distribution, or a
replacement for Score's expected level. Top probability uses the predicted option's
probability (Score uses its most likely level).

Platt fits a nonnegative logistic slope on the signal's logit, with a small ridge,
clamping and Newton backtracking. Isotonic pools adjacent violations, groups tied
signals, clips outputs away from zero and one, and interpolates linearly between
knots (constant beyond the endpoints). The table compares ECE, Brier score and log
loss on fitting rows and pooled five-fold cross-validation. Lower is better.
Folds keep identical inputs together using the same grouping as **Check on unseen
rows**; at least five distinct labeled inputs are required. Every cross-validated prediction comes from a map fitted on the other folds.

Only cross-validated log loss selects the recommendation. A map must beat raw by
at least 0.01 and 1% of raw log loss; otherwise **Keep raw** is recommended. The
chart and expanded reliability tables show raw and mapped reliability. Small samples
remain uncertain; repeated selection on the same labels can still overfit.
**Copy Python** and **Copy JavaScript** each give a standalone `calibrated(p)` function for
the recommended map refitted on all tuning rows, or identity for keep raw. Pass the
same signal used here. Gate exports and saved checks continue to use raw signals.

#### Targets at 95% confidence

Accuracy measured on a sample is itself uncertain. Every accuracy in Calibrate, Policy, and Compare
shows a 95% Wilson score interval: the range of true accuracies these rows are consistent with.
Twenty automated rows that are all right give an interval of 84%–100%, so they cannot show 95%.

By default, a target such as "95% accurate" is met when the accuracy measured on these rows reaches
it. Choose **targets at 95% confidence** to require the interval's lower bound to reach it instead.
Calibrate's shortcuts, Policy's Tune, and Compare's "automates at" rows then name only thresholds
that these rows support with 95% confidence. A threshold must automate enough rows for that: with
every automated row right, 90% needs at least 35 rows, 95% needs 73, and 99% needs 381.

When a target cannot be shown with the rows you have, its shortcut estimates how many more rows like
these you would need to label: "label about 114 more rows like these (if ≥ 0.55 stays near 96%
accurate, automating 60%)". The estimate assumes a threshold keeps the share it automates and its
accuracy on the new rows. It takes that accuracy as (right + 1) / (automated + 2) rather than the raw
share, so nine automated rows that are all right count as about 91% accurate, not 100%. Among Calibrate's
thresholds, or the thresholds Policy's Tune passes through, it names the one that needs the fewest more
rows. An accuracy just above the target needs a great many rows, and one at or below it can never show
the target; then the shortcut says how many automated rows the target needs instead. Treat the number
as an order of magnitude to plan labeling with, not a promise: the new rows decide.

The interval treats your labeled rows as a random sample of the items the gate will see. Choosing a
threshold from the same rows still favors thresholds that happen to fit them, so confirm the
threshold on rows you did not tune on before you rely on it.

### Send review a short list: answer sets

A gate either acts on the top answer or sends the whole row to a person, who then reads every option. Often
Jev is unsure between two or three options, and the right one is almost always among them. **Answer sets**,
below Calibrate, works on the question Calibrate shows. It fits a cut on the stated probability from the
labeled rows, and every option at or above the cut joins a row's set:

- a set of one answer can be acted on;
- a longer set goes to review with only those answers to choose from;
- a row where no option reaches the cut goes to review with every option.

Choose how often a set must hold the right answer: 80%, 90%, 95%, or 99%. The cut comes from split
conformal prediction. Each labeled row scores 1 minus the probability Jev gave its label. With n labeled rows
and a target of 90%, the cut is 1 minus the ⌈(n + 1) × 0.9⌉-th smallest score. On new rows drawn like the
labeled ones, a set then holds the right answer at least 90% of the time on average, whether or not Jev's
probabilities are calibrated. That takes at least 4, 9, 19, or 99 labeled rows for the four targets.

The promise is about rows on average:

- **It does not cover each kind of row.** The **By slice** table shows, for each value of a row field, how
  often the sets hold the right answer, and marks a slice that holds it less often than the rest by more
  than chance explains (one-sided Fisher exact test, p < 0.05).
- **Single answers are measured, not promised.** The share of single-answer rows that are right is measured
  on these rows, with a 95% interval. To tune and measure the accuracy of the rows you act on, use Calibrate's
  threshold or Policy, and check it on rows it was not tuned on.
- **The cut fits these rows.** Coverage measured on the rows the cut came from is optimistic. With at least
  ten labeled rows, the panel also shows the same numbers on unseen rows: each of five folds gets its sets from
  a cut fitted on the other four, using the same folds as [Check on unseen rows](#check-on-unseen-rows).

For each of these, the panel shows how often the list a person sees holds the right answer, the share and
accuracy of single answers, and how many options a reviewer reads per reviewed row next to the number of
options. It also lists reviewed rows with their short lists and gives the Python that builds a set. A Noul
has two options, so its set is one answer or both, which works like a threshold on P(yes). A Box answer has
no options, so it has no set. Test rows are left out, as in every tuning panel. It reuses the Bulk answers,
so it makes no model calls.

To use a fitted cut outside the lab, attach it to Policy from **Answer sets**. You can attach cuts for
several questions by switching Calibrate's question. Policy's exported module and **Save as a check**
include these cuts and their coverage targets, never the model's answers. Changing the Bulk run, rows,
labels, or questions clears the attached cuts so you can fit them again. A model upgrade also drops them;
refit on the new model before exporting its shortlists.

Attached cuts only suggest review choices. Policy's thresholds and consistency rules still decide whether
a row is automated, including when its answer set has one option. Coverage is a marginal promise for new
rows drawn like the fitting rows, not a guarantee of accuracy on automated rows or on reviewed rows alone.

`POST /api/workbench/answersets` takes `rows` for one question (`index`, `answer`, `label`, and an optional
`key` naming the row's input for the folds and `row`, its full input for grouping and slices;
when non-null, `row` takes precedence over `key`), `coverage` (from 0.5 to below
1, default 0.9), `folds` (2–10, default 5), and an optional `field` to slice by. It returns `cut` (`null`
when there are fewer labeled rows than `needed`), `summary`, `holdout` (with `spread`, the cuts the folds
chose, and `unreached`, the folds with too few rows to fit one), `slices`, and one entry per labeled row with
its `set`, `route`, and whether the list a person sees holds the label (`covered`).

### Save rows and labels

The rows box and the labels you choose in the results table live only in the browser, so a reload
loses them; the page asks before it does. **Datasets**, on the Bulk tab, saves them as a file:

1. Name the dataset, and add notes if you like.
2. Leave **Save the selected questions with the rows** checked to keep the question set the labels
   are for. Labels are keyed by question ID, so they mean little without it.
3. Select **Save rows and labels**.

The dataset is written to `data/workbench/datasets/<id>.json`, where the ID comes from the name. A
dataset with the same name is replaced after a confirmation. The preview warns when changing the
held-out inputs will reset their scoring history. When you have chosen labels in the
results table since the run, saving or running again first puts them in the rows, as **Keep labels
in rows** does. If you edited the rows box after the run, those labels no longer line up with its
rows, so the page asks whether to go on without them; **Keep labels in rows** asks before it
replaces the edited box with the rows that were run.

**Load** puts a dataset's rows in the rows box. A dataset saved with questions adds them as a
choice under **Questions to run on every row** and selects it. Loading does not run anything: a
dataset holds rows and labels only, never answers, so run it to get answers and scores.

**Load as copy** opens rows, human labels, questions, and rules under an unused name, unlinked
from the original dataset. It guards unsaved edits, clears stale results, and makes no write or
model call; use **Save rows and labels** explicitly to create the copy. Saved checks and labeling
guidelines stay with the original. For datasets with held-out rows or evaluation history, use
**Download ZIP** and import under a new name instead, so the history travels with the copy.

The catalog combines text search with filters for saved checks, labeling status, saved questions,
held-out splits, and labeling guidelines. Sort by name, row count, labeled-row count, or saved
order. The summary totals rows, rows with labels, held-out rows, and checks in the visible list.
These counts do not establish complete or valid labeling. **Clear dataset filters** restores
the full list. Filters and sorting preserve open queues and their human edits.

**Download shown catalog CSV** exports the visible list in its current order: IDs, names, counts,
check presence, and saved timestamps. It excludes row inputs, label values, notes, model answers,
and check configuration. Formula-like text is escaped for spreadsheet use. Downloading does not
load dataset contents, write dataset files, or call the model.

A dataset holds up to 200 rows, the most one Bulk run takes, and up to 2,000,000 characters as
JSON. Rows can contain text, objects, arrays, numbers or booleans. Store labels under `_expect` on an object
row. The file is ordinary JSON with one row per line, so a changed label is a one-line diff:

```json
{
  "id": "support-tickets-march",
  "name": "Support tickets, March",
  "notes": "",
  "saved_at": "2026-10-31T12:00:00Z",
  "questions": {
    "wants_refund": {
      "type": "noul",
      "instructions": "Does the customer explicitly ask for a refund?"
    }
  },
  "rows": [
    {"text": "I was charged twice. Please refund one.", "_expect": {"wants_refund": true}},
    {"text": "Where is my parcel?"}
  ]
}
```

Datasets hold your input rows and labels, so `.gitignore` excludes `data/workbench/datasets/`. To keep a
synthetic dataset as a fixture, review its rows and add it with `git add -f`.

| Endpoint | Body | Returns |
| --- | --- | --- |
| `GET /api/workbench/datasets` | | `datasets`: `id`, `name`, `notes`, `saved_at`, counts of `rows`, `labeled` rows, `labels` per question, and `questions`, and the saved [`check`](#keep-a-gate-as-a-check) or `null` |
| `POST /api/workbench/datasets` | `name`, `rows` (text or a list), optional `notes`, `questions`, and [`guidelines`](#write-labeling-guidelines) (left out: the saved ones are kept) | `dataset`: the same summary; `check_dropped` says why a saved check was removed; `guidelines_dropped` lists guidelines that no longer fit |
| `POST /api/workbench/datasets/load` | `id` | `dataset`: the saved file |
| `POST /api/workbench/datasets/delete` | `id` | `deleted`: whether a file was removed |

#### Undo a dataset change: history

Saving over a dataset replaces its file, so every write that replaces or deletes
`data/workbench/datasets/<id>.json` first copies the file as it stands, byte for byte, to
`data/workbench/datasets/.history/<id>/<UTC timestamp>-<short hash>.json`. That covers saving over a
dataset, saving or removing a check, drawing, scoring or removing a test split, adding labels from Review,
**Compare new rows** or label agreement, replacing a dataset from a bundle, restoring a revision, and
deleting a dataset. A write that would leave the file unchanged keeps nothing, and a copy identical to the
newest revision is not stored twice. The newest 20 revisions of each dataset are kept; older ones are
removed. A revision holds what the dataset file held, inputs, human labels and configuration, never model
answers or measured results.

Revisions are local undo state, not fixtures: `.gitignore` excludes `data/workbench/datasets/.history/`,
they never appear in the dataset list, and bundles never include them. Delete the folder to drop them.

Select **History** beside the loaded dataset to list its revisions, newest first, with their row,
labeled-row and held-out-row counts, question count and whether they hold a check. Label values are never
shown. **Preview restore** validates the revision as a save would and shows the same summary as a
replacement preview: inputs added and removed, label changes as counts, and changes to questions, rules,
name and notes, the saved check and test history. It writes nothing and makes no model calls. Select
**Restore this revision** and confirm to write it; the editor then reloads the dataset, asking first if it
has unsaved rows. If the dataset file changed after the preview, the restore is refused: preview it again.

A restore brings back the revision's rows, labels, questions, rules, its own check (when the check still
fits the revision's questions) and its labeling guidelines (any for a question the revision lacks are dropped and
reported). Looks recorded after the revision are recovered from readable files for that split. A
warning appears when the complete scoring history cannot be verified. A restore keeps the file it replaces as
a revision. You can undo the restore when that file was valid. Open **Recover deleted or damaged
datasets** under the dataset list to restore a kept revision when the current file is missing or invalid.
A restore copies a damaged file into history byte for byte before replacing it.

**Hide revisions identical to the current file** narrows the history list and shows how many
revisions remain. Hiding a matching revision also clears its restore preview. Search recoverable
datasets by name or ID to find a kept history. An open restore preview stays available when filtered.

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/workbench/datasets/history` | `id` | `exists`, `keep`, `revisions`: `revision`, `at`, `name`, `saved_at`, `rows`, `labeled`, `test_rows`, `questions` (IDs), `checks`, `current` |
| `GET /api/workbench/datasets/history/deleted` | | `datasets` for deleted files and `damaged` for invalid files, each with `id`, `name`, `revisions`, `latest` |
| `POST /api/workbench/datasets/history/preview` | `id`, `revision` | the replacement-preview summary, with `revision` (the current file's token), `restoring`, and a warning when the current file is damaged |
| `POST /api/workbench/datasets/history/restore` | `id`, `revision`, `preview_revision` | `dataset`: saved summary; `check_dropped` when the revision's check no longer fits |

#### Share a dataset with its pictures

Choose **Download ZIP** beside a saved dataset to bundle its saved rows, human labels,
questions, consistency rules, labeling guidelines, check settings (including review shortlists), test
markers and test-evaluation history, and every picture its rows reference. Unsaved browser edits are not
included. The bundle adds no model answers, measured check results, or application credentials;
the rows, labels, notes, and pictures are your data, so review them before sharing.

In another checkout, use **Import dataset bundle** on the Bulk tab. Choosing a ZIP validates it
and shows a preview, without writing anything. Expand **Preview dataset contents** to inspect
the rows and configuration. The preview hides held-out label values. Choose a name, then select
**Import bundle**. An existing dataset requires explicit confirmation before replacement, including
its check and test history. If the saved destination changes, select **Import bundle** again to
preview its current revision and confirm. Import preserves unsaved editor rows. Select **Load** when
ready, then run to get new answers.

Bundles are limited to 8 MiB compressed and expanded. They contain a versioned `dataset.json`
manifest and referenced files under `images/`. Import validates names, sizes, image bytes, and
dataset configuration without extracting archive paths. Bundled sample pictures become uploads
named by their content hash, preserving the bundled pixels without modifying built-in samples.
No dependencies or model calls are needed.

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/workbench/datasets/bundle/export` | `id` | `filename`, `data`: base64 ZIP |
| `POST /api/workbench/datasets/bundle/preview` | `data`: base64 ZIP, optional destination `name` | `dataset`: validated contents with held-out `_expect` fields removed, `summary`, `images`: count, `exists`: whether the destination ID is saved, `revision`: token for this ZIP and destination revision (`null` for a new destination) |
| `POST /api/workbench/datasets/bundle/import` | `data`, optional `name`, `replace` (default false), `preview_revision` (required for replacement, from the preview for the same ZIP and destination name) | `dataset`: saved summary |

#### Write labeling guidelines

Two people often label the same row differently because nobody wrote down what each answer
means, and [Label agreement](#measure-label-agreement) shows how much that caps any accuracy you
can measure. Choose **Guidelines** beside a saved dataset to write, for each saved question:

- a **note**: what each answer means here and how to decide the hard cases;
- up to 10 **examples** (Choice, Noul, and Score only): a short, made-up input, the label it
  should get, and optionally why. Box labels are edges, so a Box question takes a note only.

**Save guidelines** changes only the guidelines: rows, labels, questions, the check, and test
history stay as they are. Each guideline then appears, collapsed as **How to label …**, beside
the label controls for that question in **Label before running** (for the loaded dataset), the
**Review queue**, **Label agreement**, and **Label new traffic**. On a blind row (an audit row in
the Review queue, or any Label agreement row) an example whose input matches the row is hidden,
so its label cannot reveal the row's saved label. Write examples that are generic rather than
copied from the dataset's rows.

Guidelines are for people only. No request to the model reads them, in Bulk, checks, Compare new
rows, Try a new version, Compare, or an exported request; and they are not gate configuration,
so an exported gate and its decision provenance do not change when they do. The Review queue and
pre-run labeling CSVs do not include them.

They are saved in the dataset file under `guidelines`, keyed by question ID. Example labels use
the same values as `_expect` (`true`/`false` for Noul, a level number for Score):

```json
"guidelines": {
  "wants_refund": {
    "note": "Yes only when the customer asks for money back, not for a replacement.",
    "examples": [
      {"input": "Please send a new one, mine arrived broken", "label": false, "why": "Asks for a replacement"}
    ]
  }
}
```

Saving the dataset again without changing its questions keeps its guidelines. If a question is
removed, or an option an example names no longer exists, that guideline or example is dropped
and the save says so, naming the question but not the label. The replacement preview lists the
questions whose guidelines are added, changed, removed, or dropped, without notes, examples, or
labels. Guidelines travel in [dataset bundles](#share-a-dataset-with-its-pictures), and saving a
check or moving it to a new version keeps them.

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/workbench/datasets/guidelines` | `id` | `questions`, `guidelines`, `warnings` for any dropped, `saved_at` |
| `POST /api/workbench/datasets/guidelines/save` | `id`, `guidelines` (`{}` removes them) | `guidelines` as saved, `dataset`: summary |

### Review labels

Every accuracy, threshold, and tuned gate rests on the labels, and labels written by people contain
mistakes. **Review labels**, below Calibrate, points at the labels worth a second look and the rows
worth labeling next. It reuses the Bulk answers and makes no model calls.

**Check labels** lists every labeled Choice, Noul, and Score answer that disagrees with its label,
across all questions. The list is ordered by the probability the model gave the label, lowest first,
then by the answer's signal, highest first. Disagreements where the label got 10% or less are marked
**check first**. When the model gives the label almost no probability, either the label is wrong or the
question reads differently to the model than to the person labeling; both are worth fixing. One wrong
label on a confident answer counts against accuracy at every threshold, so a few of them can rule out
a threshold that would otherwise reach its target.

Change the label in the list to fix it. Calibrate, Policy, and the list update together. **Label is
right** hides a disagreement for this Bulk run, until its label changes. A label that is not a valid
answer for its question is counted and skipped, as Calibrate does.

**Label next** ranks the rows that answered Calibrate's question but have no label for it, nearest
Calibrate's threshold first, on Calibrate's signal. Ties go to the lower signal. Rows just above the
threshold are automated now and rows just below it would be automated if it dropped, so their labels
decide whether the threshold can move. Moving the slider re-ranks the list. Label rows from the list;
each label joins Calibrate's scored rows.

`POST /api/workbench/review` takes Policy's rows, `question` (optional: without it, `next` is empty),
`threshold` (default `0.5`), and `signal`. It returns `suspects`, each with its `question`, `label`,
`answer`, `label_probability`, `signal`, and `strong`; `next`, each with its `answer`, `signal`,
`distance` to the threshold, and whether it is `above` it; and per-question counts of labeled,
disagreeing, strong, and invalid labels.

### Measure label agreement

Review labels finds labels the model disagrees with. It cannot tell you how often two careful people would
label the same row differently, and every accuracy in the Workbench is measured against one person's labels.
When two people agree on 85% of a question's labels, an accuracy measured near 85% or above depends on who
labeled the rows as much as on the model. **Label agreement**, beside a saved dataset that has labels and
questions, measures that.

1. Pick how many labeled rows to sample, up to 200, and **Draw sample**. Rows are drawn at random, and a
   row saved twice is drawn once.
2. Have someone who did not write the saved labels label the sample, either in the page or in the CSV
   from **Download CSV**. The saved labels stay hidden. Each row asks only the questions its saved labels
   cover, since only those are compared. If the dataset is loaded in the rows box, its labels show there,
   so label from the sample's list.
3. **Compare** the labels given in the page, or **Compare a filled-in CSV**.
4. Settle each difference: keep the saved label, take the second, choose another, or leave the row
   unlabeled for that question. **Save settled labels** writes the changes to the dataset.

The CSV has a `row_id` column, the row's fields (or one `row` column when the rows are not all objects),
and an empty `label:<question>` column for each question. A `-` marks a label the saved labels do not have.
Keep the `row_id` column; other columns are only there to read. Label values are read as Import reads them,
so `Yes`, `y`, and `1` are a Noul's yes, and a Choice option's case is forgiven. A value that fits no answer
is listed and skipped. Send the person labeling the questions' instructions and option descriptions too,
since those are what the model reads.

The report shows:

- **Labels that agree**, over every question, and **rows that agree on every question**, with a 95% interval.
- For each Choice, Noul, and Score question: the rows both labeled, how many agree, with a 95% interval,
  **Cohen's kappa**, and the most common difference. Kappa is 1 when the two always agree, 0 when they agree
  only as often as two people labeling at random with the same mix of labels would, and below 0 when they
  agree less. It is blank when both gave every row the same label, since chance agreement is then complete.
  A question with one common answer can show high agreement and a low kappa; read both.
- Every row where the labels differ, with both labels.

Rows are matched by a hash of their content without labels, so a sample stays valid while the dataset gains
rows or labels. A row whose content changed since the sample is counted as not found rather than matched to
another row. Box questions are not compared, since two people rarely draw the same edges. Nothing is saved
until you save settled labels, and only labels that change are written. A difference is often a question
that can be read two ways; sharpen its instructions or option descriptions as well as settling the label.

It makes no model calls.

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/workbench/datasets/agreement/sample` | `id`, optional `rows` (1 to 200, default 30) and `seed` | `items`, each with its `row_id`, 1-based `number`, `row` without labels, and the `questions` compared; the dataset's labelable `questions`; how many rows were `eligible`; and the `csv` to download |
| `POST /api/workbench/datasets/agreement` | `id`, and `items` (each a `row_id` and `labels`) or `text` (the CSV filled in) | `questions`: per question `rows`, `agree`, `agreement` with `low` and `high`, `kappa`, and `mixups`; `overall`; `disagreements` (up to 500) with `disagreements_total`; `counts` (`rows`, `matched`, `not_found`, `repeated`, `unlabeled`, `compared`, `all_agree`, `only_second`); and `problems` |
| `POST /api/workbench/datasets/agreement/settle` | `id`, `items`, each a `row_id` and `labels` (`null` removes a label) | `dataset`: the summary; `changed`, the labels written; and `rows` changed |

### Check answers against each other

Each question is asked on its own, so nothing stops a row from coming back as a refund request
routed to the team that handles nothing. **Rules**, between Review labels and Policy, check what a
row's answers may say together. Write one rule per line:

```text
# refunds go to the teams that handle money
if wants_refund = yes then department in billing, shipping
if department = none then is_urgent = no
if frustration >= 2 then is_urgent = yes
```

A row breaks a rule when every condition after `if` holds and some condition after `then` does not.
Conditions compare an answer as Calibrate reads it: a Choice's option, a Noul's `yes` or `no` (`true`
and `false` work too), and a Score's most likely level. They use `=`, `!=`, `in a, b`, `not in a, b`,
and, for Score levels, `>=`, `<=`, `>`, and `<`, joined with `and`. A line starting with `#` is a
comment. A question id in a rule cannot contain spaces. Rules are checked against the questions:
a rule that names a question or an answer the run does not have is refused, with the line it is on.

**Check rules** reads the Bulk answers in code, without model calls, and shows for each rule:

- how many rows it applies to and which of them break it. These rows have a wrong answer, or the
  rule is wrong, so they are worth a look even when nobody labeled them;
- how many rows cannot be checked, because an answer the rule needs is missing or unreadable;
- on rows labeled for all of the rule's questions, how often an answer to those questions is wrong
  when the row breaks the rule and when it keeps it, with Fisher's exact test. A rule worth keeping
  catches wrong answers more often than chance;
- how many rows' labels break it. Then the rule, not the answers, is probably wrong.

With **Policy sends rows that break a rule to review** checked (the default), Policy holds a row that
breaks a rule, or cannot be checked against one, whatever its confidence. Such rows still count among
the labeled rows, so the share automated drops while accuracy can rise. Tune, the costs, the check on
unseen rows, **Save as a check**, and **Export as a module** use the same rules. A saved check keeps
them, so **Run check**, **Compare new rows**, and `scripts/check.py` apply them on every run. The
exported `decide(state)` returns the rules a row breaks under `rules` and routes it to review.
Calibrate measures one question alone and ignores rules. Rules are saved with a dataset, comments
included.

### Gate several questions at once

Calibrate chooses a threshold for one question. An application usually acts on an item only when
every answer it uses is confident: route a ticket automatically when the department is clear and
the refund intent is clear, and send it to a person otherwise. **Policy**, in Bulk, scores
that combined gate over the same Bulk answers, without model calls.

Check the questions your code acts on, up to ten, and set a threshold for each. All gates read the
same signal, confidence or top probability, as Calibrate defines them. A row is automated when every
gated answer clears its threshold, and it counts as right only when every gated answer matches its
label. Only rows labeled for every gated question are scored. The panel shows:

- the share of scored rows automated, their accuracy with a 95% interval, and how many are automated
  but wrong;
- the accuracy with no gate, where every gated answer must be right on every row;
- for each question, its own accuracy, how many rows its gate sends to review, how many only its
  gate holds (lowering that threshold automates them), and how many automated rows it gets wrong;
- the automated rows that are wrong, with each wrong answer, its label, and its signal;
- a Python `held_by(result)` function that returns the gated questions that are unsure about a
  result. An empty list means act on it.

**Tune** searches for thresholds that automate the most scored rows at 90%, 95%, or 99% accuracy,
measured or [at 95% confidence](#targets-at-95-confidence). It raises whichever threshold drops the
largest share of wrong rows per row it drops, then lowers each threshold as far as the target
allows, then re-chooses thresholds two at a time while that automates more rows. With one or two
gated questions it finds the best thresholds on 0.01 steps. With more, it is a search, not a
guarantee that no better combination exists. Tuned thresholds fit the rows they were tuned on, so confirm them on
more labeled rows before relying on them.

#### Do the gates earn their place?

Every gated question is one more answer that must be confident before a row is automated, and every question in a
request lengthens it. **Check each gate**, in Policy, retunes the gate at one target accuracy, 90%, 95%, or 99%, with
Policy's signal, bound, and rules, and shows for each gated question:

| Variant | What changes | What it tells you |
| --- | --- | --- |
| Threshold off | Its threshold is 0. Its answer is still acted on and still scored, so a row with a wrong answer to it still counts as wrong | When the gate automates as many rows, the threshold holds nothing back at this target, so it is a candidate to remove. The answer is still acted on and scored, so your code still asks for it |
| Dropped from the gate | The question is neither gated nor scored, as if your code stopped using its answer. Rows that lacked only its label are scored now | How much automation that answer costs. It is not a reason to drop an answer your code needs |

A last list names the questions in the request that no gate and no rule reads, with each one's share of the request's
question text, counted as characters of its JSON. If your code does not read their answers either, a request without
them is shorter. Box questions return coordinates and are never gated, so they appear there too; keep the ones your
code uses. **Compare without these** puts the full request in Compare as variant A and the request without the
questions you check as variant B, so a live run shows whether the remaining answers change: each question is asked
in the same call, so removing one can shift the others.

Each variant is tuned on the same rows as the baseline, so each number fits those rows. Confirm a smaller gate with
[Check on unseen rows](#check-on-unseen-rows) and a smaller request with Compare. It makes no model calls; with ten
gated questions it runs 21 searches, so it waits for the button.

`POST /api/workbench/policy/prune` takes Policy's `rows`, `questions` (the gated ids), `signal`, `bound`, `target`
(0.9, 0.95, or 0.99; default 0.95), optional `rules`, and optional `request`, the question set the rows were run
with. It returns `labeled`, the `baseline`, `gated` (each with its `qid`, `type`, `share` of the question text,
the `rules` that read it, and the `off` and `dropped` outcomes, `dropped` being `null` for the only gated question),
`unused` (each `qid`, `type`, and `share`), and `chars`, the request's question text in characters. An outcome has
`gates` (`null` when no thresholds reach the target), `labeled`, `automated`, `coverage`, and `accuracy` with `low`
and `high`.

Open **Rule effects** in Policy to see which rules held tuning rows, including which rules caught
mistakes that cleared every gate. The panel estimates coverage and accuracy with gates alone and
lets you download a per-rule CSV. It uses the current Policy report without another model call.

### Accuracy by slice

An overall accuracy can hide a part of the data where the answers are much worse: one channel, one
language, one product line. **By slice**, in Calibrate and in Policy, groups the scored rows by the
value of one field of their input and shows, for each value:

- how many labeled rows it has and their accuracy over every row;
- how many the gate automates, at Calibrate's threshold or Policy's gates, and the accuracy of those;
- how many automated rows are wrong.

Each accuracy has a 95% interval, and a last row shows every slice together. A slice is marked when
it is right less often than every other slice together, by more than chance explains: a one-sided
Fisher exact test gives p < 0.05. **Worse than the rest** means both its automated rows and all its
rows are worse; otherwise the mark says which. Small slices rarely reach the mark, so an unmarked
slice is not shown to be as accurate, only not shown to be worse. Even a slice that is no worse is
marked about one time in twenty, so with several slices, label more rows of a marked one before
acting on it. The section makes no model calls.

Slicing needs JSON rows with a field that takes 2 to 20 values, such as `"channel": "email"`. Text
rows and the sample tickets have none. A column the model reads after [Import CSV](#import-a-csv) is
such a field. Rows without the field fall in the `(none)` slice, and values compare as text, so `1`
and `"1"` are one slice. Calibrate and Policy share the chosen field.

`POST /api/workbench/slices` takes `rows`, one per scored row, each with its input as `row` and
booleans `correct` and `automated`, and an optional `field`. Without a field, or with one these rows
cannot be sliced by, it uses the first field that can. It returns `fields` (each `name` with its
number of `values`), the `field` used, `overall`, and `slices`, largest first. Each slice has its
`value`, `rows`, `correct`, `accuracy` with `accuracy_low` and `accuracy_high`, `automated`, `coverage`,
`automated_correct`, `wrong_automated`, `automated_accuracy` with `automated_low` and `automated_high`,
and the test's `p` and `below` for automated rows and `p_all` and `below_all` for every row.

### Choose a threshold by cost

An accuracy target says how often the automated answers are right. An application pays for two things instead:
a person reviewing an item, and code acting on a wrong answer. **Costs**, above Calibrate, takes both prices. The
example prices are $2 for a review and $20 for a mistake; replace them with yours. Calibrate, Policy, and Check on
unseen rows then show what each threshold costs. Costs make no model calls.

Each labeled row costs:

- the review price when the gate sends it to a person;
- nothing when it is automated and every gated answer is right;
- the mistake price when it is automated and an answer is wrong.

Automating a row pays when it is right more often than the break-even accuracy, 1 − review ÷ mistake. At $2 and
$20 that is 90%. The cheapest threshold is the one where the reviews it saves outweigh the mistakes it makes.

Some mistakes cost more than others: refunding a billing ticket routed to shipping may cost more than the reverse.
Under **Price specific mistakes**, choose a question, the label, the wrong answer, and its price. A wrong answer
without its own price costs the default. A Policy row with several wrong answers costs its most expensive one.

Calibrate adds the cost per 1,000 rows at the slider's threshold, beside the cost of reviewing every row and of
automating every row. It also adds a chart of cost against threshold, with reviewing every row as a dashed line,
and a table view. The **Lowest cost** shortcut sets the cheapest threshold. Policy adds the cost of its current
thresholds and a **Lowest cost** shortcut that sets every gate at once.

The search maximizes the reviews saved minus the mistakes made, on 0.01 steps. It re-chooses one or two thresholds
at a time while that lowers the cost. For one or two gated questions it finds the cheapest thresholds; with more,
it is a search, not a guarantee. Ties go to automating more rows, then to lower thresholds. When every threshold
costs more than reviewing every row, the shortcut says to review every row. A cost measured on a few dozen rows
moves a lot with one mistake, so check it on unseen rows.

`POST /api/workbench/cost` takes Policy's rows, `questions`, `signal`, `costs`, optional `gates` (a threshold for
each question), and `tune` (default `true`). `costs` is `{"review": 2, "error": 20, "mistakes": [{"question":
"department", "label": "billing", "answer": "shipping", "cost": 40}]}`. Labels and answers are written as the
Workbench shows them: an option key, `yes` or `no`, or a level number as text. The response holds
`review_all`, `automate_all`, `best` (with its `gates`, or `null` gates to review every row), `current` for
`gates`, and, for one question, a `sweep` with the cost at every threshold. Each carries `automated`, `wrong`,
`cost` over the labeled rows, and `per_1000`.

### Check on unseen rows

Calibrate's shortcuts and Policy's **Tune** choose thresholds from the same labeled rows they report
accuracy on, so that accuracy favors thresholds that happen to fit those rows. **Check on unseen
rows**, at the end of each panel, measures what the tuning delivers on rows it did not see. It uses
five-fold cross-validation and makes no model calls:

1. Exact duplicate inputs are kept in the same fold, balancing row counts across five parts.
2. For each part, thresholds are tuned for each target on the other four parts alone, the way the
   shortcuts or Tune choose them, on the selected signal and target basis.
3. Those thresholds route the held-out part. Every labeled row is routed exactly once, by thresholds
   that never saw it.

For each target, the table shows:

- the thresholds tuned on every labeled row, with the share automated and accuracy on those rows;
- on unseen rows, the pooled accuracy with a 95% interval and the share automated. **Below target**
  marks a target whose accuracy on unseen rows falls short of it;
- the change from accuracy on the tuning rows to accuracy on unseen rows;
- the range of thresholds the five folds chose, and how many folds could not reach the target.

A large drop, or thresholds that swing between folds, means the tuned thresholds fit these rows more
than the question does. Label more rows, or choose a lower target, before you rely on them. With
targets [at 95% confidence](#targets-at-95-confidence), each fold has fewer rows
to show the target with, so a target the full set barely reaches may be unreachable in every fold.

Folds follow the rows' inputs, not their order. Inputs use the same identity as dataset health:
labels and test markers are ignored, JSON field order does not matter, a text row matches its
`{"text": ...}` form, and picture names stay part of the input. Similar wording is not grouped.
Larger groups are placed first into the least populated fold; input hashes break ties.
The same labeled inputs always split the same way, whatever their order or label values.
Adding or removing labeled rows can change the folds. Ten valid labeled rows and at least five
distinct inputs are required for five-fold evaluation. If there are too few distinct inputs,
label more distinct rows; repeated copies cannot supply unseen folds. Large duplicate groups
can make folds unequal, so a training part need not contain exactly four fifths of the rows.
This grouping applies to threshold and cost tuning, answer sets, recalibration, and model-upgrade
comparisons. Fitting on all rows remains available when cross-validation is unavailable, except
recalibration cannot select a map without cross-validation. The check runs on request,
because tuning many gates over many rows takes a few seconds, and it clears when the question,
gates, labels, signal, or target basis change. Moving a threshold slider does not clear it. The
interval treats the held-out rows as independent; duplicates and cross-validation weaken that assumption, so read
it as a guide, not a guarantee.

With valid [costs](#choose-a-threshold-by-cost), the table adds a **lowest cost** row. Each fold searches the other
folds for its cheapest thresholds, then those thresholds route the held-out fold. The row shows the cost per 1,000
rows on every labeled row and on unseen rows, and the change between them; a rise is worse. **Costs more than
reviewing every row** marks cheapest thresholds that lose money on rows they never saw. Changing a price clears
the check.

`POST /api/workbench/holdout` takes Policy's rows, each with an optional `key` that names its input,
plus `questions`, `signal`, `bound`, `folds` (2–10, default 5), and optional `costs`. For each target it returns
`tuned` (gates, automated, accuracy, and interval on every labeled row), `unseen` (pooled over the
held-out folds), `gap`, `below`, `spread`, `unreached`, and the per-fold `parts`. With `costs`, `cost` holds `tuned`, `unseen`,
`gap` in cost per 1,000 rows, `worse`, `review_folds` (folds whose cheapest choice is to review every row),
`spread`, and `parts`.

### Hold out test rows

Calibrate, Policy, the costs, Review labels, Rules, and Compare all choose something on the labeled rows they report
on: a threshold, a wording, a variant. [Check on unseen rows](#check-on-unseen-rows) says what one tuning run
delivers on rows it did not see. But after many rounds of rewording and retuning against the same rows, the choices
themselves fit those rows, and no number measured on them shows it. A test split keeps some labeled rows out of all
of it, so they can give that number.

**Hold out test rows…**, beside a saved dataset with enough labeled rows to leave at least two on each side, marks 20%, 25%, or a third of its
labeled rows, drawn at random, as test rows. Each gets `"_test": true` in the dataset file, so the split is visible
and survives a commit. Then:

- the marker is removed before the call, so the model sees the row as it was;
- Bulk runs the test rows, but the results table shows their answers as **hidden**, and the CSV leaves them blank;
- Calibrate, Policy, Tune, the costs, Review labels, Rules, By slice, and the check on unseen rows read only the other
  rows, and Compare leaves test rows out without asking them;
- a saved check, **Try a new version**, and **Compare new rows** rerun only the other rows, since the gate was tuned
  on them, and **Compare new rows** leaves out any new row marked as a test row, such as one copied from the rows
  box, so no report lists a test row's answers.

Once Policy's gate is chosen, **Score this gate on N test rows**, under Policy, measures it on the test rows'
answers from this run: accuracy when automated with a 95% interval, the share automated, and each gated question's
accuracy, beside the same numbers on the tuning rows. A gate tuned on the tuning rows usually does a little worse
on the test rows; much worse means it fits the tuning rows more than the task. The report never says which test
rows were wrong, so they cannot be fixed one by one. Load the dataset and run its saved rows unchanged first: the
score needs an answer for every test row.

Each score is a **look**, and the dataset file records it under `"test"`: the time, the gates, the signal, and the
model, never the answers or the result. The page shows the count, and asks before a second look. A gate or
wording changed after a look was chosen partly on the test rows, so the next look is optimistic too. For an
unbiased number after that, label new rows and hold them out. **Remove test split** puts the test rows back among
the rest and forgets the looks.

A test split is drawn once. Rows added later, from the Review queue, Label agreement, or the rows box, are tuning
rows unless you mark them `"_test": true` yourself. Saving the rows box keeps the markers and the record of looks.
With a few dozen labeled rows, a quarter held out is only a handful of rows, so the interval is wide: the split
pays off as the dataset grows.

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/workbench/datasets/test/lock` | `id`, `share` (0.1 to 0.5, default 0.25) | `dataset`: the summary, with `test` (`rows`, `looks`, `locked_at`) |
| `POST /api/workbench/datasets/test/score` | `id`, `rows` (Policy's rows for every test row), `gates`, optional `signal`, `rules`, and `model` | Policy's counts and accuracy over the test rows, per-question `accuracy` with intervals, `look` (this look's number), and `earlier` looks |
| `POST /api/workbench/datasets/test/remove` | `id` | `removed`: whether the dataset had test rows |

### Keep a gate as a check

Policy's thresholds are chosen on one run. When you later reword a question or move to a new model,
the same thresholds may automate more rows, or fewer, and at a different accuracy. A **check** keeps
the gate with the rows it was tuned on, so you can rerun it and see whether it still holds.

To save one, load or save a dataset with its questions, run Bulk with those questions, set or tune
Policy's gates, and open **Save as a check** at the end of the Policy panel. Choose two targets:

- **accurate when automated, at least**: the accuracy the automated rows must reach. With
  [targets at 95% confidence](#targets-at-95-confidence) selected in Policy, the 95% lower bound must
  reach it instead;
- **automated, at least**: the share of labeled rows the gate must automate.

They start at the highest of 90%, 95%, and 99% that this run meets, and at this run's automation
less a margin of at least five points, and the panel says whether this run meets them. **Save
check** adds them to the dataset file under `"check"`, with the gated questions and thresholds,
the signal, and the model. Policy with one gated question checks a single threshold, as
Calibrate sets it. The panel asks you to save the dataset first when the rows box or labels differ
from the file, or when the run asked other questions than the ones saved with the dataset, since a
check reruns exactly what the file holds.

```json
"check": {
  "gates": {"department": 0.6, "wants_refund": 0.4},
  "signal": "confidence",
  "bound": "estimate",
  "model": "jev-1.14.0",
  "tuned_on": "jev-1.14.0",
  "min_accuracy": 0.9,
  "min_coverage": 0.3,
  "saved_at": "2026-10-31T12:00:00Z"
}
```

#### Require targets for a slice

An overall pass can hide a channel or language where the gate performs poorly. In **Save as a
check**, add a slice target by selecting an input field and its text value, then choose the minimum
accuracy and share automated for that slice. You can keep up to 20 distinct field/value targets.
Each uses the same thresholds, rules, signal, and confidence basis as the overall check; all
targets must pass. For example, a check can require 90% accuracy overall and 95% for `channel = email`.

The saved check's optional configuration is:

```json
"slice_targets": [
  {"field": "channel", "value": "email", "min_accuracy": 0.95, "min_coverage": 0.3}
]
```

Values match the full text used by **By slice**, including its whitespace normalization. A missing,
null, or blank field matches `(none)`. Fields are top-level input fields, and labels and test markers
cannot be selected. The interface offers text values; checks supplied as JSON can also match the
JSON text of other values, using Python's sorted-key JSON representation. A field with numeric `1`
and text `"1"` shares one slice, as in **By slice**.

**Run check** and the terminal report show each required slice's targets and result. A measured
slice below either target fails the check. A required slice with no matching tuning rows, no usable
labels, or unreadable answers makes it **Not judged**, so it cannot pass silently. Terminal exit
codes remain 1 for failed targets and 2 for checks that cannot be judged. Slices reuse the same
run's answers and make no additional model calls. Held-out test rows remain excluded.

Slice configuration travels with dataset bundles and is preserved when moving a check to a new
model version. Upgrade proposals must meet its slice targets too; retuning still searches for the
overall accuracy target, so it can recommend staying even if another set of thresholds could satisfy
every slice. Exported gates continue to route individual rows using thresholds and rules: slice
targets evaluate a batch, and do not change per-row routing. Only configuration is saved, never
measured slice results.

#### Pin the model version

An alias such as `jev-latest` points at a new version when TypeSafe ships one, so a gate that asks an
alias can start getting answers from a model it was never tuned on, with no change on your side.
TypeSafe [recommends](https://docs.typesafe.ai/models#aliases) sending the versioned id once you have
tuned thresholds. Each response names the version that answered it, so when every row of the Bulk run
was answered by one version and the run asked an alias, Policy shows **Pin the check and the exported
gate to** that version, checked. A check saved then asks that version, as does **Export as a module**.
Uncheck it to keep the alias. Either way the check records the version that answered the run as
`tuned_on`.

A saved check that asks an alias says so under the dataset and in `scripts/check.py --list`. When its
`tuned_on` differs from the version the alias points at now, the note says the alias has moved since
the gate was tuned, and that running the check shows whether the gate still holds. A run answered
by a version other than `tuned_on`, an alias's or one typed beside **Run check**, says so in its
report. To move a check to the new version, use [Try a new version](#move-a-check-to-a-new-version). The
notes never change whether a check passes.

A check holds targets, never answers or results from an earlier run. Saving the dataset again keeps
its check while every gated question is still among the saved questions, so adding rows or labels
keeps it; otherwise the check is removed and the page says why.

**Run check**, under the dataset in **Datasets**, sends every saved row but its [test rows](#hold-out-test-rows)
to the model again, one call
per row, and scores the answers with the check's gates. Type a model name beside it to ask that model
instead. The report shows **Passed** when both targets hold, **Failed** when one does not, and **Not
judged** when some rows got no answer, a gated label is invalid, or no row is labeled for every gated question, since a check is
measured on every row or not at all. It lists the accuracy with its interval, the share automated,
the cost and median latency, and the automated rows with a wrong answer.

From a terminal, `scripts/check.py` runs the same checks:

```sh
uv run --locked scripts/check.py                     # every dataset that holds a check
uv run --locked scripts/check.py support-tickets     # some of them, by id
uv run --locked scripts/check.py --model jev-1.14.0  # ask another model than the checks name
uv run --locked scripts/check.py --list              # show the checks, and any that ask an alias; no model calls
uv run --locked scripts/check.py support-tickets --estimate  # calls and an upper bound on their cost; no model calls
```

`--list` and `--estimate` make no calls and need no key. Use `--list` on its own or with dataset IDs.
`--estimate` prints to the terminal and cannot be combined with `--out`. Ordinary reruns make one
live call per tuning row. [Drift](#compare-new-rows-with-a-checks-dataset) and
[version moves](#move-a-check-to-a-new-version) have their own options. Conflicting options exit 2
before any model calls.

It makes paid calls with the configured key and prints one report per check. It exits 0 when every
check passed, 1 when any failed, and 2 when a check could not be judged or none was found. `--out
report.json` writes the reports, which include rows and answers, so review the file before sharing
it. For checks, drift, and upgrades, choose a report path outside `data/workbench/datasets/`.
If the destination resolves inside the dataset directory or the `.history` directory, the command
exits 2 before any model calls. If writing the report fails after a run, the command still prints its summary and exits 2.
Saved checks live in their datasets under the gitignored `data/workbench/datasets/` directory.
Jev Lab maintainers run live checks manually on Boat using the `jev-lab-live` environment and
synthetic or approved datasets. Jev Lab's GitHub Actions runs offline tests with stubbed model
responses. See [the live-run instructions](../AGENTS.md#cloud-sandboxes-boat).

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/workbench/checks` | `id`, `check`: `gates`, `min_accuracy` (0.5–1), optional `min_coverage` (default 0), `signal`, `bound`, `model` (default: the current model), optional `slice_targets` (field/value and minimum accuracy/coverage), and optional `tuned_on` (the versioned id that answered the tuning run) | `dataset`: the summary, with the `check` and `check_notes` |
| `POST /api/workbench/checks/delete` | `id` | `removed`: whether the dataset held a check |
| `POST /api/workbench/checks/run` | `id`, optional `model` | `status` (`pass`, `fail`, or `error`), `reasons`, `targets` (`accuracy` and `coverage`, each with `ok`, `value`, and `target`), Policy's counts and accuracy, optional `slice_targets` (each slice's status, reasons, targets, counts, and accuracy), `mistakes` (up to 20), `errors`, `cost_usd`, `input_tokens`, `latency_ms_median`, `model`, `answered_by`, and `notes` |

#### Run a saved check in your CI

Graduating a gate means keeping its saved check in your own CI, so a change to the questions, the
thresholds or the model fails a job before it reaches production. The exported `gate.py` is the part you
deploy. `scripts/check.py` reruns the check that was saved with it and exits nonzero when a target is
missed. CI evaluates the check saved in the dataset, not `gate.py`: `scripts/check.py` never reads that
file, so a change made only to the deployed `gate.py` can pass CI. When you change a threshold or question,
update the saved check and export `gate.py` again together. This example goes from synthetic rows to a
passing check. Every address uses the reserved
`.example` domain.

1. **Rows.** [`data/samples/refund-requests.jsonl`](../data/samples/refund-requests.jsonl) holds four
   fictional Harbor Coffee messages, such as `{"customer": "ana@customers.example", "text": "I was charged
   twice ...", "_expect": {"refund": true}}`. Two ask for a refund, two do not. Paste them into **Bulk**,
   add one Noul question, `refund` ("Does the customer ask for their money back?"), name the dataset
   `Refund requests`, and select **Save rows and labels**. The dataset id is `refund-requests`.
2. **Gate and check.** Run the four rows, then in **Policy** gate `refund` at a minimum confidence of
   0.6. With the model sure about three rows and unsure about the fourth, the gate automates 3 of 4 rows
   (75%) and all three are right (100%). Set the accuracy target to 75% and the automation target to
   50%, and select **Save check to refund-requests**. The check stores the thresholds, targets, model and
   the version it was tuned on with the dataset, and no answers.
3. **Export.** Select **Export as a module**, choose **Python**, and download `gate.py`. Deploy it as in
   [Export a gate as code](#export-a-gate-as-code). Keep `data/workbench/datasets/refund-requests.json`
   next to your CI configuration, or in the repository your job checks out, as the record of the questions,
   thresholds and targets that `gate.py` was exported with.
4. **Estimate.** Before you wire up the paid step, preview it. This makes no model call and needs no key:

   ```sh
   uv run --locked scripts/check.py refund-requests --estimate
   ```

   ```text
   refund-requests  check: 4 calls, at most $0.000021
     dataset rows         4 calls to jev-1.14.0, at most $0.000021

   Total: 4 calls, at most $0.000021, an upper bound, not a measured cost; fits the $2.00 budget of one run (JEV_LAB_BUDGET_USD). No model calls were made.
   ```

   The amounts come from the browser test's price table. Yours depend on the model's price and on your
   `JEV_LAB_BUDGET_USD`.
5. **Run in CI.** Each rerun makes one fresh paid call per non-test tuning row, so 4 calls here. Rows marked `_test: true` are held out and a check never evaluates them. Use `--format github`
   on GitHub Actions and `--format json` anywhere else.

   ```sh
   uv run --locked scripts/check.py refund-requests --format github
   ```

   ```text
   ::notice title=Jev Workbench check::refund-requests: PASS · accuracy 100.0%25 (target 75.0%25) · coverage 75.0%25 (target 50.0%25) · asked jev-1.14.0 · reported jev-1.14.0 · tuned on jev-1.14.0
   ::notice title=Jev Workbench check::1 of 1 checks passed
   ```

   The job exits 0. A check that misses a target prints `::error` annotations with the missed targets and
   exits 1. GitHub shows the annotations on the run summary. `%25` is how annotations write a percent sign.
   The same run as JSON:

   ```sh
   uv run --locked scripts/check.py refund-requests --format json > check-summary.json
   ```

   ```json
   {"status": "pass", "total": 1, "passed": 1, "not_run": [], "checks": [{"id": "refund-requests", "status": "pass", "rows": 4, "answered": 4, "skipped": 0, "labeled": 4, "automated": 3, "targets": {"accuracy": {"ok": true, "value": 1.0, "target": 0.75, "bound": "estimate"}, "coverage": {"ok": true, "value": 0.75, "target": 0.5}}, "model": "jev-1.14.0", "unreported_model_rows": 0, "answered_by": ["jev-1.14.0"], "tuned_on": "jev-1.14.0", "invalid_labels": 0}], "usage": {"live_calls": 4, "input_tokens": 400, "spent_usd": 1.6800000000000002e-05}}
   ```

   The JSON is one line, shown here as it prints. A fresh run measures its own answers, so a real model can
   give different counts and usage than this example.

A GitHub Actions job for your own repository. The key comes from your repository's own secret store, set
in your settings. It is never committed and never part of Jev Lab's CI:

```yaml
name: Jev check
on:
  push:
    branches: [main]
  schedule:
    - cron: "0 6 * * 1"
jobs:
  check:
    runs-on: ubuntu-24.04
    env:
      JEV_LAB_BUDGET_USD: "0.50"
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1  # v7.0.1
      - uses: astral-sh/setup-uv@1db35dd8eee11c5894872e0b383ae6c406cf738d  # v10.4.0
      - run: uv sync --locked
      - run: uv run --locked scripts/check.py refund-requests --estimate
      - if: github.event_name == 'schedule' || (github.event_name == 'push' && github.ref == 'refs/heads/main')
        run: uv run --locked scripts/check.py refund-requests --format github
        env:
          TYPESAFE_API_KEY: ${{ secrets.TYPESAFE_API_KEY }}
```

The budget is set at job scope so the estimate and the paid step judge the same $0.50, and the key is
set only on the paid step. The paid step runs only on scheduled runs and on pushes to the protected `main` branch, never on
`pull_request` events. Checked-out pull request code, even from the same repository, could change
`scripts/check.py` and read the key. The `--estimate` step needs no key and still runs everywhere. This
example uses `--format github`, which prints annotations and does not write `check-summary.json`.

The checkout needs `data/workbench/datasets/refund-requests.json` and the repository's locked
dependencies. A repository forked or cloned from Jev Lab inherits its `.gitignore`, which leaves saved
datasets out. Stage only the approved sample dataset at that path with
`git add -f data/workbench/datasets/refund-requests.json`, then commit it. Use synthetic or approved rows
only: the dataset file holds your inputs and labels.
The example pins actions by commit SHA, as Jev Lab's own workflows do. On another CI system, run `--estimate`, then `uv run --locked scripts/check.py refund-requests --format json > check-summary.json`
(not `--format github`), inject `TYPESAFE_API_KEY` from its secret store for that step only, and read `check-summary.json`.

Exit statuses: 0 when every check passed, 1 when a check missed a target, 2 when a check could not be
judged (no key, budget or rate limit reached, rows without answers, no labeled rows) or none was found,
and 130 when you interrupt a JSON or GitHub run. An interrupted run prints a partial summary that
identifies the interrupted check, the completed checks and the IDs still waiting to run.

The JSON summary has these fields:

| Field | Meaning |
| --- | --- |
| `status`, `total`, `passed`, `not_run` | The overall result (`pass`, `fail` or `error`), the checks selected, the checks that passed and the IDs that never ran. |
| `checks[]` | One entry per check: `id`, `status`, `rows`, `answered`, `skipped`, `labeled`, `automated`, `targets`, `model`, `unreported_model_rows`, `answered_by`, `tuned_on` and `invalid_labels`. `interrupted` and `slice_targets` appear when they apply. |
| `checks[].targets` | `accuracy` and `coverage`, each with `ok`, `value` and `target`. Accuracy also reports its `bound`. Slice targets are identified by position. |
| `usage` | `live_calls`, `input_tokens` and `spent_usd` for the run, or `null` when a preflight error stopped the run before any call. |
| `error` | `report_write_failed` when `--out` could not be written. A preflight error instead sets `missing_key`, `no_checks`, `unknown_check` or `invalid_report_path`, with `checks` empty and every selected ID in `not_run`. |
| `unknown_ids` | Present only with `unknown_check`: the IDs that match no saved check. |

Per-check fields can be absent on an error or an interrupted run, so read them defensively.

Both CI formats list only reported versioned model IDs, and omit row inputs, labels, answers and
diagnostic text that could quote them. Every check report distinguishes the requested model from the names
reported by the responses and counts answered rows without a versioned ID. Check status comes from the
saved targets. The default text report includes mistakes and details for local investigation.
[`tests/browser/route-to-production.spec.mjs`](../tests/browser/route-to-production.spec.mjs) runs this
example against a loopback model stub and asserts the output above.

#### Move a check to a new version

When TypeSafe ships a new version, a pinned check keeps asking the version it was tuned on. **Try a new
version**, under the dataset, answers whether the check can move, and with which thresholds. Name the version to
try, such as `jev-1.15.0`, or an alias such as `jev-latest`. **Compare** sends every saved row but its test rows to the version the
check was tuned on (its `tuned_on`, or its model for a check saved before that was recorded) and to the one you
named: one call per row each, so 40 rows make 80 live calls. Both sides are asked now, so run-to-run variation
shows up on both and nothing comes from an earlier run. The report shows:

- the saved gate judged on each side's answers against the check's targets, as **Run check** judges it;
- the gate tuned again on the new version's answers, at the check's own accuracy target and bound, as Policy's
  Tune would choose it, and judged against both targets. Those thresholds were chosen on the rows they are
  measured on, so the report also gives what five-fold cross-validation says the same tuning delivers on rows it
  was not tuned on, as [Check on unseen rows](#check-on-unseen-rows) does;
- over the labeled rows both answered, how often each version gets every gated answer right, with 95% intervals,
  how many rows only one of them gets right, and the exact McNemar test of that split, as Compare reports it;
- for each gated question, on how many rows the answer changed, labeled or not, and the first of those rows.

The verdict is **Can move as it is** when the saved thresholds still meet both targets on the new version,
**Can move with new thresholds** when they do not but the retuned ones do, and **Stay on the tuned version** when
neither does. It is **Not judged** when a run stopped or left rows without an answer. If the candidate meets the
targets with either gate, every candidate response must report the same versioned model ID to offer a move.
The report shows the requested model, the names reported by responses, and the count of answered rows without
a reported version on each side. When every answer on both sides reports the same version, the comparison
shows run-to-run variation.

**Move to …, same thresholds** and **Move to …, new thresholds** appear for each gate that meets the targets. Either
one saves the check with those thresholds, the same targets, signal, and rules, and the version that answered the
new run as both its model and `tuned_on`, so the check stays pinned. It saves thresholds and the version only,
never answers. Nothing changes until you choose one. When the saved thresholds meet the targets, keeping them
changes the least; the retuned ones may automate more, and the cross-validated numbers say how far to trust that.

From a terminal, `scripts/check.py --upgrade-to jev-1.15.0` runs the same comparison for every check, or for the
ids you name, and prints each verdict. It never changes a check. It exits 0 when every check can move, 1 when any
should stay, and 2 when one could not be judged. The comparison uses the saved tuned-on version and the
candidate named by `--upgrade-to`. `--model` cannot be combined with `--upgrade-to`, including when estimating
the upgrade. `--out` writes the reports, which include rows.

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/workbench/checks/upgrade` | `id`, `model` (the version to try) | `verdict` (`keep`, `retune`, `stay`, or `error`), `reasons`, `current` and `candidate` (the saved gate judged on each side: `status`, `targets`, `accuracy`, `coverage`, and counts), `retuned` (`gates`, its `report`, and `unseen`, the cross-validated `accuracy` and `coverage`), `paired` (the four row counts, `p`, and each side's accuracy), `changed` (per gated question and the first rows), `sides` (each side's `model`, `answered_by`, `unreported_model_rows`, cost, and median latency), `proposals` (`saved` and `retuned`: a check to save with `POST /api/workbench/checks`, or `null`), `notes`, `cost_usd`, and `calls` |

### Compare new rows with a check's dataset

A check's accuracy holds for rows like the ones it was tuned on. Its intervals assume the labeled rows
are a random sample of the items the gate will see, and traffic changes: a new product, a new channel, a
wholesale campaign. Then the gate can quietly automate fewer rows, or rows of a kind nobody labeled.
**Compare new rows**, beside **Run check** under a dataset that holds a check, tells you whether new
rows still look like the dataset, without labeling them first.

Paste up to 200 rows, one per line as in the rows box, or press **Use the rows box**. Labels on them are
ignored. **Compare** sends the dataset's rows, its test rows left out, and the new rows to the check's model, or the one typed
beside **Run check**, one call per row, and compares the two runs through the check's gate. Nothing is
saved, and nothing from an earlier run is reused. The report shows:

- **Automated**: the share of each set the gate automates, with 95% intervals, and Fisher's exact test of
  whether they differ, followed by whether the new rows meet the check's minimum.
- **Answers**, for every Choice, Noul, and Score question: the answers whose share moved most, and a
  chi-square test of whether the mix differs. Answers too rare for chi-square are pooled; with fewer than
  three groups left, Fisher's exact test compares the most common answer with the rest.
- **Median confidence**, or top probability if the check reads that, for each question, and a
  Mann-Whitney U test of whether it moved. A question that is less sure on the new rows is often the
  first sign of inputs it was not written for.
- **Estimated accuracy on the new rows.** Each new automated row borrows the accuracy of the labeled,
  automated dataset rows like it: those with the same gated answers and in the same confidence band
  (below 0.90, 0.90 to 0.99, 0.99 and up) when at least five share both, those with the same gated answers
  when at least five do, and all of them otherwise. The 95% interval resamples the new rows and draws each
  borrowed accuracy from its Beta posterior, so 40 of 40 right reads as about 94% to 100%, not exactly
  100%. It is compared with the check's accuracy target, using the interval's lower bound when the check
  uses [targets at 95% confidence](#targets-at-95-confidence).
- **Worth labeling**: the new automated rows whose gated answers fewer than five labeled rows share.
  Their estimate leans on unlike rows; label some and add them to the dataset.
- **The check on the dataset**: whether the gate still meets its targets on the dataset run, as **Run
  check** would report.

**Label new traffic** opens a queue of the weak-support rows from that comparison. Each card shows the
full input and any referenced picture. Choice, Noul, and Score labels start blank; the queue does not
prefill model predictions or shortlists. Label every gated question to make a row ready, and optionally
label the other questions too. Box coordinates remain a Bulk labeling task.

Download unfinished traffic labels to keep the queue inputs and your human edits across reloads.
Restore the file from **Compare new rows** on the same saved check, review the preview, then accept
it into the queue. The saved dataset and check must be unchanged. No paid comparison is needed to
restore, and the file contains no model answers, predictions, shortlists, or measured drift results.
It names pictures without including their bytes; keep those separately. Restoring changes the queue
only: **Add labeled rows** remains explicit. Leaving the page or replacing a queue or its saved
configuration warns when human labels remain unsaved.
Adding rows changes that saved snapshot. Download before a partial Add if you need to keep a recovery
copy; the page warns when other edited rows remain, and keeps those labels in the current page.

**Add labeled rows** saves the inputs and your labels, never the model answers. It skips rows already in
the dataset and repeated inputs, preserves the saved check and held-out test history, and adds only as
many ready rows as fit under the 200-row dataset limit. Remaining labels stay in the queue. Text rows
are stored as `{"text": "…", "_expect": {...}}`; JSON-array inputs are skipped because attaching labels
would change their input shape. The queue reports skipped rows and available space.

Saving makes no model call. After saving, **Rerun check** explicitly asks the model about the expanded
dataset. The new rows were selected to fill gaps, so their labels are not a random audit and the queue
reports no traffic-accuracy statistic. Use the [Review queue's random audit](#label-the-rows-a-gate-routed)
to measure automated decisions on traffic. Held-out rows are excluded from the comparison and queue,
including copies of saved test rows pasted without their `_test` marker.

Every p-value is adjusted for the number of tests in the report with Holm's method, and a test counts as a
shift when its adjusted p-value is below 0.05. The report says **Shifted** when any test does or the new
rows miss a target, **Looks like the dataset** otherwise, and **Not compared** when rows got no answer.
When the two runs were answered by different versions, it says so, since the difference may then come
from the model rather than the rows.

A shift says the rows differ, not that the gate is wrong on them. The estimate assumes a row with the
same answers and confidence is as often right in both sets, which a new kind of input can break, for
example messages that look like billing but are not. "Looks like the dataset" is not proof either: a
small set of new rows may not show a real change. Label a sample of the new rows before you rely on
the gate for them.

From a terminal, name the dataset and the file of new rows:

```sh
uv run --locked scripts/check.py support-tickets --drift new.jsonl
```

It prints the same report and exits 0 when the new rows look like the dataset and its check passes, 1 when
they shifted or the check fails, and 2 when the runs could not be compared. `--model` and `--out` work as
for checks. The report lists the requested model and the names reported by responses. It counts answered rows
without a reported version in each group.

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/workbench/checks/drift` | `id`, `rows` (text, one row per line, or a list), optional `model` | `status` (`steady`, `shift`, or `error`), `reasons`, `reference` and `new` (rows, routed, automated, share with interval; `reference` also has the accuracy), `automation` (`p`, `p_adjusted`, `shifted`), `questions` (`mix`, `distance`, `mix_p_adjusted`, `mix_shifted`, and `signal` medians and test), `estimate` (`accuracy`, `low`, `high`, and how many rows borrowed at each level), `targets`, `thin` (up to 20 rows worth labeling), `check_status`, `check_reasons`, `notes`, `cost_usd`, `calls`, `answered_by`, and `unreported_model_rows` |
| `POST /api/workbench/checks/drift/add` | `id`, `items` (each with `row` and human `labels`), `questions` (the labeling queue's question snapshot) | `dataset` summary, `added`, `already`, `room`; no model calls or audit report |
| `POST /api/workbench/checks/drift/session/export` | `id`, `context`, `members` (original `line` and `row`), `items` (`line` and human `labels`) | A human-only traffic labeling draft; no model calls or writes |
| `POST /api/workbench/checks/drift/session/import` | `id`, `session` (the downloaded draft) | Reconstructed `labeling` queue and preview `counts`; no model calls or writes |

The drift response also includes `labeling`: full eligible `items`, labelable `questions`, `gates`, `room`, `session_context`,
and `counts` for queued, existing, repeated, and unsupported inputs. This queue is separate from the
short `thin` preview. The append endpoint validates labels against the saved questions, rejects a stale
question snapshot or held-out input, and rejects an over-capacity request without partially saving it.

### Export a gate as code

A gate is only useful once your application applies it. **Export as a module**, under Policy's gate
code, and **Export as code**, beside a saved check, write the gate as a file to add to your
application: the question set, the model, the signal, and the thresholds, with one function.

```python
from gate import decide

decision = decide({"text": "I was charged twice. Please fix this today."})
# {"route": "review", "held": ["department"], "answers": {"department": "billing", "is_urgent": True, ...}}
```

`decide(state)` asks every question in one call, then decides in code:

- `route` is `"auto"` when every gated answer clears its threshold, and `"review"` otherwise.
- `held` lists the gated questions that did not clear theirs, in gate order.
- `answers` shows each answer as Calibrate does: a Choice's option, a Noul's yes or no as `True` or
  `False`, and a Score's most likely level.
- With attached answer sets, `candidates` lists likely labels per configured question, in descending
  probability order. Labels use the same types as `answers`. No option reaching the cut, or missing or
  incomplete probabilities, falls back to every declared option.

It reads each signal exactly as Calibrate and Policy do. A Noul's confidence is |2p − 1|, and a signal
equal to its threshold clears it. When the model returns no answer to a gated question, that question
is held, so an incomplete result goes to review. Pass your own client as the second argument to reuse
it across calls.

The Python file (`gate.py`) needs `typesafe-sdk` on Python 3.10+. The JavaScript file (`gate.mjs`)
needs `@typesafe-ai/sdk` on Node 22+, and its `decide` returns a promise. Both read
`TYPESAFE_API_KEY`. Run either as a script to route rows the way Bulk reads them, one per line: a
JSON object is sent without its `_expect` labels and `_test` marker, and other text becomes `{"text": line}`. Each row's decision is printed
as a line of JSON, with the row it was asked about under `row`, so the [review queue](#label-the-rows-a-gate-routed)
can add it to a dataset once it is labeled:

```sh
python gate.py < rows.jsonl > decisions.jsonl
node gate.mjs < rows.jsonl > decisions.jsonl
```

#### Pictures in exported gates

Picture rows use the same `_image` name as Bulk. Before running, copy the named sample PNGs from
`static/img/samples/` and uploaded files from `data/workbench/images/` into the working directory.
For example, `{"note": "Damaged order", "_image": "torn-bag"}` loads `torn-bag.png`; an uploaded
name such as `0123456789abcdef.jpg` loads that filename unchanged. Exports contain the questions and
policy configuration, never picture bytes or saved answers. Keep images at the sizes accepted by
Workbench (PNG/JPEG, 280–1568 pixels per side, at most 16 MiB each).

Library calls can choose a different directory:

```python
decision = decide({"_image": "torn-bag"}, client, image_dir="photos")
```

```javascript
const decision = await decide({ _image: "torn-bag" }, client, "photos");
```

The gate replaces `_image` with `photo` naming the image asset, as Bulk does, and sends the SDK's
image opt-in header. A row cannot also define `photo`. Invalid names, missing files, and Box
questions without a picture fail before a model request. Only Workbench sample names and saved
picture filenames are accepted; an arbitrary filesystem path is not a row image name.

Box questions need Jev 1.14 or later. Their answers appear under `answers` as
`{"left": 0.1, "top": 0.2, "right": 0.5, "bottom": 0.6}`, or `null` if missing. They are output only:
Choice, Noul, and Score thresholds and consistency rules still decide `auto` versus `review`.
Answer-set shortlists work alongside these outputs. The script's decision keeps the original
`_image` row, so it can return to Review. Review labels Choice, Noul, and Score and shows the picture;
use Bulk to label Box coordinates. To review uploaded pictures, keep their files in Workbench's
`data/workbench/images/` too.

A file exported from a check says which dataset and targets the thresholds came from. A file exported
from Policy says they came from one Bulk run. Thresholds fit the labeled rows they were tuned on, so
[check them on unseen rows](#check-on-unseen-rows) and on your own traffic before you rely on them.
Exporting makes no model call. `tests/test_gate.py` checks that both files route rows exactly as
Policy does.

`POST /api/workbench/gate/export` takes `questions`, `gates`, `signal` (default `confidence`), and
`model` (default: the current model), or `dataset`, the ID of a dataset whose check to export. It
returns `python` and `javascript`.
An optional `answer_sets` object maps question IDs to `{"cut": 0.2, "coverage": 0.9}`; cuts are from 0
to 1 and coverage is above 0 and below 1. Saved checks accept the same field. It affects candidates only.

### Label the rows a gate routed

A gate in your application sends some rows to review, and a person decides them there. Those decisions are
labels, and they are the rows the gate finds hardest. **Review queue**, beside a saved check's **Export as
code**, turns them into rows of the check's dataset. It also measures how often the rows the gate automated
were right, which nothing else in the Workbench can tell you about your own traffic.

1. Route rows with the exported gate and keep what it prints:
   `python gate.py < rows.jsonl > decisions.jsonl`. Each line is a decision with its `row`.
2. Paste the lines, or choose the file, and pick how many automated rows to audit. **Read decisions**.
3. Label the rows in the queue. A row is ready once every gated question has a label.
4. **Add labeled rows** appends the ready rows, with their labels, to the dataset.

For spreadsheet labeling, **Download labeling CSV** exports the current queue's inputs and a blank
`label:<question>` column for every Choice, Noul, and Score question. All labels start blank for independent
labeling, including review rows. Model answers, shortlists, and decision metadata stay out of the CSV.
Use the question definitions shown beside the download; pictures stay separate, so share the named picture
files too when needed. Keep this queue open while the spreadsheet is filled in.

**Import labeling CSV** previews the labels without changing the queue or saving the dataset. Keep
`row_id` and `input` unchanged; the import rejects unknown or duplicate rows, changed inputs, stale gate
configuration, and invalid labels. You may reorder rows or import a subset. Blank cells clear that row's
labels; rows omitted from the CSV keep their current labels. **Apply imported labels** puts the preview's
labels in the queue; **Add labeled rows** remains the explicit save step. Importing preserves the queue's
review/audit membership and does not resample the audit. Export and import make no model calls.

New Python and JavaScript gates include `provenance` in each decision: a versioned fingerprint of the
questions (including Choice option order), requested model, thresholds, signal, rules, and answer-set cuts.
Review compares it with the selected check and skips mismatches with a line-specific explanation. It
checks again before saving: if the check changed while the queue was open, export and route again.
Dataset names, timestamps, and batch accuracy/coverage targets do not change per-row provenance.
This identifies configuration, not file authenticity or the concrete version an alias resolved to; keep
using a pinned model for reproducible runs.

Older files without provenance are marked **unverified**. Their review rows start with blank labels and
no shortlists; their automated rows cannot enter audit sampling or produce audit statistics. To audit
those rows, export the current check's gate and route them again. Mixed files audit only matching decisions,
so that audit describes the matching population. Provenance stays in the imported file, never the dataset.

Questions no gate reads start empty on every row. The gate never judged them, so filling them in would save
the model's answers as your labels; label them yourself if you want them in Calibrate.

When a decision includes `candidates`, review shows its shortlist beside the label selector. Every valid
answer remains selectable, and a shortlist never fills a held question's label for you. Audit rows hide
shortlists together with the gate's answers until every gated question has a label. Older decisions without
shortlists still work. Candidates are read from your decisions file and are not saved with the labeled rows.

The queue lists every row the gate sent to review, in file order, then the audit sample. Rows the dataset
already has are left out, and a row that appears twice is listed once. Lines that are not a decision of this
check's gate, such as a line without its `row` from a gate exported before the row was printed, are listed
with their line numbers and skipped.

| Row | Starts with | Why |
| --- | --- | --- |
| Sent to review | The gated answers that cleared their thresholds, as labels you can change. Its held questions, and the questions a broken rule reads, start empty and are marked | The gate was sure of the rest; the marked ones are what it could not settle |
| Audit | No labels, and the gate's answers hidden until every gated question has a label | A label chosen after reading the answer tends to agree with it, so the audit would measure agreement, not the gate |

The audit sample is drawn at random from the automated rows, so it stands for all of them. When rows with
an audit sample are added, the queue reports how many of the audited rows the gate got right, as Policy
scores a row (every gated answer matches its label), with a 95% interval, against the check's accuracy
target. This report describes completed audits submitted in that batch; complete the whole random
sample before drawing conclusions about traffic. A few audited rows give a wide interval; audit more
before you rely on the number.

**Audit by slice** selects a top-level input field with 2–20 distinct values in the completed audits.
For each value, the table shows audited rows, correct rows, accuracy, and a 95% Wilson interval.
Grouping uses the same full normalized values as By slice; missing or blank values appear as
`(none)`. Shortened display values do not merge groups. A small slice's high accuracy alone is not
enough evidence. These are descriptive accuracy results for the submitted batch, not saved
slice-target checks or automation coverage: every sampled row was automated. Selecting a field
makes no model call, and neither overall nor slice audit results are saved.

Queue controls filter rows by **Review/Audit** and **Incomplete/Ready** and show progress for the
current queue. **Next incomplete** moves to the next unfinished row. Filters preserve labels and
audit membership; CSV handoff and **Add** still operate on the whole queue, including hidden rows.

**Download Review session** keeps unfinished human edits and the original audit sample in a JSON file.
It excludes suggested labels, model answers and shortlists. Keep the original decisions file and named
pictures separately. To resume, select the same saved dataset/check, paste the original decisions,
and choose **Restore Review session**. Restore validates the whole file and previews counts before
you accept it into the queue. The dataset and check must be unchanged; a different decisions file or
changed dataset requires a new session. Accepting replaces the queue after confirmation when it has
unsaved edits; **Add labeled rows** remains the explicit dataset write. No model calls are made.
Appending rows changes the dataset snapshot, so session download is disabled afterward until the
decisions are read again. Finish the queue before appending when you need a recoverable session;
Add warns if unfinished human edits would remain. Those edits stay in the page, and rereading
discards them only after confirmation.
Restored audit rows keep their original membership, and answers remain hidden until their gated
questions are labeled. Session matching is a compatibility check, not file authenticity.

Choose a top-level input field and value to narrow the queue by slice. Full normalized values identify
slices even when their display text is shortened. Filtering preserves every label and the original
audit sample; downloads, CSV handoff and Add still use the whole queue. Per-question progress counts
labels without revealing hidden audit answers. With focus in the queue, Ctrl/⌘+Enter navigates to the
next incomplete row in the current filters; Ctrl/⌘+Shift+Enter goes to the previous one. Native text
editing remains available, and navigation never saves labels. Leaving the page or replacing a queue
with unsaved human edits warns first.

The rows sent to review are the hard ones, so a dataset that grows mostly from them automates a smaller
share than your traffic does, and its accuracy describes harder rows. Add audit rows too, and read the
check's coverage target with that in mind. A dataset holds up to 200 rows, and the queue says how much
room is left. When more rows are ready than fit, **Add** takes the first ones in queue order and leaves the
rest in the queue with their labels.

Reading the decisions and adding rows make no model calls. The answers the queue shows are the ones your
gate returned, read from your file; the dataset keeps rows and labels only, never answers, so **Run check**
asks the model again.

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/workbench/checks/decisions` | `id`, `text` (the decision lines), optional `audit` (0 to 200, default 0) and `seed` | `items`, each with its `line`, `kind` (`review` or `audit`), `row`, `route`, `held`, `rules`, `answers`, `labels` to start from, and `open` questions; the dataset's `questions` and the check's `gates`; `counts` (`decisions`, `review`, `auto`, `in_dataset`, `repeated`, `queued`, `audit`, `dropped`, `unverified`); `problems` by line; and `room` |
| `POST /api/workbench/checks/decisions/session/export` | `id`, original `text`, report's `seed`, `audit` (`audit_requested`), `context` (`session_context`), human-only `items` (`line`, `labels`) | Portable versioned session: dataset/source binding, seed, audit membership and human edits only |
| `POST /api/workbench/checks/decisions/session/import` | `id`, original `text`, `session` | Validated `report`, human `edits`, count-only summary; no writes or model calls |
| `POST /api/workbench/checks/decisions/add` | `id`, `items`, each with its `row`, `labels`, and, for the audit, `kind` and `answers` | `dataset`: the summary; `added`; `already`, rows the dataset had; and `audit`: `rows`, `correct`, `accuracy` with `accuracy_low` and `accuracy_high`, the `target` and whether it is met (`ok`), the `wrong` rows, and `by_slice` (each `field` and its `slices`, with `value`, counts, accuracy and interval), or `null` without audited rows |

### Compare two variants

**Compare** answers "did this change help?" A variant is a question set and a model. Variant A
starts as the sample questions and variant B as the same questions with one-word options and
short instructions (**Sample, terse**), so the first run shows how much the wording carries. Load
the Build questions into either side, edit the JSON, or type a model name such as `jev-preview`
or a pinned version such as `jev-1.14.0`. An empty model field uses the current model.

Both variants answer the same rows, which are shared with the Bulk tab, including their `_expect`
labels. Each row makes one call per variant, so 40 rows make 80 live calls. The report scores
both variants only on rows that both answered, and leaves out a label that either variant cannot
score, such as an option only one of them offers. A stopped run or a failed call therefore cannot
tilt the comparison; the report says how many rows were left out. Only question IDs that both
variants ask, with the same type, can be compared.

Above the per-question report, an agreement table lists every question both variants ask: how
many rows both answered and how many got a different answer from each, with a 95% interval on the
share. It reads only the answers, so it needs no labels. **Show rows** switches the report to that
question and lists the rows that differ.

For the question you pick, the report shows:

- each variant's model, rows answered, median latency, input tokens, and cost;
- each variant's accuracy with a 95% interval, calibration gap, and the share of rows it automates
  at 90%, 95%, and 99% accuracy, measured or at 95% confidence, using the same scoring as Calibrate;
- a row-by-row count over labeled rows that both variants answered: both right, only A right, only
  B right, both wrong. The exact McNemar test gives the chance of a split at least that uneven
  if neither variant were better. A small sample rarely shows a reliable difference;
- a chart of accuracy against the share automated as the threshold moves, one line per variant,
  with a table view;
- every row where the variants answer differently, with each answer's confidence and the label;
- a cascade, described below.

Scoring reuses the answers, so changing the question or the gate makes no calls. **Use A in
Build** or **Use B in Build** copies that variant's questions into the Build tab. Pin model
versions when you compare wording, so an alias update cannot change one side of the comparison.

#### Retry unanswered calls

After a partial run, open the retry chooser to inspect each failed or skipped call by original row
number, variant, and Choice order when the variant averages both orders. All unanswered calls are
selected initially. Choose the calls to retry and preview their upper-bound spend. Calls you leave
unselected remain available for a later retry. Keep the original rows and variant settings to retry.
If the previous answers identify a concrete model version for the requested model, the retry uses
that version. Compare keeps incompatible answers out of the report and counts spend across attempts.

When a row has answers from both variants, the paired report and its slice scores include it on
the same terms as the original run. Retries use the current server session and its remaining budget.
A server restart starts a new session.

#### Order check

A model can lean on the order of a Choice question's options, preferring whichever is listed first
or last, instead of reading the row. Calibrate and Compare cannot see that on their own, because
the options are always listed the same way. **Reverse A's options**, on variant B, makes B a copy of
A, with the same model and each Choice question's options in reverse order. Instructions, option
descriptions, Noul questions, and Score scales stay the same; a Score scale keeps its order because
its levels run from low to high. Options named by whole numbers cannot be reordered, because
JavaScript always lists them in ascending order, so the button says so.

Run the comparison as usual. The agreement table then becomes an order check, and each question whose
options are only reordered is marked: same instructions, same options and descriptions, another
order. That needs the rest of the request to match too: the same model and the same questions in the
same order, differing only in the order of Choice options. Each call asks every question at once, so
if B asks another model or changes another question, the table stays an agreement table, since that
change could move an answer too. Any answer that changes on such a question changed because of the order alone. For those
answers, **same place in the list** counts the ones that picked the option at the same position in
both lists, say the first option in A and the first option in B, as an answer that follows the
position would. With only two options every changed answer does, so the count tells position from
option only for three or more. A sentence under the table sums up each reordered question.

A robust question changes no answers, or very few. When some change, look at those rows: they are
often ones where two options fit about equally, and sharper option descriptions usually help more
than a new order. If rows are labeled, the usual accuracy and McNemar comparison shows whether
either order is more accurate. The check costs one extra call per row, like any comparison.

#### Order averaging

When the order check finds answers that move with the order, one fix is to ask both orders and let
code combine them. **Average A's orders**, on variant B, makes B a copy of A, with the same model and
the rows as written, that asks each row twice: once with the options as listed and once with each
Choice question's options in reverse order. The **Ask** menu on B turns this on or off for any
question set. For each Choice question with two or more options, the two probability lists are
averaged option by option. The top average is B's answer, a tie goes to the option listed first, and
the confidence is recomputed from the averages with TypeSafe's Choice formula: how far the top
probability sits above an even split. Every other question (Noul, Score, Box, or a Choice question
with one option) keeps the answer from the call with the options as listed. Whole-number option
names reverse too, because the server builds the reversed request.

Reversing swaps the first and last options, so a lean toward the first or the last place is split
between them. With three or more options the middle ones keep their place, so averaging can reduce a
position effect but not rule one out; Compare's labels show whether it helped. Where the two orders
disagree, the averages often split and the confidence usually falls, so a threshold may send those
rows to review instead of automating whichever answer the order happened to suggest. It does not
always: a near tie in one order and a confident pick in the other can average to more confidence than
the first call had. The report adds a table
of how often each averaged question's two orders picked different options, with a 95% interval: an
order check from the same calls. Rows where A and B answer differently show B's pick in each order.

Compare scores B's averaged answers like any other, so the summary shows whether the second call buys
accuracy, calibration, or automation at a target accuracy, and the cost row shows its price: twice the
tokens and cost per row. Latency is the slower of the two calls, as an application that sends both at
once would wait for it. A row where one of the two calls failed has no answer for B, so it is left out
of scoring, and the spend of the call that did answer still counts. With only one variant averaging,
the agreement table is a plain agreement table, never an order or input check. `POST
/api/workbench/compare` takes `"average_orders": true` on a variant.

#### Input check

A good answer should not move when a customer makes a typo, writes in lowercase, adds a line that has
nothing to do with the question, or when another system lists a record's fields in another order. The
**Rows** menu on variant B rewrites every row B is sent, in code, before the call:

| Rows | What changes |
| --- | --- |
| With typos | Two neighboring letters swap inside some words of five or more lowercase letters, at least one per string that has such a word. Names, codes such as `A-2210`, and acronyms stay as they are. |
| In lowercase | Every string value is lowercased. Field names stay. |
| With an unrelated sentence added | One neutral sentence, such as "Sent from my phone.", is added to the end of the longest string. |
| With JSON fields shuffled | Every object lists its fields in another order. Values and list order stay. A text row has one field, so it does not change. |

Only B's calls get the rewrite. Variant A, the labels, and the rows box stay as written. The rewrite
is seeded by the row's position, so the same rows get the same rewrite on every run. Use **Copy A**
first, so B asks A's questions of A's model. When nothing but the rows differs, down to the order of
every question and option, the agreement table becomes an input check: any answer that changed,
changed because of the rewrite. The summary table says how many rows the rewrite changed. A row it
left as it was, such as a text row under **With JSON fields shuffled**, is a plain repeat of A's
request, so the input check leaves it out. Rows where the answers differ show what B was sent under
the row as written. **Reverse A's options** sets the rows back to as written, and B back to asking once,
so an order check never mixes with an input check or order averaging.

Labels still apply, so the usual accuracy and McNemar comparison shows whether the rewrite also costs
accuracy. A few changed answers are normal on rows the model finds close either way. To see that
baseline, run B as a plain copy of A with the rows as written. If many more answers change under a
rewrite, the question leans on surface features, and clearer instructions or option descriptions
usually help. The check costs one extra call per row, like any comparison. `POST /api/workbench/compare`
takes the rewrite as `"perturb"` on a variant: `typos`, `lowercase`, `distractor`, or `shuffle`.

#### Cascade

A cascade asks one variant first and asks the other only when the first is unsure: below a
threshold on the selected gate. A common setup puts a cheaper or faster variant first and a
stronger one second. Choose **A first, then B** or **B first, then A**. Both variants already
answered every scored row, so the cascade's result at each threshold is read from those answers
without new calls.

For the chosen threshold, a table compares the first variant alone, the cascade, and the second
variant alone: accuracy, the rows sent to the second variant, cost per 1,000 rows, and mean
latency. The cascade's cost counts the first call on every row and the second call on each row it
escalates. Its latency adds the two calls, because the second waits for the first. Each call asks
all of its variant's questions, though the gate reads one question.

The shortcuts set the lowest threshold that matches the second variant's accuracy, and the most
accurate threshold. A cascade can beat both variants when each is right on rows where the other is
unsure. A chart plots accuracy against the share of rows escalated, from the first variant alone
to the second alone. The Python under it asks the first variant, checks the gate, and asks the
second only when the gate fails.

Cascade scores use the labeled rows that both variants answered, like the rest of the report. On a
few dozen rows, one row moves accuracy by several points, so confirm a cascade on more labeled
rows before you use it.

### Export a request

Export generates Python using the official SDK, JavaScript using the official SDK, or curl.
Generation runs locally and does not require a model call. The exports expect you to supply
`TYPESAFE_API_KEY` in the destination environment; they do not contain your configured key.
Exported requests call the provider directly and do not inherit Jev Lab's local spending guards
or business policies. Review the generated code before running it.

Requests with pictures load each one from a file named in the snippet: the sample name (such as
`torn-bag.png`, from `static/img/samples/`) or the picture's reference. Save the pictures beside
the snippet first. The SDK snippets pass them as `assets`, and the curl snippet sends a multipart
request with one file part per picture.

### Application limits

| Input | Limit |
| --- | --- |
| Questions per Workbench request | 100 |
| Options per Choice question | 255 |
| Levels per Score question | 2–25 |
| State in the single-request editor and saved tests | 120,000 characters after JSON serialization |
| Bulk rows | First 200 nonempty rows |
| Imported CSV | 2,000,000 characters and 100 columns; the first 200 rows with state |
| Saved dataset | 200 nonempty rows and 2,000,000 characters as JSON |
| Labeling guidelines | One per saved question: a note up to 2,000 characters and up to 10 examples (input and why up to 500 characters each) |
| Check | One per dataset; up to 10 gated questions; one call per row on every run |
| Compare new rows | 200 new rows, plus the dataset's rows: up to 400 calls per comparison |
| Try a new version | The dataset's rows, asked of two versions: up to 400 calls per comparison |
| Calibrate, Costs, Review, Slices, Policy, Holdout, and Compare scoring rows | 1,000 per request |
| Prices | $0 to $1,000,000 each; up to 100 priced mistakes |
| Policy gated questions | 10 |
| Holdout folds | 2–10 through the API, 5 in the Workbench; at least 2 × folds labeled rows and folds distinct inputs |
| Compare variants | 2, over the first 200 nonempty rows: up to 400 calls per run |
| Images per request | 4, PNG or JPEG, 280–1568 pixels per side |
| HTTP request body | 12 MiB |

These are local application limits, not a statement of provider-wide API limits. Validation
behavior is defined in [`jev/workbench.py`](../jev/workbench.py).

#### Label missing tuning rows before Bulk

In Bulk, **Label missing rows** opens blank human-label controls for missing Choice, Noul,
and Score labels. It uses the selected questions and current rows box, without model calls.
Existing labels (including invalid ones) are preserved, and held-out rows never enter this queue.
Box labels and rows that are JSON arrays still require manual JSON editing.

Choose an input field and value to focus on a slice. Drafts survive filter changes; the progress
count and **Apply labels to rows** include every slice. Duplicate copies are separate rows, so
label each intended copy. Picture inputs show their referenced picture when available.

Apply updates the rows editor only. **Save dataset** persists those inputs and human labels.
Applying clears old Bulk results; run again to score the new labels. Changing the rows or
selected questions invalidates the draft view, and pending responses cannot overwrite newer
inputs. Neither preparation nor application changes dataset files or makes model calls.


Pre-run labeling shows ready/incomplete counts for the current slice. Filter by labeling status
or choose **Next incomplete row** to move through that slice, wrapping at the end. Drafts survive
filters; **Apply labels to rows** includes drafts from every slice.

**Download tuning labeling CSV** exports eligible rows in the selected slice with blank label
columns. The `missing` column lists the questions you may label on each row; existing label values
and held-out rows are excluded. Keep `row_id`, `input`, and `missing` unchanged and fill only those
missing `label:<question>` cells. Pictures remain separate: share their named files if needed.

**Import tuning labeling CSV** previews a subset or reordered export against the same full rows
and question schema, including Choice option order. Changed inputs, existing-label edits, invalid
labels, repeated IDs, and stale exports are rejected. Accepting a preview merges nonblank cells
into drafts, replacing drafts for those cells while retaining other drafts. It makes no model call
or dataset write. Apply updates the rows editor and clears old Bulk results; save the dataset
explicitly to retain the labels. Changing rows, questions, or drafts invalidates a pending preview.


### Keep requests and inputs safe while iterating

**Download Build draft** saves the current unrun request: input state, ordered questions, and
pictures. It contains no answers or API settings. **Restore Build draft** validates the request
and pictures without a model call, previews counts, then replaces the editor only after acceptance.
An unsaved request asks before replacement or leaving. Apply Raw JSON edits before running,
exporting, or downloading. Repeated question IDs and Choice keys, including whitespace collisions,
are rejected rather than overwritten. Editing a request marks prior answers as outdated; rerun
before saving those answers as a test. This also covers edits made during a request.

**Check Bulk inputs** reads every capped Bulk input through the same state-building helpers as
the paid run. It reports missing backticked paths and unavailable pictures by row number, without
label values. Bulk runs this check automatically before spending; findings are advisory, so you
can review them or deliberately continue. A changed input snapshot requires another check.

**Repair dataset labels** offers invalid and conflicting Choice, Noul, and Score tuning labels
with their inputs and existing tuning values. Choose the human replacements for each occurrence,
then **Preview label repairs**. The preview lists only row/question change counts. **Apply previewed
edits to rows** updates the editor and clears old Bulk results. **Save rows and labels** remains
separate. Missing labels use the existing pre-run labeling panel; Box labels and unknown question
keys still require JSON editing. Entire groups containing held-out inputs are protected, even
when a tuning copy has an invalid label. No held-out values appear in the repair queue.

**Preview duplicate cleanup** keeps the first occurrence of each exact input/full-label-map pair,
then previews the row numbers it would remove. Conflicting labels remain distinct, and groups with
any held-out occurrence are excluded. Picture names are part of input identity. Apply affects the
editor only; neither preview nor Apply calls a model or saves a dataset.

**Download agreement session** preserves partial second labels and explicit settlement choices.
Restore against the unchanged saved dataset and questions, preview the counts, then accept. The
original sampled membership is recreated; saved labels stay hidden until **Compare**. A settlement
is restored as a pending human choice and becomes visible after Compare. Downloads contain human
edits and sample IDs, not input copies, model answers, or measured reports. An explicit human
settlement can match a saved label; other saved labels are not copied into the download. Keep the
dataset and pictures separately. Changes to the saved dataset require a fresh session. Unsaved
agreement work is guarded before leaving or replacing the configuration.
Comparing a CSV from another random sample remains supported, but those labels cannot be recovered
through the current sample's session. Download rejects that mismatch instead of silently omitting
rows; keep the original filled-in CSV.

Use dataset search by name, ID, or notes and filters for check/label availability. Saved tests
have the same text search. These controls only hide items; their queues and human edits survive,
and **Run all** continues to run every saved test. **Run selected** uses the explicit selection,
including selected tests hidden by a filter.

<a id="thirty-editor-and-catalog-improvements"></a>

#### Editor, suite, and catalog controls

In Build, search by question ID, instructions, and criteria or filter by type. You can collapse
or expand the shown questions together, move a question to either end, and copy its request JSON.
Run and export include the full request. Reordering and state edits mark previous answers outdated.
**Format JSON** and the compact JSON action preserve values and reject duplicate keys.

In Tests, filter by expectations, pictures, or selection, and sort by name, question or expectation
counts, or problems. Deselect or invert visible tests while keeping selections outside the current
filter. Resetting the view preserves selection and current results. **Run selected** uses the full
selection, including hidden tests. **Download selected metadata JSON** exports metadata for the
same selection.

In Datasets, open **Filter by counts** to combine whole-row and question counts with other catalog
filters. Blank bounds are disabled, and zero is an explicit bound. The count of rows with labels is
the number with at least one label. Use [dataset health](#check-dataset-health) for completeness and
validity. Catalog filters and sorting preserve open queues and drafts. The catalog CSV uses the
shown order and includes summary metadata.

**Compare by slice** groups successful paired tuning answers by a selected input field, retaining
full normalized value identities even when display text is shortened. It shows accuracy intervals,
automation at the selected confidence basis, and exploratory paired comparisons. It uses the current
run only, with no extra calls or saved results. **Label missing disagreement inputs** opens blank
controls for disagreements lacking the selected question's label. Accepting replaces the Bulk editor
with the original Compare inputs and selects variant A's questions; existing labels, duplicate
positions, pictures, and held-out rows survive. Apply and Save remain explicit. Reopening the general
labeling panel or its CSV/draft handoff uses the full eligible snapshot rather than only disagreements.

| Endpoint | Request | Result |
| --- | --- | --- |
| `POST /api/workbench/draft/validate` | `state`, `questions`, `images` | Validated question/picture counts; no writes |
| `POST /api/workbench/preflight` | `rows`, `questions` | Row/path/picture findings and `advisory` input notes, with no label values |
| `POST /api/workbench/dataset-edits/prepare` | `rows`, optional `questions` | Eligible tuning repairs, cleanup positions, snapshot `context` |
| `POST /api/workbench/dataset-edits/preview` | Same source, `context`, `action` (`repair` or `deduplicate`), `items` (index/labels) | Counts/positions and preview `token` |
| `POST /api/workbench/dataset-edits/apply` | Same preview request plus `token` | Edited rows for the browser, never saved |
| `POST /api/workbench/datasets/agreement/session/export` | `id`, `context`, sampled `rows`, `seed`, human `items`, `settlements` | Portable human-edit session |
| `POST /api/workbench/datasets/agreement/session/import` | `id`, `session` | Blind sample, validated human edits and preview counts |
| `POST /api/workbench/compare/retry` | Original `rows` and `variants` with each model set to the report's requested model, the prior `retry` receipt, and the original `field` if it differs from `text`. Optional `positions` selects a nonempty list of distinct, zero-based unanswered offsets into the original `calls` array. Omission retries every unanswered call. | Updated call outcomes and a fresh receipt if calls are still missing. Use the same body with `kind: "compare_retry"` at `/api/workbench/estimate` for an upper bound. |
| `POST /api/workbench/compare/slices` | Answer `rows` with original inputs, optional `field`, `signal`, `first`, `bound` | Successful-pair scores by input value |
| `POST /api/workbench/compare/labeling` | Original `rows`, A's `questions`, disagreement `indices`, `qid` | Blank prelabel queue at original row positions |

The [changelog](../CHANGELOG.md) records the editor, suite, catalog, and example-gallery changes.
