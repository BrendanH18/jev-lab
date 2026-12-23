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
   **Current Build questions** is selected. In **Datasets** below, name the dataset `Review topics`,
   leave **Save the selected questions with the rows** checked, and select **Save rows and labels**.
   When saving finishes, go back up to the questions, check the spend preview, and select **Run 4
   rows**. The four [labeled examples](#labeled-review-rows) hold human labels in `_expect`. Only
   `shop` and `review` are sent as state.
3. In **Policy**, leave `topic` as the only selected gate. The threshold controls which `topic` answers go
   to automation. Read **automated** for the share of labeled rows that clear the gate and
   **accuracy** for the fraction of those answers that match their label. Try a tuned threshold
   if Policy finds one at your target. With four rows, treat the numbers as a walkthrough and
   use [held-out rows](#hold-out-test-rows) before relying on the gate.
4. Select **Export as a module**, choose **Python**, and select **Download gate.py**. Its
   [`decide(state)`](#export-a-gate-as-code) sends the Reviews questions and returns `auto` or
   `review` using your Policy threshold. Use the **Close** button on the export panel, then return to
   **Save as a check** in Policy. Choose minimum accuracy and automation targets and select
   **Save check to review-topics** to store the configuration with the dataset.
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
  "wants_refund": {"type": "noul", "instructions": "Does the customer explicitly ask for a refund?"},
  "urgency": {
    "type": "score",
    "instructions": "How much time pressure does the ticket express?",
    "criteria": ["No deadline or time pressure", "Soon, without an immediate deadline", "Immediate action or an explicit urgent deadline"]
  }
}
```

**Run** makes a live, paid call. Inspect each answer and its probabilities, then open **Inspect
JSON** to see the exact request and response. Adjust the questions or criteria and rerun to
compare. The built-in examples provide thirteen starting patterns. On a narrow screen **Run** stays
at the foot of the window, and the page moves to the answers when they arrive.

On each question, the arrow buttons move it and **Duplicate** copies it under a unique ID, without
expectations. **Undo remove** restores the last removed question. **More** holds the rest: renaming,
inserting, copying, and **Collapse**, which hides a question's controls without losing edits until you
choose **Expand**. Every Choice option and Score level has its own **More** to move, insert, or
duplicate it; moving a Score level changes its numeric meaning.

**Question tools**, above the list, act on several questions at once. **Question diff and
checkpoints** there compares authored questions as you edit and restores a checkpoint, for the current
page session.

**Format JSON** indents object or array state. JSON with duplicate keys is rejected. The request
summary counts questions by type, state bytes, and pictures, not tokens. Unapplied Raw JSON edits stay
visible as a warning; apply them or use **Discard Raw edits**.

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

The checks read text, so they can question something that works: run the question and read its answers
before rewriting it. An edit closes the panel, so press **Check questions** again after one.

`POST /api/workbench/lint` takes `state`, `questions`, and optional `images` keyed by reference. It
returns `findings` (each with `level`, `code`, `question` or `null` for the state, `message`, and
`guide` link, problems first), `counts` per level, `guide`, and an `advisory` object with additional
findings and counts.

### Add images

Images and Box questions are early TypeSafe features, labeled
[dreamer-ready](https://docs.typesafe.ai/images): fine for prototypes, but the request format and
accuracy can change between releases.

Open **Images** and add up to four pictures, from the sample drawings or by uploading a PNG or JPEG.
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
opens a new Workbench tab with the state, questions, and pictures exactly as the demo sent them. An
uploaded photo, such as one checked in Claims, comes from the page that uploaded it, so open it before
reloading that page. The demo's answers do not come along: **Run** asks the model chosen in the top
bar again. Autopilot's request prefixes Shield's and Dispatch's question IDs with `shield.` and
`dispatch.`, and Play's drawer opens only once the game is over, since its request holds the secret word.

The request passes through your browser's local storage to the tab that click opened, never the URL
or the server, and expires after two minutes. If a photo is too large to transfer, add it in Workbench.

### Save expectations

Save a run as a test, name it, and edit its expectations, keyed by question ID, to the behavior you
intend. Defaults reflect the observed answer, not ground truth. A name whose ID is taken needs another
name. To update a test, open it from **Tests**.

If another tab changed or deleted the test, the update is blocked and **Tests** refreshes; your
edits stay in Build, but copy any name, notes or expectations first, since Build keeps only the request.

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

Bounds are inclusive finite numbers, with the minimum no greater than the maximum. Probability
bounds, box edges and IoU bounds lie between 0 and 1. Use an option of the Choice question and order
box edges left to right and top to bottom. Omit a question ID to leave its answer unchecked.

Saving rejects invalid expectations and unknown IDs, and the editor drops expectations for removed
questions. A saved test with invalid expectations fails before any model call: open it from **Tests**,
choose **Repair expectations**, and save the corrected JSON. Every run makes new paid calls, and a
missing answer fails it. Pin `TYPESAFE_DEFAULT_MODEL` to a version to compare wording changes on the
same model. If a selected test changes before the run, the batch stops before any paid call.

In **Tests**, search the list, or open **Filters and sorting** to narrow it by status, question type,
and more. Status is the latest result for the unchanged test in this page session. Tick the tests you
want, or open **Selection and export** and choose **Select visible** to add the matches. Hidden
selections stay selected until **Clear selection**. **Run selected** runs exactly the selected IDs, and
**Run all N tests** runs every saved test regardless of filters. After a run, **Rerun N failed /
errors** retries this session's unsuccessful tests, hidden ones included. Session spend and wall time
add up every batch. **Clear session results** clears results and totals without deleting tests.

Tests are saved in `data/workbench/` as JSON with state, questions, expectations, and notes. Sample
drawings are saved by name; uploaded pictures go to `data/workbench/images/`, named by a hash of
their bytes. These files can be committed, so use synthetic data and review each one first.

### Evaluate rows in bulk

Supply one row per line or a JSON array. A text line becomes an object using the selected field
name (default `text`); a JSON object line, and every object or array in a JSON array, is sent as its
own state. Every row gets the same question set in its own call. A run starts with eight calls at a
time, goes up to 90 while answers come quickly, and slows down when TypeSafe is too busy. If
TypeSafe stops answering during a run, all calls in flight can fail: [retry them](#retry-a-partial-run).
A run with more rows than `JEV_LAB_RPM` (120 a minute by default) leaves the rest unanswered: raise
it, or retry them a minute later. Empty rows are removed and only the first 200 are processed.
A missing-key or budget error stops new work where possible, though admitted calls may complete.
Per-row errors stay in the results, which you can sort and export as CSV. On a narrow screen **Run**
and its spend preview stay at the foot of the window.

#### Retry a partial run

After a run with failed or skipped rows, **Retry N selected rows** sends only those rows again.
Expand the row chooser to pick rows; an empty selection disables the retry rather than running the
whole batch. Successful answers and your labels stay, rows keep their positions, and cost, tokens, and
wall time include every attempt.

Retry needs the original rows, ordered questions, and model settings; if any changed, run the whole
batch again. When the answers so far name one model version, the retry asks that version, so a moving
alias cannot mix versions. Answers live only in the page, so a reload loses a partial run.

`POST /api/workbench/bulk` and its `kind: "bulk"` spend preview accept optional `indices` and `model`.
Indices are zero-based positions among the nonempty rows after the 200-row cap, with duplicates kept
apart, and must be unique and valid. Bulk returns the selected results with their original indices
and a `model` field naming the configuration every call in that attempt used.

#### Preview the spend before a paid run

Next to every paid run button (Bulk's and Compare's **Run** buttons, a saved check's **Run check**,
the **Compare** buttons under **Compare new rows** and **Try a new version**, and **Run all N tests**)
a line previews the run, for example `120 calls · ≤ $0.0040 · fits the $1.98 left in this session's budget`.
Hover it for the calls per part, the test rows left out, and any notes. It refreshes a moment after
you change the rows, questions, variants or model.

The server (`POST /api/workbench/estimate`) builds the requests the run would send and adds up the
most each call can hold. The dollar figure is an *upper bound*, rounded up, never a measured cost; the
bill is usually far lower. Bulk counts test rows, since it sends them; Compare and saved-check runs
leave them out; a variant that averages orders asks twice per row.

Estimating makes no model call and reserves nothing. When the bound exceeds the budget left, the line
turns amber and the run asks you to confirm; the budget then stops the run once it is spent. A Bulk or
Compare run that cannot be estimated shows no line and asks before it runs. `uv run scripts/check.py
<id> --estimate` prints the same preview, with `--model`, `--drift rows.jsonl` or `--upgrade-to <version>`.

#### Picture rows

A JSON row can carry a picture under `"_image"`: a bundled sample (`torn-bag`, `intact-bag`,
`crushed-box`, `grinder-ok`) or a picture added with **Add pictures**. The picture is sent with the
row as an image asset that the state names under `photo`, so a question can ask about `` `photo` ``
as Claims's questions do. `"_image"` never reaches the model as text, and a picture row cannot have
its own `photo` field.

```json
{"customer_note": "The bag arrived torn.", "_image": "torn-bag", "_expect": {"damage_visible": true, "damage_box": {"left": 0.45, "top": 0.36, "right": 0.68, "bottom": 0.58}}}
```

**Add pictures** resizes and stores files as [Add images](#add-images) does, saved in
`data/workbench/images/` under a hash such as `0123456789abcdef.jpg`, and gives each a row of its own.
Without photos of your own, name the samples, or open the Claims demo's request in the Workbench.

Box questions need a picture on every row. Label a Box with its four edges as fractions of the
picture's width and height. Calibrate counts a Box answer right when its intersection over union (IoU)
with the label is at least 0.5 and shows the mean overlap. Policy, the costs, the check on unseen rows,
and exported gates' thresholds read only Choice, Noul, and Score answers; exported gates return Box
coordinates. Each picture adds image tokens to its row's call.

### Check dataset health

Before running Bulk, **Check dataset health** inspects the rows and selected questions for duplicate
inputs, conflicting, missing or invalid labels, and inputs shared by tuning and test rows. Findings
name row numbers, counting nonempty rows from 1, and never reveal held-out label values. It makes no
model calls, saves nothing, and leaves fixes to you.

**Label coverage by slice** takes an input field with 2–20 distinct values, such as channel or
language, and shows each value's rows, distinct inputs, and valid, missing, and invalid labels per
question, for tuning and held-out rows separately. Rows without the field form a **(none)** slice.
Inputs match ignoring labels, test markers, and JSON field order. These counts describe label
availability, not accuracy. Editing the rows or questions hides the report.

#### Label missing tuning rows before Bulk

**Label missing rows** opens blank label controls for the Choice, Noul, and Score labels the current
rows lack, without model calls. Existing labels are kept, and held-out rows never enter the queue. Box
labels and JSON-array rows still need JSON editing. Choose an input field and value to work on a
slice, filter by status, or use **Next incomplete row**. **Apply N labels to rows** applies every slice.
On [narrow screens](screenshots/workbench-labeling-narrow.webp), long question names wrap above
the label picker.

Under **Labeling drafts and CSV**, **Download tuning labeling CSV** exports the slice's eligible rows
with blank `label:<question>` columns. Fill only those cells and keep `row_id`, `input`, and `missing`
unchanged. **Import tuning labeling CSV** previews the file, rejects changed inputs and invalid
labels, and merges nonblank cells into drafts. **Download labeling draft** saves the unapplied labels
of every slice, and **Restore labeling draft** brings them back for the same rows and questions.

Apply changes the rows box only and clears old Bulk results; **Save rows and labels** keeps the
labels.

### Import a CSV

Labeled data usually lives in a spreadsheet. **Import CSV**, next to **Load sample rows**, turns one into
rows. Choose a file or paste the text; the first line names the columns, and commas, tabs, or
semicolons are detected from it. Pick the questions to run first, because label columns are checked
against them. Each column gets a use, which you can change:

| Use | What happens to the cell |
| --- | --- |
| Model reads it | It becomes a field of the row, named by the column. A row is an object of these fields; empty cells are left out |
| Label for a question | It goes under `_expect`, so the model never sees it |
| Skip | It is left out |

`label:department`, `expect:department`, `_expect.department`, and a column named like the question,
ignoring case, start as labels for `department`, the `label:` column winning. The answer columns of a
CSV from **Download CSV** are skipped, and its `row` column, when it is the only one the model reads,
becomes the row itself. Every other column is read by the model. Each question takes one label column:
choosing it for another column turns the old one to Skip.

| Question type | A label cell may be |
| --- | --- |
| Choice | An option key. Case and surrounding spaces are ignored when only one option matches |
| Noul | `yes`/`no`, `true`/`false`, `y`/`n`, or `1`/`0`, in any case |
| Score | A level number, starting at `0` |

A value that fits no answer is left out and listed under the column table. Rows after the first 200
are left out. **Put N rows in the rows box** replaces the rows box with JSON lines that carry the
labels; run them or [save them as a dataset](#save-rows-and-labels). Importing makes no model calls.

`POST /api/workbench/import` takes `text`, optional `questions`, and optional `columns` (a use per column
name: `state`, `skip`, or `label:<question id>`). It returns `delimiter`, `columns` (each with `name`,
`use`, and first `samples`), `rows`, the counts `dropped` (past 200), `empty`, and `labeled`, `labels` per
question, and `problems`, one per value that fits no answer, with its `column`, `question`, `value`, and
number of `rows`.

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

**Load sample rows** fills the box with 40 support tickets labeled for the sample questions. After a
run, switch to **Advanced**: **Calibrate** scores one question against its labels without model calls.
It shows accuracy and a confusion matrix; a reliability table comparing stated probabilities with
observed outcomes, with its average gap (expected calibration error); a threshold slider and chart,
where rows at or above the threshold are automated and the chart shows the share automated, their
accuracy, and its 95% interval, with shortcuts to the lowest threshold that reaches 90%, 95%, or 99%;
and the Python gate for the chosen threshold.

An answer is right when the selected Choice option equals the label, when P(yes) ≥ 0.5 agrees with a
Noul label, or when a Score's most likely level equals the label. You can gate on `confidence` (the
answer's own field; a Noul uses |2p − 1|, so 0.40 matches P(yes) ≥ 0.7 or ≤ 0.3) or on the top
probability. TypeSafe's [confidence guide](https://docs.typesafe.ai/confidence) explains both.

A Score's levels are ordered, so answering 1 for a 2 is closer than answering 0. For a Score question,
Calibrate also shows how often the most likely level is within one level of the label; the mean error
in levels of the most likely level and of the expected score (`score`); and, for each level k above the
lowest, the cut on the expected score, in steps of 0.05, that best decides "the label is k or above",
as an application that escalates when `score >= 1.5` would. A cut is measured on the rows it was chosen
on, so check it on others before relying on it.

To label rows in the browser, use the label column in the results table. **Keep labels in rows**
rewrites the rows box as JSON lines that carry your labels, and [saving a
dataset](#save-rows-and-labels) keeps them past a reload. Thresholds from a few dozen rows are a first
look: each row of 40 moves accuracy by 2.5 points.

#### Recalibrate probabilities

In Calibrate, choose a question and signal, then **Fit and check probability maps**. It reuses the
Bulk answers and labels with no model calls, leaves out test rows, and saves no answers or maps.
Choice, Noul and Score are supported, Box is not. It needs at least 20 valid labeled rows with both
right and wrong answers and at least five distinct inputs.

Recalibration is for code that uses the chance an answer is right, such as an expected cost or a
chance shown to a person. The map takes Calibrate's selected signal and returns the probability that
the prediction is right, not P(yes) or a class distribution, so it does not belong in a weighted sum
of P(yes) values such as Shield's verdict. It is not about routing: keep thresholds on the raw signals
as tuned.

The table compares Platt and isotonic maps by ECE, Brier score and log loss on the fitting rows and
under five-fold cross-validation, as in **Check on unseen rows**; lower is better. Cross-validated log
loss picks the recommendation, and a map must clearly beat raw, or **Keep raw** is recommended.
**Copy Python** and **Copy JavaScript** give a standalone `calibrated(p)` function for the recommended
map refitted on all tuning rows. Gate exports and saved checks keep using raw signals.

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
these to label: "label about 114 more rows like these (if ≥ 0.55 stays near 96% accurate, automating
60%)". It assumes a threshold keeps its share and accuracy on new rows. Treat the number as an order
of magnitude for planning labeling: the new rows decide.

The interval treats your labeled rows as a random sample of the items the gate will see. A threshold
chosen from the same rows still favors those rows, so confirm it on rows you did not tune on.

### Send review a short list: answer sets

A gate either acts on the top answer or sends the whole row to a person, who reads every option.
Often Jev is unsure between two or three options and the right one is among them. **Answer sets**,
below Calibrate, fits a cut on the stated probability for Calibrate's question, and every option at
or above the cut joins a row's set:

- a set of one answer can be acted on;
- a longer set goes to review with only those answers to choose from;
- a row where no option reaches the cut goes to review with every option.

Choose how often a set must hold the right answer: 80%, 90%, 95%, or 99%. The cut comes from split
conformal prediction, so on new rows drawn like the labeled ones a set holds the right answer at least
that often on average, whether or not the probabilities are calibrated. The four targets need at
least 4, 9, 19, or 99 labeled rows.

The promise is about rows on average:

- **By slice** shows how often the sets hold the right answer for each value of a row field, and
  marks a slice that does worse than the rest by more than chance explains (one-sided Fisher exact
  test, p < 0.05).
- Single answers are measured, not promised: their accuracy on these rows has a 95% interval. To tune
  the accuracy of the rows you act on, use Calibrate or Policy.
- Coverage on the rows the cut came from is optimistic. With at least ten labeled rows the panel also
  shows each number on unseen rows, using the folds of [Check on unseen rows](#check-on-unseen-rows).

The panel also shows how many options a reviewer reads per reviewed row, lists reviewed rows with
their short lists, and gives the Python that builds a set. A Noul's set is one answer or both, like a
threshold on P(yes), and a Box has none. Test rows are left out and no model calls are made.

To use a cut outside the lab, attach it to Policy from **Answer sets**, once per question. Policy's
exported module and **Save as a check** include the cuts. Changing the Bulk run, rows, labels, or
questions clears attached cuts, and a model upgrade drops them. Cuts only suggest review choices:
Policy's thresholds and rules still decide what is automated, even for a one-answer set.

`POST /api/workbench/answersets` takes `rows` for one question (`index`, `answer`, `label`, an
optional `key` naming the row's input for the folds, and `row`, its full input, which takes
precedence), `coverage` (0.5 to below 1, default 0.9), `folds` (2–10, default 5), and an optional
`field` to slice by. It returns `cut` (`null` with fewer labeled rows than `needed`), `summary`,
`holdout` (with the folds' cuts as `spread` and the folds too small to fit as `unreached`), `slices`,
and per labeled row its `set`, `route`, and whether the list holds the label (`covered`).

### Save rows and labels

The rows box and the labels you choose in the results table live only in the browser, so a reload
loses them; the page asks before it does. **Datasets**, on the Bulk tab, saves them as a file:

1. Name the dataset, and add notes if you like.
2. Leave **Save the selected questions with the rows** checked to keep the question set the labels
   are for. Labels are keyed by question ID, so they mean little without it.
3. Select **Save rows and labels**.

The dataset is written to `data/workbench/datasets/<id>.json`, with the ID taken from the name. Saving
over a dataset of the same name asks first, and the preview warns when changed held-out inputs will
reset their scoring history. Labels chosen in the results table since the run go into the rows first,
as **Keep labels in rows** does. If you edited the rows box after the run, those labels no longer line
up, so the page asks whether to go on without them.

**Load** puts a dataset's rows in the rows box and selects its saved questions under **Questions to
run on every row**. Loading runs nothing: a dataset holds rows and labels, never answers. The rest of
a dataset's tools are under **More dataset actions** in its entry. There, **Load as copy** opens the
rows, labels, questions, and rules under an unused name, unlinked from the original, without a write
or model call; **Save rows and labels** creates the copy. Checks and guidelines stay with the
original. To copy held-out rows with their evaluation history, use **Download ZIP** and import under a
new name.

If another tab changed the dataset or its check, Workbench blocks a stale save or deletion and keeps
your edits. Select **Load** on the dataset to review the new version; it combines independent
slice-target edits and asks when both tabs changed the same one. If the rows or questions changed, run
Bulk again before saving a check.

Once you have saved a dataset, a search box lists the matches by name or notes. Open **Filters,
sorting and catalog tools** for the rest. **Filter by counts** adds row and per-question count bounds;
a blank bound is off and zero is a bound. **Clear dataset filters** restores the full list. **Download
shown catalog CSV** exports the visible list's IDs, names, counts, check presence, and timestamps,
never inputs, labels, notes, answers, or check settings.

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
| `GET /api/workbench/datasets` | | `datasets`: `id`, `revision`, `name`, `notes`, `saved_at`, counts of `rows`, `labeled` rows, `labels` per question, and `questions`, and the saved [`check`](#keep-a-gate-as-a-check) or `null` |
| `POST /api/workbench/datasets` | `name`, `rows` (text or a list), optional `notes`, `questions`, and [`guidelines`](#write-labeling-guidelines) (left out: the saved ones are kept) | `dataset`: the same summary; `check_dropped` says why a saved check was removed; `guidelines_dropped` lists guidelines that no longer fit |
| `POST /api/workbench/datasets/load` | `id` | `dataset`: the saved file, and `summary` from the same revision |
| `POST /api/workbench/datasets/delete` | `id`, optional `expected_revision` from the catalog | `deleted`: whether a file was removed |

Writes that take an `expected_revision` refuse with HTTP 400 and `reason` `dataset_changed` when the
file changed since that revision. API clients that omit it skip the guard.

#### Undo a dataset change: history

Every write that replaces or deletes a dataset first copies the file to
`data/workbench/datasets/.history/<id>/`, keeping the newest 20 revisions. A revision holds inputs,
human labels and configuration, never answers or measured results. Revisions are local undo state:
`.gitignore` excludes the folder, and they never appear in the dataset list or in bundles.

**History**, under the loaded dataset's **More dataset actions**, lists its revisions, newest first,
with their counts, never label values. **Hide revisions identical to the current file** narrows the
list. **Preview restore** shows what would change, as counts, without writing. **Restore this
revision** writes it after you confirm, bringing back the revision's rows, labels, questions, rules,
check and guidelines where they still fit. The replaced file becomes a revision, so a restore can be
undone. **Recover deleted or damaged datasets**, under **Import or recover a dataset** at the end of
**Datasets**, restores a dataset whose file is missing or invalid.

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/workbench/datasets/history` | `id` | `exists`, `keep`, `revisions`: `revision`, `at`, `name`, `saved_at`, `rows`, `labeled`, `test_rows`, `questions` (IDs), `checks`, `current` |
| `GET /api/workbench/datasets/history/deleted` | | `datasets` for deleted files and `damaged` for invalid files, each with `id`, `name`, `revisions`, `latest` |
| `POST /api/workbench/datasets/history/preview` | `id`, `revision` | the replacement-preview summary, with `revision` (the current file's token), `restoring`, and a warning when the current file is damaged |
| `POST /api/workbench/datasets/history/restore` | `id`, `revision`, `preview_revision` | `dataset`: saved summary; `check_dropped` when the revision's check no longer fits |

#### Share a dataset with its pictures

**Download ZIP**, under **More dataset actions**, bundles a dataset's saved rows, human labels,
questions, rules, guidelines, check settings (including review shortlists), test markers and test
history, and every picture its rows reference. Unsaved edits are left out, and so are model answers,
measured results, and credentials. The rows, labels, notes, and pictures are your data, so review them
before sharing.

In another checkout, open **Import or recover a dataset** in **Datasets**. **Import dataset bundle**
validates a ZIP and previews it without writing. **Preview dataset contents** shows the rows and
configuration, with held-out label values hidden. Choose a name and select **Import bundle**.
Replacing an existing dataset needs explicit confirmation. **Load** the dataset and run it to get
answers.

Bundles hold a `dataset.json` manifest and the pictures under `images/`, up to 8 MiB compressed and
expanded. No model calls are made.

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/workbench/datasets/bundle/export` | `id` | `filename`, `data`: base64 ZIP |
| `POST /api/workbench/datasets/bundle/preview` | `data`: base64 ZIP, optional destination `name` | `dataset`: validated contents with held-out `_expect` fields removed, `summary`, `images`: count, `exists`: whether the destination ID is saved, `revision`: token for this ZIP and destination revision (`null` for a new destination) |
| `POST /api/workbench/datasets/bundle/import` | `data`, optional `name`, `replace` (default false), `preview_revision` (required for replacement, from the preview for the same ZIP and destination name) | `dataset`: saved summary |

#### Write labeling guidelines

Two people often label the same row differently because nobody wrote down what each answer means, and
[Label agreement](#measure-label-agreement) shows how much that caps any accuracy you can measure.
**Guidelines**, under **More dataset actions**, takes for each saved question:

- a *note*: what each answer means here and how to decide the hard cases;
- up to 10 *examples* (Choice, Noul, and Score only): a short, made-up input, its label, and
  optionally why. A Box question takes a note only.

**Save guidelines** changes only the guidelines; if the dataset changed in another tab, the save is
refused and your draft stays. **Load guidelines** then keeps the draft when the saved guidelines and
questions are unchanged, and otherwise asks before replacing it. Each guideline appears, collapsed as **How to label …**, beside that
question's label controls in **Label before running**, the **Review queue**, **Label agreement**, and
**Label new traffic**. On a blind row an example whose input matches the row is hidden, so write
generic examples rather than copies of the rows.

Guidelines are for people only: no model request, exported gate, or labeling CSV includes them. They
are saved under `guidelines`, keyed by question ID, with example labels written as in `_expect`:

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

Saving with the same questions keeps the guidelines; one for a removed question or option is dropped,
and the save names the question. Guidelines travel in [dataset bundles](#share-a-dataset-with-its-pictures).

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/workbench/datasets/guidelines` | `id` | `questions`, `guidelines`, `warnings` for any dropped, `saved_at`, and the dataset `revision` they were read from |
| `POST /api/workbench/datasets/guidelines/save` | `id`, `guidelines` (`{}` removes them), optional `expected_revision` from loading the guidelines or the last save | `guidelines` as saved, `previous_revision`, updated `dataset` summary |

### Review labels

Every accuracy, threshold, and tuned gate rests on the labels, and people make labeling mistakes.
**Review labels**, below Calibrate, points at labels worth a second look and rows worth labeling
next. It reuses the Bulk answers and makes no model calls.

**Check labels** lists every labeled Choice, Noul, and Score answer that disagrees with its label,
ordered by the probability the model gave the label, lowest first. Disagreements where the label got
10% or less are marked **check first**: either the label is wrong or the question reads differently to
the model than to the person labeling. One wrong label on a confident answer counts against accuracy
at every threshold. Change a label in the list to fix it, and Calibrate and Policy update with it.
**Label is right** hides a disagreement for this Bulk run until its label changes.

**Label next** ranks rows that answered Calibrate's question without a label for it, nearest
Calibrate's threshold first, since their labels decide whether the threshold can move. Moving the
slider re-ranks the list.

`POST /api/workbench/review` takes Policy's rows, `question` (without it, `next` is empty),
`threshold` (default `0.5`), and `signal`. It returns `suspects` (each with `question`, `label`,
`answer`, `label_probability`, `signal`, and `strong`), `next` (each with `answer`, `signal`,
`distance` to the threshold, and `above`), and per-question counts of labeled, disagreeing, strong,
and invalid labels.

### Measure label agreement

Every accuracy in the Workbench is measured against one person's labels. When two careful people agree
on 85% of a question's labels, an accuracy near 85% or above depends on who labeled the rows as much
as on the model. **Label agreement**, under **More dataset actions** on a dataset with labels and
questions, measures that.

1. Pick how many labeled rows to sample, up to 200, and **Draw sample**. Rows are drawn at random, and
   a row saved twice is drawn once.
2. Have someone who did not write the saved labels label the sample in the page or in the CSV from
   **Download CSV**. The saved labels stay hidden. If the dataset is loaded in the rows box its labels
   show there, so label from the sample's list.
3. **Compare** the labels given in the page, or **Compare a filled-in CSV**.
4. Settle each difference: keep the saved label, take the second, choose another, or leave the row
   unlabeled for that question. **Save settled labels** writes only the labels that change.

The CSV has a `row_id` column to keep, the row's fields, and an empty `label:<question>` column per
question, with `-` where the saved labels have none. Values are read as Import reads them. Send the
person labeling the questions' instructions and option descriptions too.

The report shows **labels that agree** and **rows that agree on every question**; for each Choice,
Noul, and Score question the rows both labeled, how many agree with a 95% interval, **Cohen's kappa**,
and the most common difference; and every row where the labels differ. Kappa is 1 when the two always
agree and 0 when they agree only as often as chance. A question with one common answer can show high
agreement and a low kappa, so read both. A difference often means a question reads two ways, so
sharpen its wording too. Agreement makes no model calls.

Under **Save or restore agreement labels**, **Download agreement session** keeps partial second labels
and settlement choices, never inputs, answers, or reports, to restore later against the unchanged
dataset and questions.

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/workbench/datasets/agreement/sample` | `id`, optional `rows` (1 to 200, default 30) and `seed` | `items`, each with its `row_id`, 1-based `number`, `row` without labels, and the `questions` compared; the dataset's labelable `questions`; how many rows were `eligible`; and the `csv` to download |
| `POST /api/workbench/datasets/agreement` | `id`, and `items` (each a `row_id` and `labels`) or `text` (the CSV filled in) | the `dataset` summary it read, with its `revision`; `questions`: per question `rows`, `agree`, `agreement` with `low` and `high`, `kappa`, and `mixups`; `overall`; `disagreements` (up to 500) with `disagreements_total`; `counts` (`rows`, `matched`, `not_found`, `repeated`, `unlabeled`, `compared`, `all_agree`, `only_second`); and `problems` |
| `POST /api/workbench/datasets/agreement/settle` | `id`, `items`, each a `row_id` and `labels` (`null` removes a label), optional `expected_revision` from the comparison's `dataset` summary or the last settlement | `previous_revision`, updated `dataset` summary, `changed` labels and `rows` changed |
| `POST /api/workbench/datasets/agreement/session/export` | `id`, `context`, sampled `rows`, `seed`, human `items`, `settlements` | Portable human-edit session |
| `POST /api/workbench/datasets/agreement/session/import` | `id`, `session` | Blind sample, validated human edits and preview counts |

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
Conditions read answers as Calibrate does: a Choice's option, a Noul's `yes` or `no` (or `true` and
`false`), and a Score's most likely level. They use `=`, `!=`, `in a, b`, `not in a, b`, and for Score
levels `>=`, `<=`, `>`, and `<`, joined with `and`. A line starting with `#` is a comment, and question
ids cannot contain spaces. A rule naming a question or answer the run does not have is refused, with
its line.

**Check rules** reads the Bulk answers in code, without model calls, and shows for each rule which rows
break it (a wrong answer or a wrong rule); on labeled rows, how often an answer is wrong when the row
breaks the rule and when it keeps it, with Fisher's exact test; and how many rows' labels break it,
which points at the rule. An edit applies once it is checked.

With **Policy sends rows that break a rule to review** checked (the default), Policy holds a row that
breaks a rule, or cannot be checked against one, whatever its confidence, so automation drops while
accuracy can rise. Tune, the costs, saved checks, and exported gates use the same rules; the exported
`decide(state)` lists the rules a row breaks under `rules`. Calibrate ignores rules. Rules are saved
with a dataset.

### Gate several questions at once

Calibrate chooses a threshold for one question. An application usually acts on an item only when
every answer it uses is confident: route a ticket automatically when the department is clear and
the refund intent is clear, and send it to a person otherwise. **Policy**, in Bulk, scores
that combined gate over the same Bulk answers, without model calls.

Check the questions your code acts on, up to ten, and set a threshold for each. All gates read the same
signal, confidence or top probability. A row is automated when every gated answer clears its
threshold, and counts as right only when every gated answer matches its label; only rows labeled for
every gated question are scored. The panel shows the share automated and their accuracy with a 95%
interval, each question's accuracy and the rows its gate holds, the wrong automated rows, and a Python
`held_by(result)` function that returns the unsure gated questions.

**Tune** searches for thresholds that automate the most scored rows at 90%, 95%, or 99% accuracy,
measured or [at 95% confidence](#targets-at-95-confidence). With one or two gated questions it finds
the best thresholds on 0.01 steps; with more, it is a search, not a guarantee. Tuned thresholds fit the
rows they were tuned on, so confirm them on more labeled rows.

#### Do the gates earn their place?

Every gated question is one more answer that must be confident before a row is automated, and every
question lengthens the request. **Check each gate**, in Policy, retunes the gate at one target
accuracy, 90%, 95%, or 99%, with Policy's signal, bound, and rules, and shows for each gated question:

| Variant | What changes | What it tells you |
| --- | --- | --- |
| Threshold off | Its threshold is 0. Its answer is still acted on and still scored, so a row with a wrong answer to it still counts as wrong | When the gate automates as many rows, the threshold holds nothing back at this target, so it is a candidate to remove. The answer is still acted on and scored, so your code still asks for it |
| Dropped from the gate | The question is neither gated nor scored, as if your code stopped using its answer. Rows that lacked only its label are scored now | How much automation that answer costs. It is not a reason to drop an answer your code needs |

A last list names the request's questions that no gate or rule reads, with each one's share of the
question text. **Compare without these** puts the full request in Compare as variant A and the request
without the questions you check as variant B, so a live run shows whether the other answers change.

Each variant is tuned on the baseline's rows: confirm a smaller gate with [Check on unseen
rows](#check-on-unseen-rows) and a smaller request with Compare. The check makes no model calls.

`POST /api/workbench/policy/prune` takes Policy's `rows`, `questions` (the gated ids), `signal`, `bound`,
`target` (0.9, 0.95, or 0.99; default 0.95), optional `rules`, and optional `request`, the question set
the rows were run with. It returns `labeled`, the `baseline`, `gated` (each with `qid`, `type`, `share`,
the `rules` that read it, and the `off` and `dropped` outcomes, `dropped` being `null` for the only gated
question), `unused` (each `qid`, `type`, and `share`), and `chars`. An outcome has `gates` (`null` when
no thresholds reach the target), `labeled`, `automated`, `coverage`, and `accuracy` with `low` and
`high`.

**Rule effects**, in Policy, shows which rules held tuning rows, including mistakes that cleared every
gate, estimates coverage and accuracy with gates alone, and downloads a per-rule CSV, from the current
Policy report without a model call.

### Accuracy by slice

An overall accuracy can hide a part of the data where the answers are much worse: one channel,
language, or product line. **By slice**, in Calibrate and in Policy, groups the scored rows by one
input field and shows for each value the accuracy of its labeled rows and of the rows the gate
automates, each with a 95% interval. It makes no model calls.

A slice is marked when it is right less often than the other slices together by more than chance
explains (one-sided Fisher exact test, p < 0.05). **Worse than the rest** means both its automated rows
and all its rows are worse; otherwise the mark says which. Small slices rarely reach the mark, and a
slice that is no worse is still marked about one time in twenty: label more rows of a marked slice
before acting on it.

Slicing needs JSON rows with a field of 2 to 20 values, such as `"channel": "email"`, or a column the
model reads after [Import CSV](#import-a-csv). Rows without the field form the `(none)` slice, and
values compare as text, so `1` and `"1"` are one slice.

`POST /api/workbench/slices` takes `rows` (each scored row's input as `row`, with booleans `correct` and
`automated`) and an optional `field`; without a usable one it takes the first field that works. It
returns `fields` (each `name` and its number of `values`), the `field` used, `overall`, and `slices`,
largest first, each with `value`, `rows`, `correct`, `accuracy` with `accuracy_low` and `accuracy_high`,
`automated`, `coverage`, `automated_correct`, `wrong_automated`, `automated_accuracy` with
`automated_low` and `automated_high`, and the test's `p` and `below` for automated rows and `p_all` and
`below_all` for every row.

### Choose a threshold by cost

An accuracy target says how often automated answers are right, but an application pays for a person
reviewing an item and for code acting on a wrong answer. **Costs**, above Calibrate, takes both prices
(the examples are $2 a review and $20 a mistake), and Calibrate, Policy, and Check on unseen rows then
show what each threshold costs, without model calls. A labeled row costs the review price when it goes
to a person, nothing when it is automated and right, and the mistake price when it is automated and
wrong. Automating pays when a row is right more often than the break-even accuracy, 1 − review ÷
mistake: 90% at $2 and $20.

Some mistakes cost more than others: refunding a billing ticket routed to shipping may cost more than
the reverse. Under **Price specific mistakes**, select **Add a priced mistake**, then choose a question,
label, wrong answer, and price. Other wrong answers cost the default.

Calibrate adds the cost per 1,000 rows at the slider's threshold, beside reviewing and automating every
row, with a chart and table of cost against threshold and a **Lowest cost** shortcut. Policy adds the
cost of its thresholds and a **Lowest cost** shortcut that sets every gate at once, searched as Tune
searches. When every threshold costs more than reviewing every row, the shortcut says so. One mistake
moves a cost measured on a few dozen rows a lot, so check it on unseen rows.

`POST /api/workbench/cost` takes Policy's rows, `questions`, `signal`, `costs`, optional `gates` (a
threshold per question), and `tune` (default `true`). `costs` is `{"review": 2, "error": 20,
"mistakes": [{"question": "department", "label": "billing", "answer": "shipping", "cost": 40}]}`, with
labels and answers written as the Workbench shows them: an option key, `yes` or `no`, or a level number
as text. The response holds `review_all`, `automate_all`, `best` (with its `gates`, or `null` gates to
review every row), `current` for `gates`, and for one question a `sweep` over every threshold. Each
carries `automated`, `wrong`, `cost` over the labeled rows, and `per_1000`.

### Check on unseen rows

Calibrate's shortcuts and Policy's **Tune** choose thresholds from the same labeled rows they report
accuracy on, which favors thresholds that happen to fit those rows. **Check on unseen rows**, at the
end of each panel, measures what the tuning delivers on rows it did not see, with five-fold
cross-validation and no model calls:

1. Identical inputs stay in the same fold, and row counts are balanced across five parts.
2. For each part, thresholds are tuned for each target on the other four alone, as the shortcuts or
   Tune would choose them.
3. Those thresholds route the held-out part, so every labeled row is routed once, by thresholds that
   never saw it.

For each target, the table shows the thresholds tuned on every labeled row with their share automated
and accuracy; the pooled accuracy on unseen rows with a 95% interval and share automated, marked
**Below target** when it falls short; and the range of thresholds the folds chose. A large drop, or
thresholds that swing between folds, means the thresholds fit these rows more than the question: label
more rows or choose a lower target.

The check needs ten valid labeled rows and five distinct inputs, runs on request, and clears when the
question, gates, labels, signal, or target basis change. Answer sets, recalibration, and version moves
use the same folds.

With valid [costs](#choose-a-threshold-by-cost), the table adds a **lowest cost** row: each fold's
cheapest thresholds route the held-out fold, and the row shows the cost per 1,000 rows on every
labeled row and on unseen rows. **Costs more than reviewing every row** marks cheapest thresholds that
lose money on rows they never saw. Changing a price clears the check.

`POST /api/workbench/holdout` takes Policy's rows, each with an optional `key` naming its input, plus
`questions`, `signal`, `bound`, `folds` (2–10, default 5), and optional `costs`. For each target it
returns `tuned` (gates, automated, accuracy, and interval on every labeled row), `unseen` (pooled over
the held-out folds), `gap`, `below`, `spread`, `unreached`, and per-fold `parts`. With `costs`, `cost`
holds `tuned`, `unseen`, `gap` per 1,000 rows, `worse`, `review_folds` (folds whose cheapest choice is
to review every row), `spread`, and `parts`.

### Hold out test rows

Calibrate, Policy, the costs, Review labels, Rules, and Compare all choose something on the labeled
rows they report on. After many rounds of rewording and retuning against the same rows, the choices
themselves fit those rows, and no number measured on them shows it. A test split keeps some labeled
rows out of all of it.

**Hold out test rows…**, under **More dataset actions** on a dataset with enough labeled rows to leave
at least two on each side, marks 20%, 25%, or a third of its labeled rows, drawn at random, as test
rows. Each gets `"_test": true` in the dataset file, which the model never sees. Bulk runs test rows
but shows their answers as **hidden**; every tuning tool, saved check, **Try a new version**, and
**Compare new rows** leave them out.

Once Policy's gate is chosen, **Score this gate on N test rows**, under Policy, measures it on the test
rows' answers from this run: accuracy when automated with a 95% interval, the share automated, and
each gated question's accuracy, beside the same numbers on the tuning rows. A gate usually does a
little worse on test rows; much worse means it fits the tuning rows more than the task. Load the
dataset and run its saved rows unchanged first, since every test row needs an answer.

Each score is a *look*, and the dataset file records it under `"test"`, never answers or results. The
page asks before a second look: a gate changed after a look was chosen partly on the test rows, so for
an unbiased number, label new rows and hold them out. **Remove test split** returns the test rows to
the rest and forgets the looks. Rows added later are tuning rows unless you mark them `"_test": true`.
With a few dozen labeled rows the interval is wide; the split pays off as the dataset grows.

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/workbench/datasets/test/lock` | `id`, `share` (0.1 to 0.5, default 0.25), optional `expected_revision` from the catalog | `dataset`: the summary, with `test` (`rows`, `looks`, `locked_at`) |
| `POST /api/workbench/datasets/test/score` | `id`, `rows` (Policy's rows for every test row), `gates`, optional `signal`, `rules`, `model` and `expected_revision` from loading or saving the dataset | Policy's counts and accuracy over the test rows, per-question `accuracy` with intervals, `look` (this look's number), `earlier` looks, `previous_revision` and updated `revision` |
| `POST /api/workbench/datasets/test/remove` | `id`, optional `expected_revision` from the catalog | `removed`: whether the dataset had test rows |

### Keep a gate as a check

Policy's thresholds are chosen on one run. After you reword a question or move to a new model, the
same thresholds may automate more rows or fewer, at a different accuracy. A *check* keeps the gate
with the rows it was tuned on, so you can rerun it and see whether it still holds.

Load or save a dataset with its questions, run Bulk with those questions, set or tune Policy's gates,
and go to **Save as a check** at the end of the Policy panel. Choose two targets:

- **accurate when automated, at least**: the accuracy the automated rows must reach, or its 95% lower
  bound with [targets at 95% confidence](#targets-at-95-confidence) selected in Policy;
- **automated, at least**: the share of labeled rows the gate must automate.

The panel suggests targets this run meets and says whether it meets yours. **Save check** stores them
in the dataset file under `"check"` with the gated questions, thresholds, signal, and model, never
answers or results. A check reruns exactly what the file holds, so the panel asks you to save the
dataset first when the rows, labels, or questions differ. Re-saving the dataset keeps the check while
every gated question is still saved.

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

An overall pass can hide a channel or language where the gate does poorly. In **Save as a check**, add
a slice target by choosing a top-level input field, a text value, and that slice's minimum accuracy
and share automated, for up to 20 field and value pairs. Each uses the overall check's thresholds,
rules, signal, and confidence basis, and every target must pass: a check can require 90% accuracy
overall and 95% for `channel = email`.

```json
"slice_targets": [
  {"field": "channel", "value": "email", "min_accuracy": 0.95, "min_coverage": 0.3}
]
```

Values match as in **By slice**, and a missing or blank field matches `(none)`. **Run check** and the
terminal report show each slice's result: one below a target fails the check, and one with no usable
rows makes it **Not judged**, so it cannot pass silently. Version moves must meet slice targets too.
Exported gates route rows by thresholds and rules only, since slice targets judge a batch.

#### Pin the model version

An alias such as `jev-latest` moves when TypeSafe ships a version, so a gate that asks it can start
getting answers from a model it was never tuned on. TypeSafe
[recommends](https://docs.typesafe.ai/models#aliases) sending the versioned id once thresholds are
tuned. When one version answered every row of a Bulk run that asked an alias, Policy shows **Pin the
check and the exported gate to** that version, checked; the saved check and **Export as a module**
then ask that version. Uncheck it to keep the alias. Either way the check records the version that answered the run as `tuned_on`.

A check that asks an alias says so under the dataset and in `scripts/check.py --list`, and a run
answered by another version than `tuned_on` says so in its report. These notes never change whether a
check passes; to move a check, use [Try a new version](#move-a-check-to-a-new-version).

#### Run a check

**Run check**, under the dataset in **Datasets**, sends every saved row except [test
rows](#hold-out-test-rows) to the model again, one call per row, and scores the answers with the
check's gates; type a model name beside it to ask another model. The report shows **Passed** when both
targets hold, **Failed** when one does not, and **Not judged** when some rows got no answer or no row
is labeled for every gated question. It lists accuracy with its interval, the share automated, cost,
median latency, and the automated rows with a wrong answer.

From a terminal, `scripts/check.py` runs the same checks:

```sh
uv run --locked scripts/check.py                     # every dataset that holds a check
uv run --locked scripts/check.py support-tickets     # some of them, by id
uv run --locked scripts/check.py --model jev-1.14.0  # ask another model than the checks name
uv run --locked scripts/check.py --list              # show the checks, and any that ask an alias; no model calls
uv run --locked scripts/check.py support-tickets --estimate  # calls and an upper bound on their cost; no model calls
```

`--list` and `--estimate` make no calls and need no key. Other runs make one paid call per tuning row
and print one report per check. [Drift](#compare-new-rows-with-a-checks-dataset) and [version
moves](#move-a-check-to-a-new-version) have their own options. The command exits 0 when every check
passed, 1 when any failed, and 2 when a check could not be judged, none was found, options conflict,
or the report could not be written. `--out report.json` writes the reports, which include rows and
answers, so review the file before sharing it and keep it outside `data/workbench/datasets/`.

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/workbench/checks` | `id`, `check`, optional `expected_revision` from loading or saving the dataset. For a model move, use `upgrade_revision` from the comparison's `preview_revision`. The `check` holds `gates`, `min_accuracy` (0.5–1), optional `min_coverage` (default 0), `signal`, `bound`, `model` (defaults to the current model), optional `slice_targets` (field/value and minimum accuracy/coverage), and optional `tuned_on` (the versioned id that answered the tuning run) | `dataset` summary with `check` and `check_notes` |
| `POST /api/workbench/checks/delete` | `id`, optional `expected_revision` from the catalog | `removed` and the updated `dataset` summary, or `null` if there was no check |
| `POST /api/workbench/checks/run` | `id`, optional `model` | `status` (`pass`, `fail`, or `error`), `reasons`, `targets` (`accuracy` and `coverage`, each with `ok`, `value`, and `target`), Policy's counts and accuracy, optional `slice_targets` (each slice's status, reasons, targets, counts, and accuracy), `mistakes` (up to 20), `errors`, `cost_usd`, `input_tokens`, `latency_ms_median`, `model`, `answered_by`, and `notes` |

#### Run a saved check in your CI

Graduating a gate means keeping its saved check in your own CI, so a change to the questions,
thresholds or model fails a job before it reaches production. You deploy the exported `gate.py`;
`scripts/check.py` reruns the check saved in the dataset and exits nonzero when a target is missed. It
never reads `gate.py`, so a change made only to the deployed file can pass CI: when you change a
threshold or question, update the saved check and export `gate.py` again together. This example goes
from synthetic rows to a passing check, with every address on the reserved `.example` domain.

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
      - uses: astral-sh/setup-uv@36300bab3f61b84e19f32b6bd26b7897f3c7e951  # v10.4.2
      - run: uv sync --locked
      - run: uv run --locked scripts/check.py refund-requests --estimate
      - if: github.event_name == 'schedule' || (github.event_name == 'push' && github.ref == 'refs/heads/main')
        run: uv run --locked scripts/check.py refund-requests --format github
        env:
          TYPESAFE_API_KEY: ${{ secrets.TYPESAFE_API_KEY }}
```

The budget is set at job scope so the estimate and the paid step judge the same $0.50. The key is set
only on the paid step, which runs only on schedules and pushes to the protected `main` branch, never
on `pull_request` events: checked-out pull request code could change `scripts/check.py` and read the
key. The `--estimate` step needs no key and runs everywhere. On another CI system, run `--estimate`,
then the `--format json` command above with `TYPESAFE_API_KEY` injected for that step only.

The checkout needs `data/workbench/datasets/refund-requests.json` and the locked dependencies. A fork
or clone of Jev Lab inherits its `.gitignore`, which leaves saved datasets out, so stage only the
approved sample with `git add -f data/workbench/datasets/refund-requests.json` and commit it.

Exit statuses are as for [`scripts/check.py`](#run-a-check), plus 130 when you interrupt a JSON or
GitHub run, which prints a partial summary.

The JSON summary has these fields:

| Field | Meaning |
| --- | --- |
| `status`, `total`, `passed`, `not_run` | The overall result (`pass`, `fail` or `error`), the checks selected, the checks that passed and the IDs that never ran. |
| `checks[]` | One entry per check: `id`, `status`, `rows`, `answered`, `skipped`, `labeled`, `automated`, `targets`, `model`, `unreported_model_rows`, `answered_by`, `tuned_on` and `invalid_labels`. `interrupted` and `slice_targets` appear when they apply. |
| `checks[].targets` | `accuracy` and `coverage`, each with `ok`, `value` and `target`. Accuracy also reports its `bound`. Slice targets are identified by position. |
| `usage` | `live_calls`, `input_tokens` and `spent_usd` for the run, or `null` when a preflight error stopped the run before any call. |
| `error` | `report_write_failed` when `--out` could not be written. A preflight error instead sets `missing_key`, `no_checks`, `unknown_check` or `invalid_report_path`, with `checks` empty and every selected ID in `not_run`. |
| `unknown_ids` | Present only with `unknown_check`: the IDs that match no saved check. |

Per-check fields can be absent on an error or an interrupted run, so read them defensively. Both CI
formats omit row inputs, labels and answers; the default text report adds mistakes and details for
local investigation.
[`tests/browser/route-to-production.spec.mjs`](../tests/browser/route-to-production.spec.mjs) runs this
example against a loopback model stub and asserts the output above.

#### Move a check to a new version

When TypeSafe ships a new version, a pinned check keeps asking the version it was tuned on. **Try a
new version**, under the check's **More check actions**, tells you whether the check can move, and
with which thresholds. Name a version such as `jev-1.15.0` or an alias such as `jev-latest`.
**Compare** sends every saved row except test rows to the check's `tuned_on` version (or its model,
for older checks) and to the one you named, one call per row each, so 40 rows make 80 live calls. Both
sides are asked now, so run-to-run variation shows on both. The report shows:

- the saved gate judged on each side's answers against the check's targets, as **Run check** judges it;
- the gate retuned on the new version's answers at the check's own accuracy target and bound, as
  Policy's Tune would, judged against both targets, with what five-fold cross-validation says that
  tuning delivers on unseen rows, as [Check on unseen rows](#check-on-unseen-rows) does;
- over labeled rows both answered, how often each version gets every gated answer right, with 95%
  intervals, and the exact McNemar test of the rows only one gets right;
- for each gated question, how many rows' answers changed, labeled or not, and the first of them.

The verdict is **Can move as it is** when the saved thresholds still meet both targets on the new
version, **Can move with new thresholds** when only the retuned ones do, **Stay on the tuned version**
when neither does, and **Not judged** when a run stopped or left rows unanswered. A move also needs
every candidate response to report the same versioned model ID.

**Move to …, same thresholds** and **Move to …, new thresholds** appear for gates that meet the
targets. Choosing one saves its thresholds and pins both the model and `tuned_on` to the version that
answered; targets, signal and rules stay the same. If the dataset or check changed since the
comparison, Workbench asks you to compare again.

`scripts/check.py --upgrade-to jev-1.15.0` runs the same comparison for every check, or the ids you
name, prints each verdict, and never changes a check. It exits 0 when every check can move, 1 when any
should stay, and 2 when one could not be judged.

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/workbench/checks/upgrade` | `id`, `model` (the version to try), `preview_revision` from the upgrade spend preview | `verdict` (`keep`, `retune`, `stay`, or `error`), `reasons`, `current` and `candidate` (the saved gate judged on each side: `status`, `targets`, `accuracy`, `coverage`, and counts), `retuned` (`gates`, its `report`, and `unseen`, the cross-validated `accuracy` and `coverage`), `paired` (the four row counts, `p`, and each side's accuracy), `changed` (per gated question and the first rows), `sides` (each side's `model`, `answered_by`, `unreported_model_rows`, cost, and median latency), `proposals` (`saved` and `retuned`, each a check or `null`), `notes`, `cost_usd`, and `calls` |

### Compare new rows with a check's dataset

A check's intervals assume the labeled rows are a random sample of the items the gate will see, and
traffic changes: a new product, channel, or campaign. The gate can then quietly automate fewer rows,
or rows of a kind nobody labeled. **Compare new rows**, under **More check actions**, tells you
whether new rows still look like the dataset, without labeling them first.

Paste up to 200 rows, one per line, or press **Use the rows box**; their labels are ignored.
**Compare** sends the dataset's rows (test rows left out) and the new rows to the check's model, or the
one typed beside **Run check**, one call per row, and compares the two runs through the check's gate.
Nothing is saved or reused from an earlier run. The report shows:

- **automated, dataset** and **automated, new rows**, with 95% intervals, Fisher's exact test of
  whether they differ, and whether the new rows meet the check's minimum.
- **answers, dataset → new** for every Choice, Noul, and Score question: the answers whose share moved
  most and a chi-square test of the mix, pooling rare answers, or Fisher's exact test of the most common
  answer against the rest when fewer than three groups remain.
- Each question's median confidence, or top probability if the check reads that, with a Mann-Whitney U
  test. A question less sure on new rows is often the first sign of inputs it was not written for.
- **estimated, new rows**: each new automated row borrows the accuracy of labeled, automated dataset
  rows with the same gated answers and confidence band, with a 95% interval, compared with the
  accuracy target.
- **Worth labeling**: new automated rows whose gated answers fewer than five labeled rows share, so
  their estimate leans on unlike rows.
- **check on the dataset**: whether the gate still meets its targets on the dataset run.

P-values are adjusted with Holm's method. The report says **Shifted** when any test falls below 0.05
or the new rows miss a target, **Looks like the dataset** otherwise, and **Not compared** when rows got
no answer. A shift says the rows differ, not that the gate is wrong on them, and "Looks like the
dataset" is no proof either, since a small set may hide a change. Label a sample of the new rows
before you rely on the gate for them.

**Label new traffic** opens a queue of the weak-support rows from that comparison, with labels blank.
A row is ready once every gated question has a label. **Add N labeled rows** (the button names the
dataset) saves the inputs and your labels, never answers, skipping rows the dataset already has, up to
the 200-row limit. JSON-array rows are skipped, since labels would change their shape. Saving makes no
model call; **Rerun check** asks the model about the larger dataset.

These rows were picked to fill gaps, so their labels are no random audit; use the [Review queue's
random audit](#label-the-rows-a-gate-routed) to measure traffic accuracy. To keep the queue across
reloads, open **Save or restore traffic labels** in **Compare new rows**: download the unfinished
labels, and restore the file later on the same unchanged check, without a paid comparison.

From a terminal, `uv run --locked scripts/check.py support-tickets --drift new.jsonl` prints the same
report and exits 0 when the new rows look like the dataset and its check passes, 1 when they shifted or
the check fails, and 2 when the runs could not be compared.

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/workbench/checks/drift` | `id`, `rows` (text, one row per line, or a list), optional `model` | `status` (`steady`, `shift`, or `error`), `reasons`, `reference` and `new` (rows, routed, automated, share with interval; `reference` also has the accuracy), `automation` (`p`, `p_adjusted`, `shifted`), `questions` (`mix`, `distance`, `mix_p_adjusted`, `mix_shifted`, and `signal` medians and test), `estimate` (`accuracy`, `low`, `high`, and how many rows borrowed at each level), `targets`, `thin` (up to 20 rows worth labeling), `check_status`, `check_reasons`, `notes`, `cost_usd`, `calls`, `answered_by`, and `unreported_model_rows` |
| `POST /api/workbench/checks/drift/add` | `id`, `items` (each with `row` and human `labels`), `questions` (the labeling queue's question snapshot) | `previous_revision`, updated `dataset` summary, `added`, `already`, `room`. No model calls or audit report |
| `POST /api/workbench/checks/drift/session/export` | `id`, `context`, `members` (original `line` and `row`), `items` (`line` and human `labels`) | A human-only traffic labeling draft; no model calls or writes |
| `POST /api/workbench/checks/drift/session/import` | `id`, `session` (the downloaded draft) | Reconstructed `labeling` queue and preview `counts`; no model calls or writes |

The drift response also has `labeling`: the eligible `items`, labelable `questions`, `gates`, `room`,
`session_context`, and `counts`.

### Export a gate as code

A gate is only useful once your application applies it. **Export as a module**, under Policy's gate
code, and **Export as code**, under a check's **More check actions**, write the gate as a file for
your application: the question set, model, signal, and thresholds, with one function.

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
- With attached answer sets, `candidates` lists likely labels per question, most probable first, typed
  like `answers`. When no option reaches the cut, or probabilities are missing, it lists every option.

It reads each signal as Calibrate and Policy do, and a gated question with no answer is held. Pass
your own client as the second argument to reuse it across calls.

The Python file (`gate.py`) needs `typesafe-sdk` on Python 3.10+; the JavaScript file (`gate.mjs`)
needs `@typesafe-ai/sdk` on Node 22+, and its `decide` returns a promise. Both read `TYPESAFE_API_KEY`.
Run either as a script to route rows the way Bulk reads them, one per line, without their labels. Each
decision prints as a line of JSON with its row under `row`, for the
[review queue](#label-the-rows-a-gate-routed):

```sh
python gate.py < rows.jsonl > decisions.jsonl
node gate.mjs < rows.jsonl > decisions.jsonl
```

A file exported from a check names the dataset and targets its thresholds came from. Thresholds fit
the rows they were tuned on, so [check them on unseen rows](#check-on-unseen-rows) and on your own
traffic before you rely on them. Exporting makes no model call.

#### Pictures in exported gates

Picture rows use Bulk's `_image` names. Copy the named sample PNGs from `static/img/samples/` and
uploaded files from `data/workbench/images/` into the working directory first: `{"note": "Damaged
order", "_image": "torn-bag"}` loads `torn-bag.png`, and an uploaded name such as
`0123456789abcdef.jpg` loads that file. Exports never contain picture bytes or saved answers. Keep
images at the sizes the Workbench accepts (PNG or JPEG, 280–1568 pixels per side, at most 16 MiB). A
library call can choose another directory:

```python
decision = decide({"_image": "torn-bag"}, client, image_dir="photos")
```

```javascript
const decision = await decide({ _image: "torn-bag" }, client, "photos");
```

The gate replaces `_image` with `photo`, as Bulk does. Invalid names, missing files, and Box questions
without a picture fail before any request, and only sample names and saved picture filenames are
accepted, never an arbitrary path. Box answers appear under `answers` as `{"left": 0.1, "top": 0.2,
"right": 0.5, "bottom": 0.6}` or `null`; they never decide the route. The printed decision keeps the
original `_image` row, so Review can show the picture.

`POST /api/workbench/gate/export` takes `questions`, `gates`, `signal` (default `confidence`), and
`model` (default: the current model), or `dataset`, the ID of a dataset whose check to export, plus
an optional `answer_sets` object mapping question IDs to `{"cut": 0.2, "coverage": 0.9}` (cut from 0
to 1, coverage above 0 and below 1), which saved checks also accept and which affects candidates only.
It returns `python` and `javascript`.

### Label the rows a gate routed

A gate in your application sends some rows to review, where a person decides them. Those decisions are
labels, on the rows the gate finds hardest. **Review queue**, under a check's **More check actions**,
turns them into rows of the check's dataset, and measures how often the rows the gate automated were
right, which nothing else in the Workbench can tell you about your own traffic.

1. Route rows with the exported gate and keep what it prints:
   `python gate.py < rows.jsonl > decisions.jsonl`. Each line is a decision with its `row`.
2. Paste the lines, or choose the file, and pick how many automated rows to audit. **Read decisions**.
3. Label the rows in the queue. A row is ready once every gated question has a label.
4. **Add N labeled rows** appends the ready rows, with their labels, to the dataset. A row that still
   carries `"_test": true` stays in the queue, marked held out: only **Hold out test rows…** picks
   [test rows](#hold-out-test-rows).

The queue lists every row the gate sent to review, in file order, then the audit sample. Rows already
in the dataset are left out, a repeated row is listed once, and lines that are not a decision of this
check's gate, such as one without its `row`, are listed by line number and skipped.

| Row | Starts with | Why |
| --- | --- | --- |
| Sent to review | The gated answers that cleared their thresholds, as labels you can change. Its held questions, and the questions a broken rule reads, start empty and are marked | The gate was sure of the rest; the marked ones are what it could not settle |
| Audit | No labels, and the gate's answers hidden until every gated question has a label | A label chosen after reading the answer tends to agree with it, so the audit would measure agreement, not the gate |

Questions no gate reads start empty: the gate never judged them, so filling them in would save the
model's answers as your labels. A decision's `candidates` show as a shortlist beside the label selector,
though every answer stays selectable, a shortlist never fills a held question, and audit rows hide it.

The audit sample is drawn at random from the automated rows, so it stands for all of them. When
audited rows are added, the queue reports how many the gate got right, with a 95% interval, against
the check's accuracy target. Complete the whole sample first; a few audited rows give a wide interval.
**Audit by slice** splits the completed audits by an input field. Nothing from an audit is saved.

Exported gates add `provenance` to each decision, a fingerprint of the gate's configuration. Review
skips lines that do not match the check, saying why; if the check changed, export and route again.
Older files without it are **unverified**: their review rows start blank, and their automated rows
cannot be audited until routed again by the current gate.

**Queue rows** shows **Review only** or **Audit only** rows, **Labeling status** shows **Incomplete** or
**Ready** rows, and an input field and value narrow the queue to a slice. **Next incomplete row**, or
Ctrl/⌘+Enter in the queue (with Shift to go back), moves between unfinished rows. Filters change only
what is shown.

Under **Label in a spreadsheet**, **Download labeling CSV** exports the queue's inputs with a blank
`label:<question>` column per Choice, Noul, and Score question and no answers; **Import labeling CSV**
previews the filled-in file (keep `row_id` and `input` unchanged), and **Apply imported labels** fills
the queue without resampling the audit. Under **Save or restore this review**, **Download Review
session** saves unfinished labels and the audit sample, never answers; **Restore Review session**
brings them back with the same dataset, check, and decisions. Adding rows changes the dataset, so
download a session first.

Rows sent to review are the hard ones, so a dataset grown mostly from them automates a smaller share
than your traffic does; add audit rows too. **Add** fills the room under the 200-row limit and keeps
the rest queued. Nothing in the queue calls the model, so **Run check** asks the model again.

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/workbench/checks/decisions` | `id`, `text` (the decision lines), optional `audit` (0 to 200, default 0) and `seed` | `items`, each with its `line`, `kind` (`review` or `audit`), `row`, `route`, `held`, `rules`, `answers`, `labels` to start from, and `open` questions; the dataset's `questions` and the check's `gates`; `counts` (`decisions`, `review`, `auto`, `in_dataset`, `repeated`, `queued`, `audit`, `dropped`, `unverified`); `problems` by line; and `room` |
| `POST /api/workbench/checks/decisions/session/export` | `id`, original `text`, report's `seed`, `audit` (`audit_requested`), `context` (`session_context`), human-only `items` (`line`, `labels`) | Portable versioned session: dataset/source binding, seed, audit membership and human edits only |
| `POST /api/workbench/checks/decisions/session/import` | `id`, original `text`, `session` | Validated `report`, human `edits`, count-only summary; no writes or model calls |
| `POST /api/workbench/checks/decisions/add` | `id`, `items`, each with its `row`, `labels`, and, for the audit, `kind` and `answers` | `previous_revision`, updated `dataset` summary, `added`, `already` (rows the dataset had), and `audit` or `null` without audited rows. An audit includes `rows`, `correct`, `accuracy` with `accuracy_low` and `accuracy_high`, the `target` and whether it is met (`ok`), the `wrong` rows, and `by_slice` (each `field` and its `slices` with `value`, counts, accuracy and interval) |

### Compare two variants

**Compare** answers "did this change help?" A variant is a question set and a model. Variant A starts
as the sample questions and variant B as the same questions with one-word options and short
instructions (**Sample, terse**), so the first run shows how much the wording carries. Load the Build
questions into either side, edit the JSON, or type a model name such as `jev-preview` or a pinned
version such as `jev-1.14.0`; an empty model field uses the current model.

Both variants answer the same rows, shared with the Bulk tab with their `_expect` labels, one call per
row and variant, so 40 rows make 80 live calls. The report scores both only on rows both answered, so
a stopped run or failed call cannot tilt it. Only question IDs both variants ask, with the same type,
are compared. An agreement table lists, for every such question, how many rows got different answers,
with a 95% interval; it needs no labels, and **Show rows** lists the rows that differ.

For the question you pick, the report shows:

- each variant's model, rows answered, median latency, input tokens, and cost;
- each variant's accuracy with a 95% interval, calibration gap, and the share it automates at 90%,
  95%, and 99% accuracy, measured or at 95% confidence, scored as Calibrate scores;
- over labeled rows both answered: both right, only A right, only B right, both wrong, with the exact
  McNemar test of how likely a split that uneven is if neither variant were better. A small sample
  rarely shows a reliable difference;
- a chart of accuracy against the share automated, one line per variant, with a table view;
- every row where the variants answer differently, with each answer's confidence and the label;
- a cascade, described below.

Scoring reuses the answers, so changing the question or gate makes no calls. **Use A in Build** or
**Use B in Build** copies that variant's questions into Build. Pin model versions when you compare
wording, so an alias update cannot change one side.

**Compare by slice** groups the paired answers by an input field, as **By slice** does. **Label missing
disagreement inputs** opens blank label controls for disagreements that lack the selected question's
label; accepting replaces the Bulk rows with the Compare inputs, keeping existing labels.

| Endpoint | Request | Result |
| --- | --- | --- |
| `POST /api/workbench/compare/slices` | Answer `rows` with original inputs, optional `field`, `signal`, `first`, `bound` | Successful-pair scores by input value |
| `POST /api/workbench/compare/labeling` | Original `rows`, A's `questions`, disagreement `indices`, `qid` | Blank prelabel queue at original row positions |

#### Retry unanswered calls

After a partial run, the retry chooser lists each failed or skipped call by row and variant. Retry the
ones you choose, as in [Retry a partial run](#retry-a-partial-run): keep the original rows and variant
settings, and the retry asks the model version that answered earlier.

| Endpoint | Request | Result |
| --- | --- | --- |
| `POST /api/workbench/compare/retry` | Original `rows` and `variants` with each model set to the report's requested model, the prior `retry` receipt, and the original `field` if it differs from `text`. Optional `positions` selects a nonempty list of distinct, zero-based unanswered offsets into the original `calls` array. Omission retries every unanswered call. | Updated call outcomes and a fresh receipt if calls are still missing. Use the same body with `kind: "compare_retry"` at `/api/workbench/estimate` for an upper bound. |

#### Order check

A model can prefer the first or last of a Choice question's options instead of reading the row, and
Calibrate and Compare cannot see that while the options always come in one order. **Reverse A's
options**, on variant B, makes B a copy of A with each Choice question's options reversed; Score scales
keep their order, and options named by whole numbers cannot be reordered.

When B differs from A only in Choice option order, the agreement table becomes an order check: an
answer that changed there changed because of the order. **same place in the list** counts changed
answers that picked the same position in both lists, as a position-following answer would; it tells
position from option only for three or more options.

A robust question changes few answers or none. Changed rows are often ones where two options fit about
equally, and sharper option descriptions usually help more than a new order.

#### Order averaging

To correct for order, ask both orders and combine them in code. **Average A's orders**, on variant B,
makes B a copy of A that asks each row with the options as listed and reversed; the **Ask** menu on B
turns this on for any question set that has a Choice question with two or more options. For each such
Choice question, the two probability lists are averaged option by option: the top average is B's
answer, and confidence is recomputed with TypeSafe's Choice formula. Other questions keep the answer
from the call as listed.

Middle options keep their place when reversed, so averaging can reduce a position effect without ruling
one out. Where the orders disagree, confidence usually falls, so a threshold may send those rows to
review. The report adds how often each averaged question's orders disagreed.

B's averaged answers are scored like any other, at twice the tokens and cost per row; latency is the
slower call. `POST /api/workbench/compare` takes `"average_orders": true` on a variant.

#### Input check

A good answer should not move when a customer makes a typo, writes in lowercase, adds an unrelated line,
or another system lists a record's fields in another order. The **Rows** menu on variant B rewrites
every row B is sent, in code, before the call:

| Rows | What changes |
| --- | --- |
| with typos | Two neighboring letters swap inside some words of five or more lowercase letters, at least one per string that has such a word. Names, codes such as `A-2210`, and acronyms stay as they are. |
| in lowercase | Every string value is lowercased. Field names stay. |
| with an unrelated sentence added | One neutral sentence, such as "Sent from my phone.", is added to the end of the longest string. |
| with JSON fields shuffled | Every object lists its fields in another order. Values and list order stay. A text row has one field, so it does not change. |

Only B's calls get the rewrite, and it repeats on every run. Use **Copy A** first: when only the rows
differ, the agreement table becomes an input check, leaving out rows the rewrite did not change, such
as a text row under **with JSON fields shuffled**. Differing rows show what B was sent.

A few changed answers are normal on close rows; run B as a plain copy of A to see that baseline. Many
more under a rewrite mean the question leans on surface features, and clearer wording usually helps.
`POST /api/workbench/compare` takes `"perturb"` on a variant: `typos`, `lowercase`, `distractor`, or
`shuffle`.

#### Cascade

A cascade asks one variant first and the other only when the first is below a threshold on the selected
gate, often a cheaper or faster variant first. Choose **A first, then B** or **B first, then A**. Both
variants already answered every scored row, so the cascade is read from those answers without calls.
For the chosen threshold, a table compares the first variant alone, the cascade, and the second alone:
accuracy, rows escalated, cost per 1,000 rows (the first call on every row, the second on escalated
ones), and mean latency (both calls added). Each call asks all of its variant's questions.

The shortcuts set the lowest threshold that matches the second variant's accuracy, and the most accurate
one; a cascade can beat both when each is right where the other is unsure. A chart plots accuracy
against the share escalated, and the Python under it implements the cascade. Confirm a cascade on more
labeled rows before using it.

### Export a request

Export writes Python or JavaScript with the official SDKs, or curl, locally and without a model call.
The code reads `TYPESAFE_API_KEY` in its own environment and never contains your configured key. It
calls the provider directly, without Jev Lab's spending guards or business policies, so review it
before running it. Pictures load from files named in the snippet (a sample such as `torn-bag.png` from
`static/img/samples/`, or the picture's reference), so save them beside it first; the SDK snippets pass
them as `assets`, and curl sends one multipart file part per picture. On a phone, long lines wrap on
screen; **Copy** still copies the code exactly as written.

### Keep requests and inputs safe while iterating

These tools use local data only: none calls the model or saves a dataset.

Under the state in Build, open **Drafts and state tools**. **Download Build draft** saves the unrun
request (state, ordered questions, and pictures, no answers or API settings). **Restore Build draft**
previews a draft and replaces the editor only when you accept. Editing a request, even while it runs,
marks earlier answers outdated, so rerun before saving them as a test.

**Check Bulk inputs** builds every Bulk row's state as the paid run would and reports missing
backticked paths and pictures by row number. Bulk runs it before spending and asks before going on
with findings; a missing picture stops the run before any call.

**Repair dataset labels** lists invalid and conflicting Choice, Noul, and Score tuning labels with their
inputs. Choose replacements, **Preview label repairs** for the counts, and **Apply previewed edits to
rows** to update the rows box. **Preview duplicate cleanup** previews removing all but the first copy
of each identical input with identical labels. Both skip held-out rows. Missing labels belong to
[pre-run labeling](#label-missing-tuning-rows-before-bulk). **Save rows and labels** stays a separate
step.

<a id="thirty-editor-and-catalog-improvements"></a>

#### Editor, suite, and catalog controls

In Build, **Question tools** collapses or expands the shown questions together, moves them to either
end, and copies or downloads them. From six questions on it also searches them by ID, instructions, and
criteria and filters them by type. While a filter hides questions, the page says how many are shown.
Runs and exports always send the full request. A question's own **More** moves it to either end or
copies its request JSON. **Format JSON**, and **Compact JSON** under **Drafts and state tools**, keep
values and reject duplicate keys.

In Tests, **Filters and sorting** also covers expectations, pictures, and selection. **Selection and
export** deselects or inverts the visible tests, and its **Download selected metadata JSON** exports
metadata for the whole selection, hidden tests included.

| Endpoint | Request | Result |
| --- | --- | --- |
| `POST /api/workbench/draft/validate` | `state`, `questions`, `images` | Validated question/picture counts; no writes |
| `POST /api/workbench/preflight` | `rows`, `questions` | Row/path/picture findings and `advisory` input notes, with no label values |
| `POST /api/workbench/dataset-edits/prepare` | `rows`, optional `questions` | Eligible tuning repairs, cleanup positions, snapshot `context` |
| `POST /api/workbench/dataset-edits/preview` | Same source, `context`, `action` (`repair` or `deduplicate`), `items` (index/labels) | Counts/positions and preview `token` |
| `POST /api/workbench/dataset-edits/apply` | Same preview request plus `token` | Edited rows for the browser, never saved |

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

The [changelog](../CHANGELOG.md) records the editor, suite, catalog, and example-gallery changes.
