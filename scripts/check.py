#!/usr/bin/env python3
"""Run the checks saved in Workbench datasets against the live model, and fail when one misses its targets.

    uv run scripts/check.py                    # every dataset in data/workbench/datasets/ that holds a check
    uv run scripts/check.py support-tickets    # only these datasets, by id
    uv run scripts/check.py --model jev-1.14.0 # ask another model than the checks name
    uv run scripts/check.py --list             # show the checks, and any that ask a moving alias; no model calls
    uv run scripts/check.py support-tickets --drift new.jsonl  # do these unlabeled rows still look like the dataset?
    uv run scripts/check.py --upgrade-to jev-1.15.0  # can each check move to this version, and with which thresholds?
    uv run scripts/check.py support-tickets --estimate  # calls and an upper bound on their cost; no model calls
    uv run scripts/check.py support-tickets --format github  # GitHub Actions annotations

A check (jev/checks.py) gates some of a dataset's questions at fixed thresholds and names two targets: the
accuracy the automated rows must reach and the share of labeled rows that must be automated. An ordinary
rerun sends each dataset's tuning rows to the model again, making one paid API call per row.

Exit status: 0 when every check passed, 1 when any failed, 2 when a check could not be judged (no key,
budget or rate limit reached, rows without answers, no labeled rows) or no check was found.
An interrupted JSON or GitHub check run emits its partial summary and exits 130.
If the detailed report cannot be written, the run still prints its summary and exits 2.

--format json prints one aggregate report and --format github prints GitHub Actions annotations. These formats
are for ordinary check reruns and omit row inputs, model answers and human labels. --out is a detailed export.

--drift FILE (jev/drift.py) runs one check's dataset and the rows in FILE, one per line as in the Workbench's Bulk
box, and compares them through the check's gate: the share automated, each question's answers and confidence,
and an estimated accuracy on the new rows, which need no labels. It makes one call per tuning row and one per
eligible new row. Exit status: 0 when the new rows look like the dataset and the check passes on it, 1 when they
differ or the check fails, 2 when the runs could not be compared.

--upgrade-to MODEL (jev/upgrade.py) asks the check's tuned-on version and MODEL the same tuning rows,
compares the two row by row, and tunes the gates again on MODEL's answers at the check's own targets. It makes two
calls per row. To move a check, save it from the Workbench. Exit status: 0 when every check
can move (KEEP, with its saved thresholds, or RETUNE, with new ones), 1 when any should stay on its version (STAY),
2 when a comparison could not be judged.

--estimate prints what the run would send instead of running it: the calls, and an upper bound on their cost
(jev/estimate.py; the same high estimate each live call holds against the budget), next to this script's budget. It
makes no model call and needs no key. It works with --model, --drift FILE and --upgrade-to MODEL. Exit status: 0, or 2
when a run could not be estimated, as it could not be run.
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
import time
from contextlib import suppress
from decimal import ROUND_CEILING, Decimal
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from jev import checks, drift, estimate, history, upgrade, workbench  # noqa: E402
from jev.client import JevClient, JevError, is_versioned  # noqa: E402

MISTAKES_PRINTED = 5


def pct(value) -> str:
    return "  n/a" if value is None else "%5.1f%%" % (100 * value)


def gates_text(check: dict) -> str:
    rules = len(check["rules"].splitlines()) if check.get("rules") else 0
    held = ", rows that break any of %d rule%s held" % (rules, "s" if rules > 1 else "") if rules else ""
    return ", ".join("%s>=%.2f" % (q, t) for q, t in check["gates"].items()) + held


def targets_text(check: dict) -> str:
    accuracy = "%s accurate%s" % (
        pct(check["min_accuracy"]).strip(),
        " at 95% confidence" if check["bound"] == "lower" else "",
    )
    return "%s, at least %s automated" % (accuracy, pct(check["min_coverage"]).strip())


def print_slice_targets(check: dict) -> None:
    for target in check.get("slice_targets", []):
        print(
            "  slice %r = %r: %s" % (target["field"], target["value"], targets_text(dict(target, bound=check["bound"])))
        )


def print_slices(rep: dict) -> None:
    for s in rep.get("slice_targets", []):
        print(
            "  slice %r = %r: %s (%d rows, %s labeled)"
            % (s["field"], s["value"], s["status"].upper(), s["rows"], s.get("labeled") or 0)
        )
        for name, target in s["targets"].items():
            print(
                "    %s %s, target %s  %s"
                % (name, pct(target["value"]).strip(), pct(target["target"]).strip(), "ok" if target["ok"] else "FAIL")
            )
        for reason in s["reasons"]:
            print("    - " + reason)


def print_list(summaries) -> None:
    for d in summaries:
        c = d["check"]
        tuned = "  tuned on %s" % c["tuned_on"] if c.get("tuned_on") and c["tuned_on"] != c.get("model") else ""
        print(
            "%s  (%d rows, %d labeled)  model %s%s\n  gate: %s on %s\n  targets: %s"
            % (d["id"], d["rows"], d["labeled"], c.get("model"), tuned, gates_text(c), c.get("signal"), targets_text(c))
        )
        print_slice_targets(c)
        for note in d.get("check_notes", []):
            print("  note: " + note)


def print_report(rep: dict) -> None:
    c = rep["check"]
    answered = ", ".join(rep["answered_by"]) or "none"
    print(
        "\n%s  (%d rows, %s labeled; asked %s, reported %s)"
        % (rep["id"], rep["rows"], rep.get("labeled", 0), rep["model"], answered)
    )
    print("  gate: %s on %s" % (gates_text(c), c["signal"]))
    t = rep["targets"]
    if t:
        acc, cov = t["accuracy"], t["coverage"]
        lower = c["bound"] == "lower"
        interval = (
            ""
            if rep["accuracy_low"] is None
            else "  [%s-%s]" % (pct(rep["accuracy_low"]).strip(), pct(rep["accuracy_high"]).strip())
        )
        print(
            "  accuracy   %s%-16s target %s%s  %s"
            % (
                pct(rep["accuracy"]),
                interval,
                pct(acc["target"]).strip(),
                " (95% lower bound)" if lower else "",
                "ok" if acc["ok"] else "FAIL",
            )
        )
        print(
            "  automated  %s  %d of %d    min %s  %s"
            % (
                pct(rep["coverage"]),
                rep["automated"],
                rep["labeled"],
                pct(cov["target"]).strip(),
                "ok" if cov["ok"] else "FAIL",
            )
        )
    print_slices(rep)
    latency = rep["latency_ms_median"]
    print(
        "  cost $%.5f · %d input tokens · median latency %s"
        % (rep["cost_usd"], rep["input_tokens"], "n/a" if latency is None else "%.0f ms" % latency)
    )
    for reason in rep["reasons"]:
        print("  - " + reason)
    for note in rep.get("notes", []):
        print("  note: " + note)
    for m in rep["mistakes"][:MISTAKES_PRINTED]:
        wrong = "; ".join(
            "%s answered %s, label %s (%.2f)" % (q, a["answer"], a["label"], a["signal"]) for q, a in m["wrong"].items()
        )
        row = m["row"] if len(m["row"]) <= 70 else m["row"][:67] + "..."
        print("  wrong but automated, row %d: %s\n      %s" % (m["index"] + 1, row, wrong))
    if rep["mistakes_total"] > MISTAKES_PRINTED:
        print("  ...and %d more automated rows with a wrong answer" % (rep["mistakes_total"] - MISTAKES_PRINTED))
    print("  %s" % rep["status"].upper())


def check_summary(rep: dict) -> dict:
    """Allowlist aggregate results for CI logs. Diagnostic strings can include input or label values."""
    fields = (
        "id",
        "status",
        "rows",
        "answered",
        "skipped",
        "labeled",
        "automated",
        "targets",
        "model",
        "unreported_model_rows",
    )
    summary = {key: rep[key] for key in fields if key in rep}
    if "answered_by" in rep:
        summary["answered_by"] = [model for model in rep["answered_by"] if is_versioned(model)]
    if tuned_on := rep.get("check", {}).get("tuned_on"):
        summary["tuned_on"] = tuned_on
    if rep.get("interrupted"):
        summary["interrupted"] = True
    if "invalid" in rep:
        summary["invalid_labels"] = len(rep["invalid"])
    if "slice_targets" in rep:
        summary["slice_targets"] = [
            {
                "number": number,
                "status": target["status"],
                "rows": target["rows"],
                "labeled": target.get("labeled") or 0,
                "answered": target["answered"],
                "skipped": target.get("skipped") or 0,
                "invalid_labels": target["invalid_labels"],
                "targets": target["targets"],
            }
            for number, target in enumerate(rep["slice_targets"], 1)
        ]
    return summary


def github_annotation(status: str, message: str) -> None:
    level = "notice" if status == "pass" else "error"
    escaped = message.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
    print(f"::{level} title=Jev Workbench check::{escaped}")


def target_text(name: str, target: dict) -> str:
    if name == "accuracy" and target.get("bound") == "lower":
        name = "accuracy (95% lower bound)"
    return f"{name} {pct(target['value']).strip()} (target {pct(target['target']).strip()})"


def row_diagnostics(summary: dict) -> list[str]:
    details = []
    if "answered" in summary and summary["answered"] < summary["rows"]:
        details.append(f"{summary['answered']} of {summary['rows']} rows answered")
    if summary.get("skipped"):
        details.append(f"rows with unreadable gated answers: {summary['skipped']}")
    if summary.get("invalid_labels"):
        details.append(f"rows with invalid labels: {summary['invalid_labels']}")
    if summary.get("labeled") == 0:
        details.append("no fully labeled rows could be scored")
    return details


def print_ci_result(output_format: str, result: dict) -> None:
    if output_format == "json":
        print(json.dumps(result))
        return
    for check in result["checks"]:
        status = check["status"]
        details = [f"{check['id']}: {status.upper()}"]
        if status == "error":
            details.append("interrupted by user" if check.get("interrupted") else "could not judge the check")
            details.extend(row_diagnostics(check))
        details.extend(target_text(name, target) for name, target in check.get("targets", {}).items())
        for target in check.get("slice_targets", []):
            if target["status"] != "pass":
                flags = [target_text(k, v) for k, v in target["targets"].items() if not v["ok"]]
                if target["rows"] == 0:
                    flags.append("no matching rows")
                elif target["status"] == "error":
                    flags.extend(row_diagnostics(target))
                details.append(" · ".join([f"required slice {target['number']}: {target['status'].upper()}", *flags]))
        if "model" in check:
            details.append(f"asked {check['model']}")
        if check.get("answered_by"):
            details.append("reported " + ", ".join(check["answered_by"]))
        if "tuned_on" in check:
            details.append(f"tuned on {check['tuned_on']}")
        if unreported := check.get("unreported_model_rows"):
            rows = "row" if unreported == 1 else "rows"
            details.append(f"{unreported} answered {rows} without a reported version")
        github_annotation(status, " · ".join(details))
    total = f"{result['passed']} of {result['total']} checks passed"
    if result["not_run"]:
        total += ". Not run: " + ", ".join(result["not_run"])
    if result.get("error") == "report_write_failed":
        total += ". Could not write the detailed report."
    github_annotation(result["status"], total)


def check_preflight_error(
    output_format: str, ids: list[str], code: str, message: str, unknown: list[str] | None = None
) -> int:
    if output_format == "text":
        print(message)
    elif output_format == "json":
        result = {
            "status": "error",
            "total": len(ids),
            "passed": 0,
            "checks": [],
            "not_run": ids,
            "usage": None,
            "error": code,
        }
        if unknown:
            result["unknown_ids"] = unknown
        print_ci_result(output_format, result)
    else:
        github_annotation("error", message + (" · Not run: " + ", ".join(ids) if ids else ""))
    return 2


def p_text(value) -> str:
    return "  n/a" if value is None else ("<0.001" if value < 0.001 else "%6.3f" % value)


def share_text(side: dict) -> str:
    return "%s  %d of %d" % (pct(side["share"]), side["automated"], side["routed"])


def print_drift(rep: dict) -> None:
    c = rep["check"]
    ref, new = rep["reference"], rep["new"]
    answered = ", ".join(rep["answered_by"]) or "none"
    print(
        "\n%s  (%d dataset rows, %d new rows; asked %s, reported %s)"
        % (rep["id"], ref["rows"], new["rows"], rep["model"], answered)
    )
    print("  gate: %s on %s" % (gates_text(c), c["signal"]))
    print("  the check on the dataset rows: %s" % rep["check_status"].upper())
    print("                      dataset          new rows         adjusted p")
    a = rep["automation"]
    print(
        "  automated   %-17s %-16s %s%s"
        % (share_text(ref), share_text(new), p_text(a["p_adjusted"]), "  SHIFT" if a["shifted"] else "")
    )
    e = rep["estimate"]
    if ref["accuracy"] is not None:
        interval = "" if e["low"] is None else "  [%s-%s]" % (pct(e["low"]).strip(), pct(e["high"]).strip())
        print(
            "  accuracy    %s on the dataset, estimated %s on new rows%s"
            % (pct(ref["accuracy"]).strip(), pct(e["accuracy"]).strip(), interval)
        )
    for q in rep["questions"]:
        s = q["signal"]
        flags = [w for w, on in (("MIX", q["mix_shifted"]), ("SIGNAL", s["shifted"])) if on]
        moved = sorted(q["mix"], key=lambda m: -abs((m["new_share"] or 0) - (m["reference_share"] or 0)))[:3]
        mix = ", ".join(
            "%s %s->%s" % (m["answer"], pct(m["reference_share"]).strip(), pct(m["new_share"]).strip()) for m in moved
        )
        median = (
            "median %.2f->%.2f" % (s["reference"]["median"], s["new"]["median"])
            if s["reference"]["median"] is not None and s["new"]["median"] is not None
            else ""
        )
        print(
            "  %s%s  mix p %s  signal p %s  %s; %s%s"
            % (
                q["qid"],
                " (gated)" if q["gated"] else "",
                p_text(q["mix_p_adjusted"]).strip(),
                p_text(s["p_adjusted"]).strip(),
                mix,
                median,
                "  " + " ".join(flags) if flags else "",
            )
        )
    print("  cost $%.5f · %d calls · %d input tokens" % (rep["cost_usd"], rep["calls"], rep["input_tokens"]))
    for reason in rep["check_reasons"]:
        print("  - check: " + reason)
    for reason in rep["reasons"]:
        print("  - " + reason)
    for note in rep.get("notes", []):
        print("  note: " + note)
    for t in rep["thin"][:MISTAKES_PRINTED]:
        row = t["row"] if len(t["row"]) <= 70 else t["row"][:67] + "..."
        print("  worth labeling, new row %d (%s): %s" % (t["index"] + 1, t["answers"], row))
    print("  %s" % rep["status"].upper())


def side_text(side: dict, sums: dict) -> str:
    if not sums.get("targets"):
        return "%s, not judged" % sums["status"].upper()
    return "%s  accuracy %s, %s automated" % (
        sums["status"].upper(),
        pct(sums["accuracy"]).strip(),
        pct(sums["coverage"]).strip(),
    )


def print_upgrade(rep: dict) -> None:
    c, s = rep["check"], rep["sides"]
    print(
        "\n%s  (%d rows; asked %s, reported %s -> asked %s, reported %s)"
        % (
            rep["id"],
            s["current"]["rows"],
            s["current"]["model"],
            ", ".join(s["current"]["answered_by"]) or "none",
            s["candidate"]["model"],
            ", ".join(s["candidate"]["answered_by"]) or "none",
        )
    )
    print("  gate: %s on %s; targets: %s" % (gates_text(c), c["signal"], targets_text(c)))
    print_slice_targets(c)
    print("  saved gate, tuned-on version:  %s" % side_text(s["current"], rep["current"]))
    print_slices(rep["current"])
    print("  saved gate, candidate:         %s" % side_text(s["candidate"], rep["candidate"]))
    print_slices(rep["candidate"])
    t = rep["retuned"]
    if t["gates"] is not None:
        print(
            "  retuned gate: %s  %s"
            % (", ".join("%s>=%.2f" % kv for kv in t["gates"].items()), side_text(s["candidate"], t["report"]))
        )
        print_slices(t["report"])
        u = t["unseen"]
        if u:
            print(
                "    on unseen rows (%d-fold): accuracy %s, %s automated"
                % (u["folds"], pct(u["accuracy"]).strip(), pct(u["coverage"]).strip())
            )
        elif t.get("holdout_problem"):
            print("    on unseen rows: %s" % t["holdout_problem"])
    elif t["problem"]:
        print("  retuned gate: %s" % t["problem"])
    else:
        print("  retuned gate: no thresholds reach %s on the candidate's answers" % pct(c["min_accuracy"]).strip())
    p = rep["paired"]
    if p["rows"]:
        print(
            "  every gated answer right, %d labeled rows: %s -> %s  (only tuned-on %d, only candidate %d, McNemar p %s)"
            % (
                p["rows"],
                pct(p["current"]["accuracy"]).strip(),
                pct(p["candidate"]["accuracy"]).strip(),
                p["current_only"],
                p["candidate_only"],
                p_text(p["p"]).strip(),
            )
        )
    for q in rep["changed"]["questions"]:
        if q["rows"]:
            print("  %s changed its answer on %d of %d rows" % (q["qid"], q["changed"], q["rows"]))
    print("  cost $%.5f · %d calls · %d input tokens" % (rep["cost_usd"], rep["calls"], rep["input_tokens"]))
    for reason in rep["reasons"]:
        print("  - " + reason)
    for note in rep["notes"]:
        print("  note: " + note)
    print("  %s" % rep["verdict"].upper())


def report_destination(path: str) -> Path:
    target = Path(path)
    destination = target.resolve()
    roots = [root for root in (workbench.datasets_dir(), history.history_dir()) if root.exists()]
    # Check directory identity so aliases on case-insensitive volumes match too.
    for location in (destination, target.parent.resolve()):
        for ancestor in (location, *location.parents):
            if ancestor.exists() and any(ancestor.samefile(root) for root in roots):
                raise OSError("--out must name a file outside the Workbench datasets directory.")
    return destination


def write_report(path: str | None, data: dict | list[dict], *, plain_text: bool = True) -> bool:
    if path is None:
        return True
    partial = None
    try:
        destination = report_destination(path)
        if destination.exists() and not destination.is_file():
            raise OSError(f"Expected a regular report file: {path}")
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=destination.parent, delete=False) as stream:
            partial = Path(stream.name)
            json.dump(data, stream, indent=1, default=str)
        partial.replace(destination)
    except (OSError, RuntimeError) as err:
        if plain_text:
            print(f"Could not write the detailed report: {err}", file=sys.stderr)
        return False
    finally:
        if partial is not None:
            with suppress(OSError):
                partial.unlink(missing_ok=True)
    return True


def run_upgrade(args, ids) -> int:
    client = JevClient()
    if not client.configured:
        print("No API key. Set TYPESAFE_API_KEY or add it to .env.")
        return 2
    print("%d check%s, two calls per row, via %s" % (len(ids), "" if len(ids) == 1 else "s", client.backend))
    started = time.perf_counter()
    reports = []
    try:
        for dataset_id in ids:
            try:
                rep = upgrade.run(client, dataset_id, args.upgrade_to)
            except workbench.WorkbenchError as err:
                rep = {"id": dataset_id, "verdict": "error", "reasons": [str(err)]}
                print("\n%s\n  - %s\n  ERROR" % (dataset_id, err))
            else:
                print_upgrade(rep)
            reports.append(rep)
    except JevError as err:
        print("\nStopped: %s" % err)
        reports.append({"verdict": "error", "reasons": [str(err)]})
    finally:
        s = client.guard.snapshot()
        print(
            "\n%d live calls · %d input tokens · $%.5f · %.1f s"
            % (s["live_calls"], s["input_tokens"], s["spent_usd"], time.perf_counter() - started)
        )
        report_written = write_report(args.out, reports)
    verdicts = [r["verdict"] for r in reports]
    if not report_written or "error" in verdicts:
        return 2
    return 1 if "stay" in verdicts else 0


def drift_rows(args: argparse.Namespace, ids: list[str], with_checks: dict) -> list | None:
    """The new rows in --drift FILE, or None after printing why there are none."""
    if len(ids) != 1:
        print("--drift compares new rows with one dataset. Name it: %s" % ", ".join(sorted(with_checks)))
        return None
    try:
        text = Path(args.drift).read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as err:
        print("Cannot read %s: %s" % (args.drift, err))
        return None
    try:
        return drift.new_rows(text)
    except workbench.WorkbenchError as err:
        print(str(err))
        return None


def usd_up(value: float | Decimal) -> str:
    """An upper bound in dollars, rounded up to two significant digits, so it never reads lower than it is."""
    if value <= 0:
        return "$0"
    amount = Decimal(str(value))
    step = Decimal(1).scaleb(min(-2, amount.adjusted() - 1))
    return f"${amount.quantize(step, rounding=ROUND_CEILING):f}"


def run_estimate(args, ids, with_checks: dict) -> int:
    """Print the calls each run would make and an upper bound on their cost. No model call, no key needed."""
    rows = None
    if args.drift is not None:
        rows = drift_rows(args, ids, with_checks)
        if rows is None:
            return 2
    client = JevClient()
    what = "drift" if rows is not None else "upgrade" if args.upgrade_to is not None else "check"
    calls, usd, failed = 0, Decimal(0), False
    for dataset_id in ids:
        try:
            if rows is not None:
                rep = estimate.for_drift(client, dataset_id, rows, args.model)
            elif args.upgrade_to is not None:
                rep = estimate.for_upgrade(client, dataset_id, args.upgrade_to)
            else:
                rep = estimate.for_check(client, dataset_id, args.model)
        except workbench.WorkbenchError as err:
            print("%s\n  - %s\n  ERROR" % (dataset_id, err))
            failed = True
            continue
        calls, usd = calls + rep["calls"], usd + Decimal(str(rep["usd"]))
        held = rep.get("held_out") or 0
        print(
            "%s  %s: %d call%s, at most %s%s"
            % (
                dataset_id,
                what,
                rep["calls"],
                "" if rep["calls"] == 1 else "s",
                usd_up(rep["usd"]),
                "  (%d test row%s left out)" % (held, "" if held == 1 else "s") if held else "",
            )
        )
        for part in rep["parts"]:
            print(
                "  %-17s %4d calls to %s, at most %s"
                % (part["label"], part["calls"], part["model"], usd_up(part["usd"]))
            )
        for note in rep["notes"]:
            if "budget" not in note:
                print("  note: " + note)
    if failed:
        print(
            "\nSubtotal for estimated checks: %d calls, at most %s. The full estimate is unavailable. "
            "No model calls were made." % (calls, usd_up(usd))
        )
        return 2
    budget = client.guard.budget_usd
    if budget > 0:
        fits = "fits" if Decimal(usd_up(usd)[1:]) <= Decimal(str(budget)) else "is MORE than"
        limit = "%s the $%.2f budget of one run (JEV_LAB_BUDGET_USD)" % (fits, budget)
    else:
        limit = "no budget set"
    print(
        "\nTotal: %d call%s, at most %s, an upper bound, not a measured cost; %s. No model calls were made."
        % (calls, "" if calls == 1 else "s", usd_up(usd), limit)
    )
    return 0


def tuning_row_count(summary: dict) -> int:
    return summary["rows"] - (summary.get("test") or {}).get("rows", 0)


def run_drift(args: argparse.Namespace, ids: list[str], with_checks: dict) -> int:
    rows = drift_rows(args, ids, with_checks)
    if rows is None:
        return 2
    if args.out is not None:
        try:
            with suppress(FileNotFoundError):
                if Path(args.drift).samefile(args.out):
                    print("--out must name a different file from --drift.")
                    return 2
        except OSError as err:
            print(f"Cannot check --out: {err}")
            return 2
    client = JevClient()
    if not client.configured:
        print("No API key. Set TYPESAFE_API_KEY or add it to .env.")
        return 2
    dataset_id = ids[0]
    started = time.perf_counter()
    rep = None
    try:
        dataset, _, fresh, _, questions, _ = drift.prepare(dataset_id, rows, args.model)
        _, reference = workbench.prepare_bulk(workbench.tuning_rows(dataset), questions)
        _, new = workbench.prepare_bulk(fresh, questions)
        print(
            "%s: %d dataset rows and %d new rows, one call per row, via %s"
            % (dataset_id, len(reference), len(new), client.backend)
        )
        rep = drift.run(client, dataset_id, rows, args.model, preview_revision=checks.spend_revision(dataset))
        print_drift(rep)
    except (workbench.WorkbenchError, JevError) as err:
        print("\nStopped: %s" % err)
    finally:
        s = client.guard.snapshot()
        print(
            "\n%d live calls · %d input tokens · $%.5f · %.1f s"
            % (s["live_calls"], s["input_tokens"], s["spent_usd"], time.perf_counter() - started)
        )
        report_written = rep is not None and write_report(args.out, rep)
    if rep is None or not report_written or rep["status"] == "error" or rep["check_status"] == "error":
        return 2
    return 1 if rep["status"] == "shift" or rep["check_status"] == "fail" else 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description="Run the checks saved in Workbench datasets against the live model.",
        epilog="An interrupted JSON or GitHub check run prints its partial summary and exits 130.",
    )
    parser.add_argument("ids", nargs="*", help="dataset ids to check (default: every dataset with a check)")
    parser.add_argument("--model", help="ask this model instead of the one each check names")
    parser.add_argument("--list", action="store_true", help="list the checks and exit, without model calls")
    parser.add_argument(
        "--format", choices=("text", "json", "github"), default="text", help="format for ordinary saved-check reruns"
    )
    parser.add_argument(
        "--out", help="write detailed JSON outside the Workbench datasets directory (includes rows and answers)"
    )
    parser.add_argument("--drift", metavar="FILE", help="compare the unlabeled rows in FILE with one check's dataset")
    parser.add_argument(
        "--upgrade-to",
        metavar="MODEL",
        help="ask each check's tuned-on version and MODEL every row, and say whether the check can move",
    )
    parser.add_argument(
        "--estimate",
        action="store_true",
        help="print the calls and an upper bound on their cost instead of running; no model calls",
    )
    args = parser.parse_args(argv)
    if args.format != "text" and (args.list or args.estimate or args.drift is not None or args.upgrade_to is not None):
        parser.error("--format json and --format github apply only to ordinary saved-check reruns")
    if args.list:
        for option, present in (
            ("--drift", args.drift is not None),
            ("--upgrade-to", args.upgrade_to is not None),
            ("--estimate", args.estimate),
            ("--model", args.model is not None),
            ("--out", args.out is not None),
        ):
            if present:
                parser.error(f"--list cannot be combined with {option}")
    if args.estimate and args.out is not None:
        parser.error("--estimate prints to the terminal and cannot be combined with --out")
    if args.upgrade_to is not None and args.model is not None:
        parser.error("--upgrade-to uses the check's tuned-on version as its baseline. Remove --model.")

    with_checks = {d["id"]: d for d in checks.listed()}
    ids = list(dict.fromkeys(args.ids)) if args.ids else sorted(with_checks)
    unknown = [i for i in ids if i not in with_checks]
    if unknown:
        return check_preflight_error(
            args.format,
            ids,
            "unknown_check",
            "No check saved in: %s. Datasets with a check: %s"
            % (", ".join(unknown), ", ".join(sorted(with_checks)) or "none"),
            unknown,
        )
    if not ids:
        return check_preflight_error(
            args.format,
            ids,
            "no_checks",
            "No dataset in data/workbench/datasets/ holds a check. Save one from the Workbench's Policy panel.",
        )
    if args.list:
        print_list(with_checks[i] for i in ids)
        return 0
    if args.drift is not None and args.upgrade_to is not None:
        print("--drift and --upgrade-to each run the dataset again; run them one at a time.")
        return 2
    if args.estimate:
        return run_estimate(args, ids, with_checks)
    if args.out is not None:
        try:
            report_destination(args.out)
        except (OSError, RuntimeError):
            return check_preflight_error(
                args.format,
                ids,
                "invalid_report_path",
                "--out must resolve to a file outside the Workbench datasets directory.",
            )
    if args.upgrade_to is not None:
        return run_upgrade(args, ids)
    if args.drift is not None:  # an empty path is an error, not a request for the ordinary check
        return run_drift(args, ids, with_checks)

    client = JevClient()
    if not client.configured:
        return check_preflight_error(
            args.format, ids, "missing_key", "No API key. Set TYPESAFE_API_KEY or add it to .env."
        )
    return run_checks(args, ids, with_checks, client)


def run_checks(args: argparse.Namespace, ids: list[str], with_checks: dict, client: JevClient) -> int:
    plain_text = args.format == "text"
    if plain_text:
        rows = sum(tuning_row_count(with_checks[i]) for i in ids)
        print(
            "%d check%s, %d rows, one call per row, via %s"
            % (len(ids), "" if len(ids) == 1 else "s", rows, client.backend)
        )
    started = time.perf_counter()
    reports = []
    interrupted = False
    try:
        for dataset_id in ids:
            try:
                rep = checks.run(client, dataset_id, args.model)
            except KeyboardInterrupt:
                if plain_text:
                    raise
                reports.append({"id": dataset_id, "status": "error", "interrupted": True, "reasons": ["Interrupted"]})
                interrupted = True
                break
            except workbench.WorkbenchError as err:
                rep = {"id": dataset_id, "status": "error", "reasons": [str(err)]}
                if plain_text:
                    print("\n%s\n  - %s\n  ERROR" % (dataset_id, err))
            else:
                if plain_text:
                    print_report(rep)
            reports.append(rep)
    except JevError as err:
        if plain_text:
            print("\nStopped: %s" % err)
        reports.append({"id": dataset_id, "status": "error", "reasons": [str(err)]})
    finally:
        s = client.guard.snapshot()
        if plain_text:
            print(
                "\n%d live calls · %d input tokens · $%.5f · %.1f s"
                % (s["live_calls"], s["input_tokens"], s["spent_usd"], time.perf_counter() - started)
            )
        report_write_failed = not write_report(args.out, reports, plain_text=plain_text)
    statuses = [r["status"] for r in reports]
    passed = statuses.count("pass")
    status = "error" if report_write_failed or "error" in statuses else "fail" if "fail" in statuses else "pass"
    if plain_text:
        print("%d of %d checks passed" % (passed, len(ids)))
    else:
        result = {
            "status": status,
            "total": len(ids),
            "passed": passed,
            "not_run": ids[len(reports) :],
            "checks": [check_summary(rep) for rep in reports],
            "usage": {key: s[key] for key in ("live_calls", "input_tokens", "spent_usd")},
        }
        if report_write_failed:
            result["error"] = "report_write_failed"
        print_ci_result(args.format, result)
    return 130 if interrupted else {"pass": 0, "fail": 1, "error": 2}[status]


if __name__ == "__main__":
    sys.exit(main())
