"""Checks: a gate saved with a dataset, rerun and judged against its targets. No key, no network."""

import io
import json
import shutil
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx2
from typesafe_sdk import TypeSafeClient

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import check as check_script  # noqa: E402
from helpers import FakeClient, fake_answers  # noqa: E402
from jev import checks, workbench  # noqa: E402
from jev.client import JevClient, JevError  # noqa: E402
from jev.config import Settings  # noqa: E402

Q = {
    "dept": {"type": "choice", "instructions": "Which team?", "criteria": {"billing": "money", "tech": None}},
    "refund": {"type": "noul", "instructions": "Does the sender want money back?"},
}
CHECK = {
    "gates": {"refund": 0.6},
    "signal": "confidence",
    "bound": "estimate",
    "model": "jev-1.13.0",
    "min_accuracy": 0.9,
    "min_coverage": 0.5,
}

# text -> (P(refund), label). Confidence is |2p - 1|: 0.98 -> 0.96, 0.05 -> 0.9, 0.6 -> 0.2 (held by a 0.6 gate).
ROWS = {
    "Charged twice, refund me": (0.98, True),
    "Please send my money back": (0.98, True),
    "Where is my parcel?": (0.05, False),
    "Love the beans": (0.05, False),
    "Maybe a refund, maybe not": (0.6, False),
    "Unlabeled row": (0.98, None),
}


def picker(probs):
    return lambda state, questions: {"refund": probs[state["text"]]}


def rows_text(rows=ROWS):
    lines = []
    for text, (_p, label) in rows.items():
        lines.append(json.dumps({"text": text, "_expect": {"refund": label}}) if label is not None else text)
    return "\n".join(lines)


class Temp(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self._orig = workbench.WORKBENCH_DIR
        workbench.WORKBENCH_DIR = self.dir

    def tearDown(self):
        workbench.WORKBENCH_DIR = self._orig
        shutil.rmtree(self.dir, ignore_errors=True)

    def save(self, rows=ROWS, questions=Q, check=CHECK):
        workbench.save_dataset({"name": "Refunds", "rows": rows_text(rows), "questions": questions})
        if check is not None:
            checks.save_check("refunds", check)

    def client(self, probs=None):
        probs = probs or {t: p for t, (p, _l) in ROWS.items()}
        return FakeClient(picker(probs))


class ValidateTests(unittest.TestCase):
    def test_saved_form_and_defaults(self):
        check = checks.validate_check(
            {"gates": {"refund": 0.6, "dept": 1}, "model": " jev-1.13.0 ", "min_accuracy": 0.95}, Q
        )
        self.assertEqual(
            check,
            {
                "gates": {"refund": 0.6, "dept": 1.0},
                "signal": "confidence",
                "bound": "estimate",
                "model": "jev-1.13.0",
                "min_accuracy": 0.95,
                "min_coverage": 0.0,
            },
        )

    def test_tuned_on_is_kept_when_given(self):
        check = checks.validate_check(dict(CHECK, model="jev-latest", tuned_on=" jev-1.14.0 "), Q)
        self.assertEqual((check["model"], check["tuned_on"]), ("jev-latest", "jev-1.14.0"))
        self.assertNotIn("tuned_on", checks.validate_check(CHECK, Q), "checks saved before tuned_on existed have none")

    def test_rejects(self):
        box = dict(Q, where={"type": "box", "instructions": "Where?"})
        cases = [
            ("not an object", "must be an object", Q),
            (CHECK, "questions first", None),
            (dict(CHECK, gates={}), "at least one", Q),
            (dict(CHECK, gates={"mood": 0.5}), "not one of the dataset's questions", Q),
            (dict(CHECK, gates={"where": 0.5}), "a box question", box),
            (dict(CHECK, gates={"refund": 1.5}), "from 0 to 1", Q),
            (dict(CHECK, signal="vibes"), "signal", Q),
            (dict(CHECK, bound="upper"), "bound", Q),
            (dict(CHECK, model=""), "Name the model", Q),
            (dict(CHECK, model=7), "model must be a string", Q),
            (dict(CHECK, min_accuracy=0.4), "from 0.5 to 1", Q),
            (dict(CHECK, min_accuracy=True), "min_accuracy", Q),
            (dict(CHECK, min_coverage=float("nan")), "min_coverage", Q),
            (dict(CHECK, min_accuracy=10**400), "min_accuracy", Q),  # too large for a float
            (dict(CHECK, tuned_on="jev-latest"), "versioned model id", Q),
            (dict(CHECK, tuned_on=14), "versioned model id", Q),
        ]
        for spec, message, questions in cases:
            with self.subTest(message=message), self.assertRaises(workbench.WorkbenchError) as ctx:
                checks.validate_check(spec, questions)
            self.assertIn(message, str(ctx.exception))


class SliceValidationTests(unittest.TestCase):
    def test_configuration_only_and_defaults(self):
        target = {"field": "channel", "value": "email", "min_accuracy": 0.95}
        checked = checks.validate_check(
            dict(CHECK, slice_targets=[dict(target, answers={}, accuracy=1, status="pass")]), Q
        )
        self.assertEqual(checked["slice_targets"], [dict(target, min_coverage=0)])
        self.assertNotIn("slice_targets", checks.validate_check(dict(CHECK, slice_targets=[]), Q))

    def test_rejects_invalid_targets(self):
        target = {"field": "channel", "value": "email", "min_accuracy": 0.95}
        bad = ["email", [target] * 21, [None], [target, target]]
        bad += [
            [dict(target, **change)]
            for change in (
                {"field": ""},
                {"field": " "},
                {"field": "x" * 101},
                {"field": "_expect"},
                {"field": "_test"},
                {"value": 1},
                {"value": "x" * 501},
                {"min_accuracy": True},
                {"min_accuracy": 0.4},
                {"min_coverage": -1},
                {"min_coverage": float("nan")},
                {"min_coverage": 10**400},
            )
        ]
        for spec in bad:
            with self.subTest(spec=spec), self.assertRaises(workbench.WorkbenchError):
                checks.validate_check(dict(CHECK, slice_targets=spec), Q)


class StorageTests(Temp):
    def test_answer_sets_are_configuration_only_and_survive_dataset_save(self):
        fitted = {"dept": {"cut": 0.2, "coverage": 0.9}}
        self.save(check=dict(CHECK, answer_sets={"dept": dict(fitted["dept"], answers={"dept": "billing"}, rows=[])}))
        stored = workbench.load_dataset("refunds")
        self.assertEqual(stored["check"]["answer_sets"], fitted)
        self.assertNotIn("answers", json.dumps(stored))
        self.assertEqual(checks.listed()[0]["check"]["answer_sets"], fitted)
        saved = workbench.save_dataset({"name": "Refunds", "rows": rows_text(), "questions": Q})
        self.assertNotIn("check_dropped", saved)
        self.assertEqual(saved["check"]["answer_sets"], fitted)
        self.assertEqual(workbench.load_dataset("refunds")["check"]["answer_sets"], fitted)

    def test_save_list_remove(self):
        self.save()
        stored = json.loads((self.dir / "datasets" / "refunds.json").read_text())
        self.assertEqual({k: v for k, v in stored["check"].items() if k != "saved_at"}, CHECK)
        self.assertIn("saved_at", stored["check"])
        self.assertEqual(len(stored["rows"]), len(ROWS), "rows are untouched")
        self.assertNotIn("answers", json.dumps(stored), "a check holds targets, never answers")
        [summary] = checks.listed()
        self.assertEqual(summary["check"]["gates"], {"refund": 0.6})
        self.assertTrue(checks.remove_check("refunds"))
        self.assertFalse(checks.remove_check("refunds"))
        self.assertEqual(checks.listed(), [])
        self.assertIsNone(workbench.list_datasets()[0]["check"])

    def test_listing_notes_a_check_that_asks_an_alias(self):
        self.save()
        self.assertEqual(workbench.list_datasets()[0]["check_notes"], [], "a pinned check has nothing to note")
        self.save(check=dict(CHECK, model="jev-latest", tuned_on="jev-1.13.0"))
        [note] = workbench.list_datasets()[0]["check_notes"]
        self.assertIn("jev-latest now points to jev-1.14.0", note)

    def test_needs_saved_questions(self):
        workbench.save_dataset({"name": "Refunds", "rows": rows_text()})
        with self.assertRaisesRegex(workbench.WorkbenchError, "questions first"):
            checks.save_check("refunds", CHECK)
        with self.assertRaisesRegex(workbench.WorkbenchError, "No saved dataset"):
            checks.save_check("nope", CHECK)

    def test_resaving_rows_keeps_a_check_that_still_fits(self):
        self.save()
        more = dict(ROWS, **{"New labeled row": (0.98, True)})
        saved = workbench.save_dataset({"name": "Refunds", "rows": rows_text(more), "questions": Q})
        self.assertNotIn("check_dropped", saved)
        kept = workbench.load_dataset("refunds")
        self.assertEqual(kept["check"]["gates"], CHECK["gates"])
        self.assertEqual(len(kept["rows"]), len(more))

    def test_resaving_without_the_gated_question_drops_the_check(self):
        self.save()
        saved = workbench.save_dataset({"name": "Refunds", "rows": rows_text(), "questions": {"dept": Q["dept"]}})
        self.assertIn("refund", saved["check_dropped"])
        stored = json.loads((self.dir / "datasets" / "refunds.json").read_text())
        self.assertNotIn("check", stored)
        self.assertNotIn("check_dropped", stored, "the reason is for the response, not the file")


def results(probs_labels):
    """Bulk-shaped results for the refund question: [(P(yes), label or None)]."""
    from helpers import fake_answers

    out = []
    for i, (p, label) in enumerate(probs_labels):
        r = {"index": i, "row": "row %d" % i, "answers": fake_answers({"refund": Q["refund"]}, {"refund": p})}
        if label is not None:
            r["expect"] = {"refund": label}
        out.append(r)
    return out


class EvaluateTests(unittest.TestCase):
    def test_invalid_labels_prevent_a_passing_check(self):
        rep = checks.evaluate(
            results([(0.98, True), (0.05, "removed-option")]), self.check(min_accuracy=1, min_coverage=1)
        )
        self.assertEqual(rep["status"], "error")
        self.assertEqual(len(rep["invalid"]), 1)
        self.assertTrue(any("invalid label" in reason for reason in rep["reasons"]))

    def check(self, **kw):
        return checks.validate_check(dict(CHECK, **kw), Q)

    def test_pass(self):
        rep = checks.evaluate(results([(0.98, True), (0.05, False), (0.6, False), (0.98, None)]), self.check())
        self.assertEqual(rep["status"], "pass")
        self.assertEqual((rep["labeled"], rep["automated"], rep["correct"], rep["unlabeled"]), (3, 2, 2, 1))
        self.assertTrue(rep["targets"]["accuracy"]["ok"])
        self.assertAlmostEqual(rep["targets"]["coverage"]["value"], 2 / 3)
        self.assertEqual(rep["reasons"], [])

    def test_fails_on_accuracy_and_lists_the_mistakes(self):
        rep = checks.evaluate(results([(0.98, True), (0.98, False), (0.05, False)]), self.check())
        self.assertEqual(rep["status"], "fail")
        self.assertFalse(rep["targets"]["accuracy"]["ok"])
        self.assertTrue(rep["targets"]["coverage"]["ok"])
        self.assertIn("below the 90.0% target", rep["reasons"][0])
        [m] = rep["mistakes"]
        self.assertEqual(
            (m["index"], m["row"], m["wrong"]["refund"]["answer"], m["wrong"]["refund"]["label"]),
            (1, "row 1", "yes", "no"),
        )

    def test_fails_on_coverage(self):
        rep = checks.evaluate(results([(0.98, True), (0.6, True), (0.55, False)]), self.check())
        self.assertEqual(rep["status"], "fail")
        self.assertTrue(rep["targets"]["accuracy"]["ok"])
        self.assertFalse(rep["targets"]["coverage"]["ok"])
        self.assertIn("below the 50.0% minimum", rep["reasons"][0])

    def test_a_share_equal_to_its_target_meets_it(self):
        rep = checks.evaluate(results([(0.98, True), (0.6, True)]), self.check(min_coverage=0.5, min_accuracy=1))
        self.assertEqual(rep["status"], "pass")

    def test_lower_bound_needs_more_rows(self):
        few = results([(0.98, True)] * 5)
        self.assertEqual(checks.evaluate(few, self.check())["status"], "pass")
        rep = checks.evaluate(few, self.check(bound="lower"))
        self.assertEqual(rep["status"], "fail")
        self.assertLess(rep["targets"]["accuracy"]["value"], 0.9, "the 95% lower bound of 5 of 5")
        self.assertIn("lower bound", rep["reasons"][0])

    def test_nothing_automated_fails(self):
        rep = checks.evaluate(results([(0.6, True), (0.55, False)]), self.check(min_coverage=0))
        self.assertEqual(rep["status"], "fail")
        self.assertIn("automated none", rep["reasons"][0])

    def test_errors_when_rows_lack_answers_or_labels(self):
        rows = results([(0.98, True), (0.05, False)]) + [{"index": 2, "row": "x", "error": "boom"}]
        rep = checks.evaluate(rows, self.check())
        self.assertEqual(rep["status"], "error", "a check is judged on every row or not at all")
        self.assertIn("1 of 3 rows got no answer", rep["reasons"][0])
        self.assertEqual(rep["errors"], [{"index": 2, "error": "boom"}])
        rows = results([(0.98, True), (0.05, False)])
        rows[1]["answers"] = {}  # answered, but not the gated question
        rep = checks.evaluate(rows, self.check(min_accuracy=1, min_coverage=1))
        self.assertEqual(rep["status"], "error", "a row without a gated answer is not dropped from the measure")
        self.assertIn("1 of 2 rows have no readable answer", rep["reasons"][0])
        rep = checks.evaluate(results([(0.98, None)]), self.check())
        self.assertEqual(rep["status"], "error")
        self.assertIn("No row is labeled", rep["reasons"][0])
        rep = checks.evaluate(
            results([(0.98, True)]) + [{"index": 1, "row": "x", "skipped": True}],
            self.check(),
            stopped="Budget reached",
        )
        self.assertEqual(rep["status"], "error")
        self.assertIn("stopped early: Budget reached", rep["reasons"][0])


class SliceEvaluateTests(unittest.TestCase):
    def check(self, targets=None, **kw):
        return checks.validate_check(
            dict(
                CHECK,
                slice_targets=targets
                or [{"field": "channel", "value": "email", "min_accuracy": 0.9, "min_coverage": 0.5}],
                **kw,
            ),
            Q,
        )

    def rows(self, pairs):
        rows = results(pairs)
        for i, row in enumerate(rows):
            row["row"] = {"text": "row %d" % i, "channel": "email" if i == 0 else "chat"}
        return rows

    def test_overall_pass_does_not_hide_failing_slice(self):
        rows = self.rows([(0.98, False)] + [(0.98, True)] * 19)
        self.assertEqual(checks.evaluate(rows, CHECK)["status"], "pass")
        rep = checks.evaluate(rows, self.check())
        self.assertEqual(rep["status"], "fail")
        [slice_report] = rep["slice_targets"]
        self.assertEqual(
            (slice_report["field"], slice_report["value"], slice_report["rows"], slice_report["accuracy"]),
            ("channel", "email", 1, 0),
        )
        self.assertTrue(rep["targets"]["accuracy"]["ok"])
        self.assertFalse(slice_report["targets"]["accuracy"]["ok"])
        self.assertIn("Slice 'channel' = 'email'", rep["reasons"][0])

    def test_missing_unlabeled_and_failed_rows_cannot_pass(self):
        cases = [
            self.rows([(0.98, True), (0.98, True)])[1:],
            self.rows([(0.98, None), (0.98, True)]),
            self.rows([(0.98, True), (0.98, True)]),
        ]
        cases[-1][0].pop("answers")
        cases[-1][0]["error"] = "failed"
        for rows in cases:
            with self.subTest(rows=rows):
                rep = checks.evaluate(rows, self.check())
                self.assertEqual(rep["status"], "error")
                self.assertEqual(rep["slice_targets"][0]["status"], "error")
                self.assertTrue(rep["slice_targets"][0]["reasons"])

    def test_confidence_bound_and_coverage_targets_apply_to_slice(self):
        rows = self.rows([(0.98, True)] * 50)
        rep = checks.evaluate(rows, self.check(bound="lower"))
        self.assertEqual(rep["status"], "fail")
        self.assertTrue(rep["targets"]["accuracy"]["ok"], "overall has enough rows")
        self.assertLess(rep["slice_targets"][0]["accuracy_low"], 0.9)
        rows = self.rows([(0.6, True)] + [(0.98, True)] * 19)
        rep = checks.evaluate(rows, self.check())
        self.assertEqual(rep["status"], "fail")
        self.assertEqual(rep["slice_targets"][0]["coverage"], 0)
        self.assertFalse(rep["slice_targets"][0]["targets"]["coverage"]["ok"])

    def test_rule_routing_is_shared(self):
        from helpers import fake_answers

        rows = self.rows([(0.98, True)] * 20)
        for row in rows:
            row["answers"] = fake_answers(Q, {"refund": 0.98, "dept": "billing"})
        rows[0]["answers"] = fake_answers(Q, {"refund": 0.98, "dept": "tech"})
        rep = checks.evaluate(rows, self.check(rules="if refund = yes then dept in billing"))
        self.assertTrue(rep["targets"]["coverage"]["ok"])
        self.assertEqual(rep["status"], "fail")
        self.assertEqual(rep["slice_targets"][0]["automated"], 0)

    def test_matches_full_values_and_existing_by_slice_semantics(self):
        value = "x" * 100
        rows = self.rows([(0.98, True), (0.98, True), (0.98, True)])
        rows[0]["row"]["channel"] = " " + value + " "
        rows[1]["row"]["channel"] = 1
        rows[2]["row"].pop("channel")
        targets = [{"field": "channel", "value": v, "min_accuracy": 1} for v in (value, "1", "(none)")]
        rep = checks.evaluate(rows, self.check(targets))
        self.assertEqual(rep["status"], "pass")
        self.assertEqual([r["rows"] for r in rep["slice_targets"]], [1, 1, 1])


class SliceRunTests(Temp):
    def test_targets_persist_and_use_only_tuning_rows_without_extra_calls(self):
        rows = [
            {
                "text": "refund %d" % i,
                "channel": "email" if i < 2 else "chat",
                "_expect": {"refund": True},
                **({"_test": True} if i == 0 else {}),
            }
            for i in range(4)
        ]
        workbench.save_dataset({"name": "Refunds", "rows": rows, "questions": Q})
        targets = [{"field": "channel", "value": "email", "min_accuracy": 1, "min_coverage": 1}]
        checks.save_check("refunds", dict(CHECK, slice_targets=targets))
        client = FakeClient(lambda state, questions: {"refund": 0.98})
        rep = checks.run(client, "refunds")
        self.assertEqual(rep["status"], "pass")
        self.assertEqual((len(client.calls), rep["slice_targets"][0]["rows"]), (3, 1))
        self.assertNotIn("_test", json.dumps([state for state, _ in client.calls]))
        self.assertNotIn("_expect", json.dumps([state for state, _ in client.calls]))
        saved = workbench.save_dataset({"name": "Refunds", "rows": rows, "questions": Q})
        self.assertEqual(saved["check"]["slice_targets"], targets)
        self.assertNotIn("answers", json.dumps(workbench.load_dataset("refunds")))

    def test_mistakes_name_the_row_bulk_shows_when_a_test_row_comes_first(self):
        # The run skips test rows; its row numbers once counted only the rows it sent, one short of Bulk's here.
        rows = [
            {"text": "Held out", "_expect": {"refund": True}, "_test": True},
            {"text": "Where is my parcel?", "_expect": {"refund": False}},
            {"text": "Charged twice, refund me", "_expect": {"refund": True}},
        ]
        workbench.save_dataset({"name": "Refunds", "rows": rows, "questions": Q})
        checks.save_check("refunds", CHECK)
        rep = checks.run(FakeClient(lambda state, questions: {"refund": 0.98}), "refunds")
        self.assertEqual([(m["index"], m["row"]) for m in rep["mistakes"]], [(1, "Where is my parcel?")])


class RunTests(Temp):
    def test_run_asks_the_saved_model_and_judges_every_row(self):
        self.save()
        client = self.client()
        rep = checks.run(client, "refunds")
        self.assertEqual(len(client.calls), len(ROWS))
        self.assertEqual(set(client.models), {"jev-1.13.0"})
        self.assertNotIn("_expect", json.dumps([state for state, _ in client.calls]), "labels never reach the model")
        self.assertEqual(rep["status"], "pass")
        self.assertEqual((rep["labeled"], rep["automated"], rep["correct"]), (5, 4, 4))
        self.assertEqual(
            (rep["id"], rep["name"], rep["model"], rep["answered_by"]),
            ("refunds", "Refunds", "jev-1.13.0", ["jev-fake"]),
        )
        self.assertGreater(rep["cost_usd"], 0)
        self.assertEqual(rep["latency_ms_median"], 12.0)

    def test_model_override_and_a_regression(self):
        self.save()
        worse = {t: p for t, (p, _l) in ROWS.items()}
        worse["Where is my parcel?"] = 0.98  # now confidently wrong, and automated
        client = self.client(worse)
        rep = checks.run(client, "refunds", "jev-1.14.0")
        self.assertEqual(set(client.models), {"jev-1.14.0"})
        self.assertEqual(rep["model"], "jev-1.14.0")
        self.assertEqual(rep["status"], "fail")
        self.assertEqual(rep["mistakes"][0]["row"], "Where is my parcel?")

    def test_run_notes_a_version_other_than_the_one_tuned_on(self):
        self.save(check=dict(CHECK, model="jev-latest", tuned_on="jev-1.13.0"))
        client = self.client()
        client.model = "jev-1.14.0"  # the version the alias answers with now
        rep = checks.run(client, "refunds")
        self.assertEqual(set(client.models), {"jev-latest"})
        self.assertEqual((rep["status"], rep["answered_by"]), ("pass", ["jev-1.14.0"]), "notes never change the status")
        [note] = rep["notes"]
        self.assertIn("Answered by jev-1.14.0, but these thresholds were tuned on answers from jev-1.13.0", note)

    def test_run_notes_an_alias_and_nothing_once_pinned(self):
        self.save(check=dict(CHECK, model="jev-latest", tuned_on="jev-1.14.0"))
        client = self.client()
        client.model = "jev-1.14.0"
        [note] = checks.run(client, "refunds")["notes"]
        self.assertIn("Asks jev-latest, an alias; this run was answered by jev-1.14.0", note)
        self.assertEqual(checks.run(client, "refunds", "jev-1.14.0")["notes"], [])
        self.save(check=dict(CHECK, model="jev-1.14.0", tuned_on="jev-1.14.0"))
        self.assertEqual(checks.run(client, "refunds")["notes"], [])
        self.assertEqual(
            checks.run(client, "refunds", "jev-latest")["notes"],
            ["Asks jev-latest, an alias; this run was answered by jev-1.14.0."],
        )

    def test_run_without_a_check(self):
        self.save(check=None)
        with self.assertRaisesRegex(workbench.WorkbenchError, "has no check"):
            checks.run(self.client(), "refunds")


class ScriptTests(Temp):
    def main(self, *argv, client=None):
        out = io.StringIO()
        with patch.object(check_script, "JevClient", lambda: client), redirect_stdout(out):
            code = check_script.main(list(argv))
        return code, out.getvalue()

    def configured(self, probs=None):
        client = self.client(probs)
        client.model = "jev-1.13.0"
        client.configured, client.backend = True, "fake"
        client.guard = SimpleNamespace(
            snapshot=lambda: {"live_calls": len(client.calls), "input_tokens": 6000, "spent_usd": 0.01}
        )
        return client

    def test_list_makes_no_calls(self):
        self.save()
        code, out = self.main("--list")
        self.assertEqual(code, 0)
        self.assertIn("refund>=0.60", out)
        self.assertIn("90.0% accurate, at least 50.0% automated", out)
        self.assertNotIn("note:", out)
        self.save(check=dict(CHECK, model="jev-latest", tuned_on="jev-1.13.0"))
        code, out = self.main("--list")
        self.assertEqual(code, 0)
        self.assertIn("model jev-latest  tuned on jev-1.13.0", out)
        self.assertIn("note: jev-latest now points to jev-1.14.0", out)

    def test_rejects_flags_a_mode_would_ignore_before_creating_a_client(self):
        self.save()
        for mode, option, *values in (
            ("--list", "--drift", "new.jsonl"),
            ("--list", "--upgrade-to", "jev-1.15.0"),
            ("--list", "--estimate"),
            ("--list", "--model", "jev-1.13.0"),
            ("--list", "--out", "report.json"),
            ("--estimate", "--out", "report.json"),
        ):
            with (
                self.subTest(mode=mode, option=option),
                redirect_stderr(io.StringIO()) as err,
                redirect_stdout(io.StringIO()),
                patch.object(check_script, "JevClient", side_effect=AssertionError("Unexpected client creation")),
            ):
                with self.assertRaises(SystemExit) as exit_error:
                    check_script.main([mode, option, *values])
                self.assertEqual(exit_error.exception.code, 2)
                message = err.getvalue().splitlines()[-1]
                self.assertIn(mode, message)
                self.assertIn(option, message)

    def test_exit_status_follows_the_checks(self):
        self.save()
        code, out = self.main(client=self.configured())
        self.assertEqual(code, 0, out)
        self.assertIn("PASS", out)
        self.assertIn("1 of 1 checks passed", out)
        worse = {t: p for t, (p, _l) in ROWS.items()}
        worse["Love the beans"] = 0.98
        code, out = self.main("refunds", "--model", "jev-1.14.0", client=self.configured(worse))
        self.assertEqual(code, 1, out)
        self.assertIn("FAIL", out)
        self.assertIn("wrong but automated, row 4: Love the beans", out)

    def test_repeated_ids_run_once_and_banner_counts_only_tuning_rows(self):
        self.save()
        dataset = workbench.load_dataset("refunds")
        dataset["rows"][0]["_test"] = True
        workbench.write_dataset(dataset)
        client = self.configured()
        code, out = self.main("refunds", "refunds", client=client)
        self.assertEqual(code, 0, out)
        self.assertEqual(len(client.calls), 5)
        self.assertIn("1 check, 5 rows, one call per row", out)

    def test_errors_exit_2(self):
        code, out = self.main(client=None)
        self.assertEqual(code, 2)
        self.assertIn("No dataset", out)
        self.save()
        code, out = self.main("missing")
        self.assertEqual(code, 2)
        self.assertIn("Datasets with a check: refunds", out)
        nokey = self.client()
        nokey.configured = False
        code, out = self.main(client=nokey)
        self.assertEqual((code, "No API key" in out), (2, True))

        class Broke(FakeClient):
            configured, backend = True, "fake"

            def system_one(self, *a, **kw):
                raise JevError("Budget reached", 402)

        broke = Broke()
        broke.guard = type("G", (), {"snapshot": lambda self: {"live_calls": 0, "input_tokens": 0, "spent_usd": 0.0}})()
        code, out = self.main(client=broke)
        self.assertEqual(code, 2, out)
        self.assertIn("stopped early", out)

    def test_json_reruns_a_saved_check_and_exports_aggregate_results(self):
        self.save()
        client = self.configured()
        code, out = self.main("refunds", "--format", "json", client=client)
        self.assertEqual(code, 0, out)
        report = json.loads(out)
        self.assertEqual((report["status"], report["total"], report["passed"]), ("pass", 1, 1))
        self.assertEqual(report["usage"], {"live_calls": 6, "input_tokens": 6000, "spent_usd": 0.01})
        [summary] = report["checks"]
        self.assertEqual(
            summary,
            {
                "id": "refunds",
                "status": "pass",
                "rows": 6,
                "answered": 6,
                "skipped": 0,
                "invalid_labels": 0,
                "labeled": 5,
                "automated": 4,
                "model": "jev-1.13.0",
                "answered_by": ["jev-1.13.0"],
                "unreported_model_rows": 0,
                "targets": {
                    "accuracy": {"ok": True, "value": 1.0, "target": 0.9, "bound": "estimate"},
                    "coverage": {"ok": True, "value": 0.8, "target": 0.5},
                },
            },
        )

    def test_json_and_github_omit_mistakes_while_out_keeps_details(self):
        self.save()
        worse = {t: p for t, (p, _l) in ROWS.items()}
        worse["Love the beans"] = 0.98
        report_file = self.dir / "detailed.json"
        code, out = self.main("--format", "json", "--out", str(report_file), client=self.configured(worse))
        self.assertEqual(code, 1, out)
        report = json.loads(out)
        self.assertEqual((report["status"], report["passed"]), ("fail", 0))
        self.assertNotIn("mistakes", report["checks"][0])
        self.assertNotIn("Love the beans", out)
        [detailed] = json.loads(report_file.read_text())
        self.assertEqual(detailed["mistakes"][0]["row"], "Love the beans")

        code, out = self.main("--format", "github", client=self.configured(worse))
        self.assertEqual(code, 1, out)
        self.assertEqual(
            out.splitlines(),
            [
                "::error title=Jev Workbench check::refunds: FAIL · accuracy 75.0%25 (target 90.0%25)"
                " · coverage 80.0%25 (target 50.0%25) · asked jev-1.13.0 · reported jev-1.13.0",
                "::error title=Jev Workbench check::0 of 1 checks passed",
            ],
        )

    def test_ci_reports_only_model_versions_confirmed_by_responses(self):
        self.save(check=dict(CHECK, tuned_on="jev-1.13.0"))
        client = JevClient(Settings(environ={"TYPESAFE_API_KEY": "sk-test"}, env_file=self.dir / ".env"))

        def handle(request):
            text = json.loads(request.content)["state"]["text"]
            model = {"Charged twice, refund me": "jev-preview", "Unlabeled row": "jev-1.15.0"}.get(text, "jev-1.14.0")
            return httpx2.Response(
                200,
                json={
                    "model": model,
                    "answers": fake_answers(Q, {"refund": ROWS[text][0]}),
                    "usage": {"input_tokens": 100, "output_tokens": 4},
                },
            )

        with TypeSafeClient(api_key="sk-test", transport=httpx2.MockTransport(handle), compression=False) as sdk:
            client._sdk, client._sdk_key = sdk, "sk-test"
            args = ("refunds", "--model", "jev-latest")
            code, out = self.main(*args, "--format", "json", client=client)
            self.assertEqual(code, 0, out)
            [summary] = json.loads(out)["checks"]
            self.assertEqual(summary["model"], "jev-latest")
            self.assertEqual(summary["answered_by"], ["jev-1.14.0", "jev-1.15.0"])
            self.assertEqual(summary["tuned_on"], "jev-1.13.0")
            self.assertEqual(summary["unreported_model_rows"], 1)
            code, out = self.main(*args, "--format", "github", client=client)
            self.assertEqual(code, 0, out)
            self.assertIn("asked jev-latest · reported jev-1.14.0, jev-1.15.0 · tuned on jev-1.13.0", out)
            self.assertIn("1 answered row without a reported version", out)
            self.assertNotIn("jev-preview", out)

    def test_ci_never_attributes_answers_to_the_requested_version_as_a_fallback(self):
        self.save()
        client = JevClient(Settings(environ={"TYPESAFE_API_KEY": "sk-test"}, env_file=self.dir / ".env"))

        def handle(request):
            text = json.loads(request.content)["state"]["text"]
            body = {
                "answers": fake_answers(Q, {"refund": ROWS[text][0]}),
                "usage": {"input_tokens": 100, "output_tokens": 4},
            }
            if text != "Charged twice, refund me":
                body["model"] = "jev-1.14.0"
            return httpx2.Response(200, json=body)

        with TypeSafeClient(api_key="sk-test", transport=httpx2.MockTransport(handle), compression=False) as sdk:
            client._sdk, client._sdk_key = sdk, "sk-test"
            code, out = self.main("refunds", "--format", "json", client=client)
            self.assertEqual(code, 0, out)
            [summary] = json.loads(out)["checks"]
            self.assertEqual(summary["model"], "jev-1.13.0")
            self.assertEqual(summary["answered_by"], ["jev-1.14.0"])
            self.assertEqual(summary["unreported_model_rows"], 1)
            code, out = self.main("refunds", client=client)
            self.assertEqual(code, 0, out)
            self.assertIn("asked jev-1.13.0, reported jev-1.14.0", out)
            self.assertIn("1 answered row without a reported version", out)

    def test_failed_export_preserves_previous_report(self):
        destination = self.dir / "report.json"
        destination.write_bytes(b"previous report")
        before = set(self.dir.iterdir())

        def interrupted_write(data, stream, **kwargs):
            stream.write("{")
            raise OSError("disk full")

        with patch.object(json, "dump", interrupted_write):
            self.assertFalse(check_script.write_report(str(destination), [], plain_text=False))
        self.assertEqual(destination.read_bytes(), b"previous report")
        self.assertEqual(set(self.dir.iterdir()), before)

    def test_report_cannot_replace_saved_dataset(self):
        self.save()
        dataset = workbench.datasets_dir() / "refunds.json"
        original = dataset.read_bytes()
        for output_format in ("text", "json", "github"):
            with self.subTest(output_format=output_format):
                client = self.configured()
                code, out = self.main("refunds", "--out", str(dataset), "--format", output_format, client=client)
                self.assertEqual(dataset.read_bytes(), original)
                self.assertEqual(client.calls, [])
                self.assertEqual(code, 2, out)
                if output_format == "json":
                    result = json.loads(out)
                    self.assertEqual(result["error"], "invalid_report_path")
                    self.assertEqual(result["not_run"], ["refunds"])
                else:
                    self.assertIn("--out", out)

    def test_report_path_respects_filesystem_case_sensitivity(self):
        self.save()
        upper = self.dir / "DATASETS"
        upper.mkdir(exist_ok=True)
        destination = upper / "report.json"
        client = self.configured()
        code, out = self.main("refunds", "--out", str(destination), client=client)
        if upper.samefile(workbench.datasets_dir()):
            self.assertEqual(code, 2, out)
            self.assertEqual(client.calls, [])
            self.assertFalse(destination.exists())
        else:
            self.assertEqual(code, 0, out)
            self.assertEqual(json.loads(destination.read_text())[0]["id"], "refunds")

    def test_unwritable_detailed_report_preserves_the_check_results(self):
        self.save()
        destination = self.dir / "private-report-directory"
        destination.mkdir()
        for output_format in ("text", "json", "github"):
            with self.subTest(output_format=output_format), redirect_stderr(io.StringIO()) as err:
                code, out = self.main("--format", output_format, "--out", str(destination), client=self.configured())
                self.assertEqual(code, 2, out)
                if output_format == "json":
                    report = json.loads(out)
                    self.assertEqual((report["status"], report["error"]), ("error", "report_write_failed"))
                    self.assertEqual(report["passed"], 1)
                    self.assertEqual(report["checks"][0]["status"], "pass")
                elif output_format == "github":
                    self.assertIn("::notice title=Jev Workbench check::refunds: PASS", out)
                    self.assertIn(
                        "::error title=Jev Workbench check::1 of 1 checks passed. Could not write the detailed report.",
                        out,
                    )
                else:
                    self.assertIn("1 of 1 checks passed", out)
                    self.assertIn("Could not write the detailed report", err.getvalue())
                self.assertNotIn(destination.name, out)

    def test_ci_preflight_errors_and_mode_validation_make_no_model_calls(self):
        code, out = self.main("--format", "json")
        self.assertEqual(code, 2, out)
        self.assertEqual(json.loads(out)["error"], "no_checks")
        self.save()
        client = self.configured()
        unknown = "missing%\r\nname"
        code, out = self.main("refunds", unknown, "--format", "github", client=client)
        self.assertEqual(code, 2, out)
        self.assertEqual(len(out.splitlines()), 1)
        self.assertIn("Not run: refunds, missing%25%0D%0Aname", out)
        code, out = self.main("refunds", unknown, "--format", "json", client=client)
        selection = json.loads(out)
        self.assertEqual((code, selection["unknown_ids"], selection["not_run"]), (2, [unknown], ["refunds", unknown]))
        client.configured = False
        code, out = self.main("--format", "json", client=client)
        self.assertEqual(code, 2, out)
        self.assertEqual(json.loads(out)["error"], "missing_key")
        code, out = self.main("--format", "github", client=client)
        self.assertEqual(code, 2, out)
        self.assertIn("Not run: refunds", out)
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as err:
            self.main("--format", "json", "--estimate", client=client)
        self.assertEqual(err.exception.code, 2)
        self.assertEqual(client.calls, [])

    def test_ci_identifies_unattempted_checks_after_terminal_error(self):
        self.save()
        summaries = checks.listed()
        with (
            patch.object(checks, "listed", return_value=[*summaries, dict(summaries[0], id="later")]),
            patch.object(checks, "run", side_effect=JevError("private diagnostic")),
        ):
            code, out = self.main("refunds", "later", "--format", "json", client=self.configured())
            report = json.loads(out)
            self.assertEqual((code, report["total"], report["not_run"]), (2, 2, ["later"]))
            self.assertEqual(report["checks"], [{"id": "refunds", "status": "error"}])
            self.assertNotIn("private diagnostic", out)
            code, out = self.main("refunds", "later", "--format", "github", client=self.configured())
            self.assertEqual(code, 2, out)
            self.assertIn("0 of 2 checks passed. Not run: later", out)
            self.assertNotIn("private diagnostic", out)

    def test_interrupt_keeps_completed_and_unstarted_checks_in_ci_summary(self):
        self.save()
        [first] = checks.listed()
        ids = ["refunds", "interrupted", "later"]
        for fmt in ("json", "github"):
            with (
                patch.object(checks, "listed", return_value=[dict(first, id=i) for i in ids]),
                patch.object(checks, "run", side_effect=[{"id": "refunds", "status": "pass"}, KeyboardInterrupt()]),
            ):
                code, out = self.main(*ids, "--format", fmt, client=self.configured())
            self.assertEqual(code, 130)
            if fmt == "json":
                report = json.loads(out)
                self.assertEqual([r["id"] for r in report["checks"]], ids[:2])
                self.assertEqual([r["status"] for r in report["checks"]], ["pass", "error"])
                self.assertIs(report["checks"][1]["interrupted"], True)
                self.assertEqual(report["not_run"], ["later"])
            else:
                self.assertIn("interrupted: ERROR · interrupted by user", out)
                self.assertIn("1 of 3 checks passed. Not run: later", out)

    def test_ci_describes_invalid_labels_without_printing_rows_or_label_values(self):
        self.save()
        dataset = workbench.load_dataset("refunds")
        dataset["rows"][0]["_expect"]["refund"] = "private invalid label"
        workbench.write_dataset(dataset)
        code, out = self.main("--format", "github", client=self.configured())
        self.assertEqual(code, 2, out)
        self.assertIn("rows with invalid labels: 1", out)
        self.assertNotIn("private invalid label", out)
        self.assertNotIn(dataset["rows"][0]["text"], out)
        code, out = self.main("--format", "json", client=self.configured())
        self.assertEqual(code, 2, out)
        self.assertEqual(json.loads(out)["checks"][0]["invalid_labels"], 1)
        self.assertNotIn("private invalid label", out)
        self.assertNotIn(dataset["rows"][0]["text"], out)

    def test_ci_slice_errors_explain_partial_and_entirely_unanswered_slices(self):
        self.save()
        rows = results([(0.98, True), (0.98, "private label"), (0.98, True), (0.98, True)])
        for row in rows:
            row["row"] = {"channel": "private selector"}
        rows[2]["answers"] = {}
        rows[3].pop("answers")
        target = {"field": "channel", "value": "private selector", "min_accuracy": 1, "min_coverage": 1}
        check = checks.validate_check(dict(CHECK, slice_targets=[target]), Q)
        for sample, expected in [
            (rows, "3 of 4 rows answered · rows with unreadable gated answers: 1 · rows with invalid labels: 1"),
            (rows[3:], "0 of 1 rows answered · no fully labeled rows could be scored"),
        ]:
            report = dict(checks.evaluate(sample, check), id="refunds")
            with patch.object(checks, "run", return_value=report):
                code, out = self.main("refunds", "--format", "github", client=self.configured())
            self.assertEqual(code, 2, out)
            self.assertIn("required slice 1: ERROR · " + expected, out)
            self.assertNotIn("private", out)

    def test_github_distinguishes_lower_bound_from_observed_accuracy(self):
        self.save(check=dict(CHECK, bound="lower"))
        code, out = self.main("--format", "github", client=self.configured())
        self.assertEqual(code, 1, out)
        self.assertIn("accuracy (95%25 lower bound)", out)


if __name__ == "__main__":
    unittest.main()
