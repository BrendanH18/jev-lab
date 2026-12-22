# Contributing to Jev Lab

Documentation fixes, reproducible bug reports, tests, and focused improvements are welcome.
For a substantial feature or new dependency, open an issue explaining the use case first so the
implementation can be discussed. Please follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Set up a development checkout

These examples use [Socket Firewall](https://docs.socket.dev/docs/socket-firewall-free) (`sfw`)
for package installs, as CI and Boat do. Fork the repository, clone your fork, and create a branch for
your change:

```sh
git clone https://github.com/YOUR-USERNAME/jev-lab.git
cd jev-lab
git switch -c describe-your-change
sfw uv sync --locked
uv run --locked server.py
```

Use Python 3.10+ and [uv](https://docs.astral.sh/uv/getting-started/installation/). Open
<http://127.0.0.1:8321>. Browsing the interface and running offline tests require no API key;
model-backed interactions require a TypeSafe key and spend credits.

The frontend is served directly from `static/`. Edit HTML, CSS, or JavaScript and reload the
browser. Restart the server after Python changes. There is no asset build step or automatic reload.

Read the [architecture guide](docs/architecture.md) to locate the relevant module and the
[Workbench guide](docs/workbench.md) for question and expectation formats.

## Verify your change

Run the same offline test command used in CI:

```sh
uv run --locked python -m unittest discover -v tests
```

The tests use fake model answers, an in-memory SDK transport, and a temporary loopback HTTP
server. They make no external API calls. For a focused run, use unittest discovery with a pattern:

```sh
uv run --locked python -m unittest discover -v tests -p 'test_security.py'
```

Run the same lint and format checks CI runs. Ruff (Python) is a uv dev dependency and Biome
(JavaScript) an npm dev dependency; neither is imported by the app:

```sh
sfw npm ci                                                           # once: install Biome
uv run --locked ruff check && uv run --locked ruff format --check
npm run lint
```

To apply formatting and safe fixes, run `uv run --locked ruff format && npm run format`.

For JavaScript edits, Node.js 22 is used in CI to check module syntax and to run the tests for the
browser modules that need no DOM. Run the tests through uv so Python subprocesses use the locked SDK:

```sh
for file in $(find static/js -name '*.js' | sort); do
  node --input-type=module --check < "$file" || exit 1
done
uv run --locked node --test tests/js/*.test.mjs
```

The browser tests in `tests/browser/` drive the real pages in headless Chromium with Playwright, an npm dev
dependency. `tests/browser/serve.py` starts the app on loopback with a temporary data directory and a fake key,
and every model call goes to a stub on loopback, so they need no key and make no paid call:

```sh
sfw uv sync --locked && sfw npm ci && sfw npx playwright install --with-deps --only-shell chromium   # once
node_modules/.bin/playwright test
```

CI runs the browser suite in four parallel jobs. Playwright assigns whole files to jobs so tests that
share a server stay together. Each job runs up to three files at once. To reproduce **Browser tests (2/4)**,
run `node_modules/.bin/playwright test --workers=3 --shard=2/4`. Omit `--shard` to run all files.
The standard Ubuntu runner already has the system libraries for headless Chromium. A fresh Linux
machine needs the `--with-deps` install above.

The Python matrix, browser shards and a single job for lint, JavaScript tests and sample pictures
run in parallel. **All tests passed** requires all three to succeed. If it fails, look at the
individual job logs for the failing command.

### Checks on Boat

The maintainer's agents run these checks on [Boat](https://docs.boat.dev) sandboxes rather than on their
own machines, in one sandbox per worktree created from the `jev-lab-warm` snapshot and reused by later runs.
CI is the gate: it runs the full suite once on the pushed commit, and `main` requires its **All tests passed**
check. While working, agents run only the tests that cover their change and lint for the areas they touched,
then push and let CI run everything. When a CI job fails, they reproduce that job or its failing test on Boat,
fix it and push again:

```sh
scripts/boat-check.sh -- 'PYTHONPATH=tests uv run --locked python -m unittest tests.test_gate && npm run --silent lint'
scripts/boat-check.sh                    # full check, to reproduce CI failures; exits nonzero if any failed
scripts/boat-check.sh --done             # delete the worktree's sandbox when the work ends
scripts/boat-check.sh --save             # full check, then refresh the jev-lab-warm snapshot
```

The full check runs the jobs of CI's `test.yml` (Ruff, Biome, JavaScript syntax and tests, the locked-SDK
suite on the one Python version the check prints, the browser tests and the sample pictures). CI also runs
the locked-SDK suite on every supported Python version. The sandbox carries no credentials and is stopped as soon as each check ends,
since a stopped sandbox costs nothing and a check within 10 minutes usually takes its machine back without a
new start. It never runs a live model call: live runs get a separate sandbox (see `AGENTS.md`). `--help` lists
the options.

For interface changes, also inspect the affected pages in a browser at desktop and narrow widths.
Check keyboard navigation, empty and error states, and the request inspector where relevant.
Syntax checks do not replace browser testing.

### Maintaining offline tools

Keep the command palette, Build checkpoints, Policy rule effects, Review input comparisons and Toolbox
calculations local to the browser session. Keep advisory question, dataset and preflight checks offline.
Use independent reference values when changing a calculation and check that the affected browser flow
makes no model calls.

### Changes to model questions and policies

Offline tests verify composition and policy logic; they cannot establish the quality of a model's
judgments. If you have API access, evaluate affected scenarios in the app or run:

```sh
uv run --locked scripts/validate.py --strict --out report.json
```

This makes paid requests. Set a specific `TYPESAFE_DEFAULT_MODEL` for comparisons and include the
model name, observed behavior, and relevant results in your PR. Strict mode exits nonzero on
missed expectations or incomplete scenarios and waits when it reaches the local rate limit.
If you cannot run live evaluation, state that in your PR. Documentation and offline fixes
do not require a key.

### Changes to dependencies

Keep the application small: Python standard library, vanilla JavaScript, and the official TypeSafe
SDK. Explain why an added dependency is needed. Update `pyproject.toml` and regenerate `uv.lock`
with `sfw uv lock`, then verify with `sfw uv sync --locked` and the offline suite. Commit both files when
the dependency specification changes. CI checks the lockfile on Python 3.10–3.14 and audits `uv.lock` for known
vulnerabilities (`uv audit --frozen --preview-features audit-command`).

## Implementation guidelines

- Keep calculations, dates, lookups, authorization rules, and simulation side effects in code.
  Ask Jev for narrow judgments and compose the answers explicitly.
- Model results shown in the application must come from live calls. Fake answers belong in tests.
- Add a focused regression test for behavior fixes; avoid external API calls in CI.
- Never commit keys, private messages, customer data, or unreviewed model traces.
- Use fictional people and businesses in fixtures. Use reserved `.example` domains or
  `example.com` addresses for sample contacts.
- Sample pictures are drawn by `scripts/draw_samples.py`; CI redraws them and fails if the committed
  PNGs differ. Do not commit third-party photos; add a scene to the script and regenerate instead.
- Review saved Workbench JSON before committing it: `data/workbench/` is intentionally tracked.
- Preserve local-server request checks and keep scripts compatible with the documented runtime.
- Match existing formatting. `.editorconfig` records indentation and newline conventions.

## Open a pull request

Keep each PR focused and explain the problem, the resulting behavior, and how you verified it.
Include screenshots for visible interface changes and reference any related issue. Update docs
when commands, limits, configuration, or user-facing behavior change.

The PR template prompts for this information. Maintainers review changes and CI results before
merging. No particular commit-message format is required.

For a vulnerability, follow [SECURITY.md](SECURITY.md) instead of opening a public bug report with
exploit details.
