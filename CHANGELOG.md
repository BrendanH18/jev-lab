# Changelog

## Unreleased

- Runs of more than 100 calls finish 3 to 7 times sooner when TypeSafe answers quickly. With answers after 250 ms, 120
  rows in Bulk take 1.2 s instead of 3.9 s and 200 rows 1.4 s instead of 6.5 s. 400 calls in Compare, **Try a new
  version** or **Compare new rows** take 1.9 s instead of 12.9 s. Smaller runs gain less: 60 saved tests take 0.8 s
  instead of 2.1 s and 40 rows 0.8 s instead of 1.3 s. Runs of more than 120 calls need a higher `JEV_LAB_RPM`, as
  before.
  - A run starts with 8 calls at a time (16 in Shield), as before, and widens to as many as 90 while answers take about
    as long as the first ones did. It narrows again when they take longer or fail, so a slow service or upload rarely
    costs answers. If TypeSafe goes silent during a run, all calls in flight can time out, up to 90 instead of 8. The
    retry in Bulk and Compare asks for them again.
  - A single call or a small run beside a large one can wait longer than before when TypeSafe slows down, up to two
    minutes.
  - When TypeSafe is too busy, a run of more than 8 calls slows down and sends the refused calls again, until nothing
    has been answered for 75 seconds or 5 minutes have passed. Before, those rows failed within seconds.
  - A run whose budget is held by calls still in flight waits for them to settle. Before, it stopped, though most calls
    cost less than what is held for them.
  - **Try a new version** asks both versions together. When a run stops early, both have answers for about the same
    rows. Before, the new version had none.
- Labeling and changing views in Bulk with 200 rows no longer freezes the page. The next frame after a label in Review
  or **Label missing rows** comes in 35 to 100 ms instead of 320 to 540 ms. Filtering Review takes 20 to 45 ms instead
  of 350 to 500 ms, and switching Basic and Advanced 30 to 55 ms instead of 260 to 520 ms. Redraws keep focus and scroll
  position in more places.
- On phones, long question names and wide pickers in labeling queues, Datasets and **Answer sets** wrap or shrink to fit
  instead of making the page scroll sideways.
- Ctrl-C ends the server at once. Before, it waited up to 30 seconds or longer for calls in flight.
- The **Compare new rows** form names the model typed in **Model to ask** as you type it.
- On 200 rows with 10 questions, **Check each gate** is 5 to 12 times faster, **Check on unseen rows** 3 to 6 times,
  and Tune, Calibrate and scoring a new version 2 to 4 times. Millions of random and exhaustive comparisons with the
  code before found the same results.
- A refused API key shows its error. When TypeSafe refused the key, Claims, Dispatch, Autopilot, Find, Play, Counter
  and Reviews stopped their spinner and said nothing. A stopped server shows "Could not reach Jev Lab. Check that it is
  running and try again." instead of the browser's "Failed to fetch". Find runs a search again when a new key connects
  after TypeSafe refused the old one with 403, as it already did after 401, instead of reporting the old key's failure.
- Escape gives keyboard focus back after a dialog: to the **Demos** button when the command palette or keyboard
  shortcuts opened from the Demos menu, and to a demo's button when pressing it with no key connected opened the key
  dialog. Before, focus went to the top of the page.
- Find draws the document line its top result points at in normal text. It was grey, like a secondary line.
- On phones, Bulk keeps **Run** and its spend preview at the foot of the window, as Build does, so Run is in reach
  without scrolling past the rows. The page, a focused control and toasts stay clear of the bar however many lines the
  preview takes. Generated code wraps below 720 px instead of scrolling sideways, and Copy and Download still give it
  exactly. Dispatch's function call wraps between arguments. A button that quotes a long dataset name, such as **Add N
  labeled rows**, stays inside its panel.
- **Copy** sits above generated code at every width. Laid over the code, it hid the end of the first line.
- Bulk's **Choose retry rows** comes before the retry button, so its rows hold still as you tick them. The spend
  preview and note above it change length with the selection and moved the rows by up to 44 px, sometimes under the
  pointer.
- Review's queue shows a Box answer from your gate as JSON. It read `[object Object]`.
- In Build, a Score level's **Duplicate** copies the level as typed. It copied the text from before your typing. A
  question's or option's **More** no longer closes by itself when the page redraws right after you open it.
- Review never adds a row still marked as a held-out test row, as drift labeling already refuses to. Such a row stays in
  the queue marked **held out · not added**, and **Add N labeled rows** adds the other ready rows. It used to save the
  row as a held-out row with no split history, after which **Download ZIP** failed for that dataset.
- Malformed requests get a 400 that names the field, before any model call. They got a server error, sometimes after
  the paid call:
  - a Shield or Autopilot message that isn't an object, or whose sender, subject or body isn't text (`null` included);
  - a Hello or Dispatch command that isn't text;
  - a malformed Dispatch clarification, which could also store a number as a meeting's day and break every later
    Dispatch command until a reset;
  - saved-test fields of the wrong type, and an unsaved test of `false`, `0`, `""`, `[]` or `{}`, which ran every saved
    test instead;
  - JSON integers too large for a float (over 308 digits) in Shield weights and policy, Policy gates, Prune targets,
    review and mistake prices, check and slice targets, answer-set cuts, Dispatch arguments, and the answers Shield
    rescores and Claims decides from.

  A Claims policy value or a Compare call's cost or latency that large counts as missing. Shield's rescore checks
  weights and policy as a Shield check does: a `NaN` weight gave a `NaN` risk.
- A test sends wrong-typed values to every POST route and fails on any server error, or on a model call followed by an
  error. The layout test checks every page, Workbench panel and main dialog at 390 px for sideways scrolling and for
  controls spilling out of their panel.
- About 290,000 random and extreme cases compared the Workbench calculations with the code before the redesign and
  with brute-force searches. They found no wrong answers. Tune's greedy path and the three-question cost search now
  have tests worked out by hand and with exact sums.
- Biome reports no warnings. Python names and JavaScript exports that nothing used after the redesign are gone, and
  the architecture, design and contributing guides match the code again. No feature or page changed.

- Every page has a new, plainer design: neutral light and dark themes, one main button per view, no text under 12px and
  one set of sizes and spacing, described in `docs/design.md`.
- In the Workbench, the main task comes first. Bulk has its questions, estimate and **Run** beside the rows, with
  **Datasets** below. Build keeps **Run** in reach on a phone. Tests starts with the list, or with a way to Build when
  there are none. Compare starts with **Run** and its estimate. Less used controls moved under **More**, **More dataset
  actions**, **More check actions** and similar headings, and stay open while you work.
- Claims shows the chosen photo in the middle of the page, where the result marks the damage, so **Check claim** is on
  screen without scrolling.
- Find shows long questions in full. Shield, Find, Autopilot and Dispatch give keyboard focus back after a run, and
  holding Enter in Dispatch no longer runs the next action. Counter's chart marks each line with its own shape.
- The home and demo pages load about half as much JavaScript, and the Workbench about a fifth less. Settings, the
  command palette, the request inspector and photo tools load the first time you open them.
- The local server is stricter. Every `/api/` request needs the session token, reads included: another local page could
  make the server list models with your key. The Content Security Policy blocks inline styles and HTML built from text.
  Connections have time limits and a maximum number, and unexpected errors show their details only in the terminal.
- **Forget key** stops using the key even when `.env` is a link to a file the app will not edit. A new key is checked
  before any other call uses it: a bad key entered during a Bulk run used to stop that run. `JEV_LAB_BUDGET_USD=nan` no
  longer turns the budget off.
- Comparing model versions works for a check with a 100% accuracy target. It failed after making the paid calls.
- Loading a dataset copy right after moving a Policy or Calibrate slider no longer logs an error in the console.
- A checkout is about 30% smaller. Screenshots are lossless WebP files with the same pixels, an unused 1 MB icon is gone,
  and repeated controls and test set-up share one copy. No feature, page or command changed.
- Pages open and respond much faster. Every response on a reused connection waited about 40 ms for an acknowledgement;
  it is now sent at once. Pages arrive with their top bar and connection status, so nothing jumps while scripts load,
  and browsers keep scripts and styles until a file changes. Status requests no longer start git processes each time.
- Workbench calculations on large datasets are much faster, with the same results. With 200 rows and ten gated
  questions, Tune takes about 10 ms instead of 130 to 490, Prune 45 to 80 ms instead of 0.9 to 3 seconds, and the
  unseen-rows check 25 to 90 ms instead of 0.7 to 4 seconds. Dataset health, label drafts and Bulk preflight are 9 to
  75 times faster with 20 questions. Cheapest thresholds now add prices exactly: very large prices with many decimals
  could end on a higher threshold than needed, or miss a cheaper gate, because of rounding.
- The top bar has a **Demos** menu that describes each demo, with Workbench beside it, and stays on one line on a phone.
  The spend figure's tooltip has the live call count. Workbench's Basic and Advanced switch moved beside the title.
- The interface is plainer: no background grid, blur, panel shadows or smooth scrolling, shorter page introductions,
  and transitions of 0.15 s or less. Autopilot no longer pauses between emails when it runs the inbox.
- The arrow keys in the command palette keep the highlighted command in view.
- Exported gate scripts (`gate.py` and `gate.mjs`) stop at a line that holds `_expect` or `_test` but isn't one JSON
  object, such as a row of a JSON array with its trailing comma, and name the line before anything reaches the model.
  Bulk already refuses such a line. The scripts sent it as text, labels and test marker included.
- An exported Python gate reads its rows as UTF-8 whatever the system locale. On Windows, `python gate.py < rows.jsonl`
  sent accented text garbled, and a labeled first row that started with a byte order mark went to the model as text
  with its labels. Re-export existing gates to pick up both fixes.
- In **Compare new rows**, **Worth labeling** rows, **Label new traffic** cards and `scripts/check.py --drift` number
  each row as pasted. When test rows were left out, they counted only the rows sent, so "new row 1" could mean row 4.
- In Bulk, **Choose retry rows** no longer closes by itself, and clicks on the retry controls are no longer lost, when
  the page refreshes its status in the background. Every request refreshes the status a moment later, and each refresh
  rebuilt the retry controls, so a click at that moment did nothing or closed the chooser again.
- Shield refuses signal weights or policy values that aren't numbers with a 400 naming the field, before any model
  call. Before, the call was paid for and then failed with a server error, or a `true` or `NaN` value was scored.
- Claims refuses a policy that isn't an object with a 400 before checking a claim, instead of a server error after
  the paid call.
- A quoted `.env` value may be followed by a comment, as in `TYPESAFE_API_KEY="…" # work account`, and a tab before
  `#` starts a comment. Before, the key kept its quotes and failed with 401.
- The server answers a session token with non-ASCII characters with 403, and a deeply nested request body with 400.
  Before, the first dropped the connection and the second returned a server error.
- Play's 20th answer reads "No. That was your last question." and shows its yes or no colour. It read "No That was
  your last question." and was coloured "maybe".

- Dispatch and Autopilot read "2:30 p.m.", "10.30am" and "1.30pm" as 14:30, 10:30 and 13:30. Before, they offered
  02:30, 06:00 and 18:00 as the written time, and "13pm" as 13:00.
- In Claims, the **Ask for another photo below P** cut can no longer sit above **Damage visible at P ≥**: moving one
  slider past the other moves both, as Reviews does for P1 and P2. Crossed cuts approved a claim while hiding its
  damage box as "no damage".
- Bulk's **Download CSV** has a `label:<question>` column for every question, blank where unlabeled. Importing that
  file again used to read a question's answer column as its labels when no row had a label for it yet.
- A one-column CSV keeps each row whole. Before, Import CSV cut a row such as `I was charged twice, please refund`
  at its first comma without saying so.
- A rows-box line that holds `_expect` or `_test` but isn't valid JSON, such as a row of a JSON array with a
  trailing comma, is refused before any call. As a text row, its labels and test marker reached the model.
- A saved check's mistakes and an upgrade's changed rows give the row number Bulk shows once the dataset is
  loaded. With a test split, they counted only the rows the check sends.
- Compare's cascade code for a Box question reads `first.boxes[...]` and gates on its confidence. It read
  `first.scores[...]`, which fails for a Box.

- Dataset delete, history restore and bundle replacement are now tested to refuse a revision another
  tab has replaced, with the check made under the dataset update lock and the file and its history
  left unchanged. CSV import and picture upload are tested never to touch a saved dataset.
- The API key & safety dialog moved from `static/js/common.js` into `static/js/settings.js`, with no
  change in behaviour. `common.js` drops from 1,159 to 821 lines.
- The Workbench guide is shorter (1,733 to 1,519 lines). It drops implementation detail that the
  Workbench invariants already cover, explains `scripts/check.py` exit statuses once, and gives
  running a saved check its own section.
- The targeted test commands in `AGENTS.md` and `CONTRIBUTING.md` put `tests/` on `PYTHONPATH`, so
  modules that import `tests/helpers.py` run on their own.

- Keyboard focus survives a redraw. When a panel redraws around a control you were using, such as
  Build's question type, Collapse and Move buttons, a Review queue label or a Policy gate, that control
  gets focus back, caret included, even after its card moves. If the control is gone, disabled or could
  be mistaken for another row's (Remove level 0, Label is right), focus stays in the panel instead of
  jumping to the top of the page, so a second Enter never acts on the wrong row. Focus returns to the
  control at a later redraw if it comes back.
- Hints, table headers, empty states, captions, info and warning badges, JSON keys and literals now
  meet WCAG AA contrast (4.5:1) on every panel in both themes. A test checks every text color against
  every background, badge tints included.
- Toasts no longer pile up. Repeating the same message restarts the toast already shown, and at most
  three show at once, with the oldest notice leaving before any error. On narrow screens they span the
  width above the home indicator.
- Saving labeling guidelines from an older tab no longer overwrites guidelines or questions saved
  since in another tab. The save is refused and your draft stays. **Load guidelines** shows the saved
  version. It keeps your draft when the saved guidelines and questions are unchanged and asks before
  replacing it otherwise.
- **Save settled labels** in Label agreement no longer overwrites labels changed after **Compare**.
  Your settlement choices are kept and come back with the next Compare, next to the current saved labels.
- The Toolbox Wilson interval shows a lower bound of exactly 0 when no successes were seen, where it
  sometimes showed a rounding residue such as 1.388e-17.
- Every interval, sample size and test statistic that the Workbench and Toolbox show is now tested
  against published reference values (Newcombe 1998, classic Fisher exact examples), worked closed
  forms or exhaustive exact search.
- Workbench and exported Python gates recognize JSON rows that start with a UTF-8 byte order mark.
  This keeps human labels and test flags out of model inputs. Re-export existing Python gates to
  pick up the fix.
- Bulk keeps label corrections if you cancel the spend prompt or edit a label during a rerun.
  A change during the preview stops the run before it spends anything.
- Workbench checks the saved dataset before creating, scoring or removing a test split. A stale
  tab can no longer erase a newer split or record a score against it. A late score stays with
  the dataset and run it measured.
- Workbench now keeps each **Open in Workbench** request with its own tab, even when tabs load
  out of order. An older tab can no longer overwrite or delete a newer saved test, reopen it with
  mismatched pictures or run a changed selection. If a save conflicts, your edits stay in Build.
- An older Workbench tab can no longer overwrite or remove a newer check or delete an updated
  dataset. Your edits stay in the tab. Select **Load** to review the current dataset before retrying.
  For a model upgrade, compare again if the dataset or check changed after the comparison.
- Connecting an API key in Find leaves unsubmitted edits alone. Only an unchanged search that
  failed authentication retries. A successful search runs once.
- After an Autopilot reset, an older tab refreshes the inbox before you can process another email
  or approve or dismiss a proposal from the new run.
- If a Play reply gets lost, asking a different question restores the recorded turn and keeps
  your new question ready to send. Recovery costs no extra Jev call.
- Browser specs now follow the guide through **Rules**, Bulk picture rows and pictures in exported
  gates, **Check Bulk inputs**, **Repair dataset labels** and **Preview duplicate cleanup**, the spend
  preview above the budget left and Compare's cascade in both directions. They found three bugs, now
  fixed. The Rules button read **Check again** before any check, and neither it nor the "Edited since
  the last check" note followed typing. An input-check report and a label-repair or cleanup preview
  stayed on screen after the rows changed, with an **Apply previewed edits to rows** button that did
  nothing. A Bulk spend preview kept the earlier model's figures after the Model menu changed it.
- The guide now says that a rule edit applies once it is checked, that a missing picture stops a Bulk
  run while missing paths are advice, that Bulk counts test rows in its spend preview while Compare
  and saved-check runs leave them out, that saved-dataset and saved-test runs do not start without
  their preview, that uploaded pictures are stored as JPEG, and when the cascade's first shortcut is off.
- Browser specs now follow the guide through Compare's order check, order averaging, input check,
  **Compare by slice** and **Label missing disagreement inputs**; slice targets in **Save as a check**
  and **Check on unseen rows** in Calibrate and Policy; and **Check questions** and **Export code**. The
  guide now says an edit closes the question checks, so you press **Check questions** again, and that
  averaging both orders needs a Choice question with two or more options.
- Third pruning pass. Removed controls that duplicated one that stays: Build's **Copy shown questions
  JSON**, **Download shown outline**, **Copy shown instructions** and **Download shown Markdown**, a
  question's **Download question JSON**, Choice option and Score level first and last buttons, a
  checkpoint's **Compare with now**, an example's **Copy authored request**, the pinned example
  exports, the Tests **Replace selection with visible** and status-based **Select …** buttons, and the
  page tools' **Copy** for the guide checklist and workspace summary. Use the remaining copy, download,
  move and compare controls, or the Tests status filter with **Select visible**.
- Browser specs now follow the guide through calibration, recalibration and cost thresholds, the
  multi-question Policy gate and **Check each gate**, accuracy by slice, dataset health, labeling
  missing rows before Bulk, labeling guidelines and label agreement. The guide now says Calibrate
  needs **Advanced**, names **Add a priced mistake**, and says which agreement figures carry an interval.
- Second pruning pass. Removed Build's Choice option sort and reverse buttons and the Score
  **Reverse levels…** button, since the per-option move buttons cover reordering. Removed dataset
  catalog pins (Pin, the pin filter, **Pinned first**, shown-set pin actions and pinned exports).
  No documented workflow or browser spec used them. Search, filters, sorts and the shown catalog
  CSV, JSON and ID exports are unchanged.
- Documented `scripts/check.py --format json|github` as the way to graduate an exported gate into your own CI,
  with a worked example from synthetic `.example` rows to a passing check and a browser test that runs it.
- Browser specs now follow the Workbench guide for answer sets, labeling gate-routed rows, CSV import
  and pinning a check's model version. A Node test fails when a bold UI label in the guide no longer
  exists in the app. The guide names the real controls where they had drifted and is shorter
  (2,058 to 1,698 lines), linking to the Workbench invariants instead of restating them.

## 0.3.0

- Retired the Lab extension layer. Build checkpoints, Policy rule effects, Review input comparisons,
  Toolbox calculators and the command palette now live with the workflows that use them.
  Question checks, dataset health and Bulk preflight now report their extra findings under `advisory`.
- Added aggregate JSON and GitHub Actions output for saved Workbench checks.
- Strict live validation checks listed Jev names and verifies the model version each response reports.
  It now fails on a wrong answer in any demo, the sample Bulk tickets or the Reviews walkthrough rows.
- Dispatch asks what you meant when a vague command might still want an action.
- Workbench loads panel tools on demand and keeps its keyboard shortcuts ready at startup.
- Split Calibrate, Policy, Checks, Tests, and Bulk responsibilities so Workbench modules stay
  under 1,200 lines.
- Enabled HTTP/1.1 connection reuse and conditional requests for static assets. HTML and API
  responses keep their no-store policy.
- Added a guided Reviews-to-Workbench walkthrough with labeled sample rows, a Policy gate export,
  and a repeatable check from the terminal. See the [Workbench tutorial](docs/workbench.md#route-reviews-by-topic).
- Added Basic and Advanced Workbench views. Basic surfaces the Build, Bulk, Policy, gate export,
  and saved-check workflow.
- Removed duplicate dataset filter reset and saved-test metadata export controls.
- Refreshed the README screenshots and added the narrow Workbench view.
- Consolidated the historical Workbench improvement notes into this changelog. The [Workbench
  reference](docs/workbench.md#reference) describes how to use the current tools.

## 2026-11-21 to 2026-11-23

- Split the Workbench Build, Datasets, and Compare modules along their workflow boundaries.
- Added Chromium coverage for Reviews handoffs, Bulk retry recovery, dataset history and Review
  session restoration, and changes to a Compare retry selection.
- Fixed stratified audit sizing, sample sizes, and confidence interval calculations. Reduced the Lab
  collection to tools that support documented workflows.
- Made the official SDK the only client, added strict mode to live scenario validation, and removed
  external fonts.

## 2026-11-08 to 2026-11-12

The Workbench added local tools for authoring requests, inspecting saved tests and datasets, and
finding example requests. The original inventories are available in the corresponding changes.

- **Build** gained scoped question filtering and navigation, safe rename and insertion, grouped
  duplication and reordering, and Choice and Score criterion editing. It added authored-content
  handoffs in JSON, Markdown, and plain text and metadata-only question outlines. Content diagnostics
  identify missing or repeated fields and whitespace issues. Cleanup previews changes, checks the
  full request before applying, and offers Undo while the editor still matches. Filters keep the
  whole question set available to Run and export. Reordering Choice options keeps descriptions
  paired with their keys, while reordering Score levels can change their numeric meaning.
- **Tests** gained filters and sorting by saved request metadata, expectation coverage, and results
  from the current session. Selection shortcuts can add visible tests, select tests by current
  status, preview pasted IDs, and undo a selection change. Hidden selections survive filters, and
  paid runs keep explicit selections and spend previews. Metadata and schema exports identify
  requests and question structure while omitting expectation values, request content, and answers.
- **Datasets** gained scoped searches, count and share bounds, workflow presets, and session pins.
  The catalog shows labeling progress by tuning and held-out split, and filters can be cleared or
  undone without losing mounted queues. A row with any label counts as labeled. Use dataset health
  to check label validity and completeness. Catalog downloads contain summary metadata.
- **Examples** gained scoped search and filters over types, size, labels, and pictures, compact cards,
  and session pins. Preview and share authored requests without loading them into Build. Authored
  handoffs contain state, ordered questions, and picture references. Metadata exports contain IDs,
  titles, types, counts, and input shapes.
- **Compare** added slice reports for the current run and a labeling handoff for disagreements.
  The handoff preserves original row positions, existing labels, pictures, and held-out markers.
  Applying labels and saving the resulting rows are separate actions.

See the historical mobile screenshots for [Build](docs/screenshots/workbench-next100-mobile.webp)
and the [dataset catalog](docs/screenshots/workbench-next100-catalog-mobile.webp).

See the original changes in [#73](https://github.com/BrendanH18/jev-lab/pull/73),
[#74](https://github.com/BrendanH18/jev-lab/pull/74),
[#75](https://github.com/BrendanH18/jev-lab/pull/75),
[#76](https://github.com/BrendanH18/jev-lab/pull/76),
[#77](https://github.com/BrendanH18/jev-lab/pull/77),
[#78](https://github.com/BrendanH18/jev-lab/pull/78),
[#79](https://github.com/BrendanH18/jev-lab/pull/79), and
[#80](https://github.com/BrendanH18/jev-lab/pull/80).
