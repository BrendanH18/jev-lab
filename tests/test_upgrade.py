"""Upgrade: ask a check's tuned-on version and a candidate the same rows, and say whether the check can move.
No key, no network."""

import io
import json
import shutil
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import check as check_script  # noqa: E402
from helpers import FakeClient, fake_answers  # noqa: E402
from jev import checks, policy, upgrade, workbench  # noqa: E402
from jev.client import JevClient, JevError  # noqa: E402
from jev.config import Settings  # noqa: E402
from jev.workbench import WorkbenchError  # noqa: E402

Q = {
    "dept": {
        "type": "choice",
        "instructions": "Which team?",
        "criteria": {"billing": "money", "tech": "bugs", "other": None},
    },
    "refund": {"type": "noul", "instructions": "Does the sender want money back?"},
}
SPEC = {
    "gates": {"dept": 0.5, "refund": 0.6},
    "signal": "confidence",
    "bound": "estimate",
    "model": "jev-1.14.0",
    "tuned_on": "jev-1.14.0",
    "min_accuracy": 0.9,
    "min_coverage": 0.5,
}


class VersionClient(FakeClient):
    """Answers as `answers[model](text)` says, and reports the model it was asked as the one that answered,
    as a versioned id does. `answered` overrides that, for an alias."""

    def __init__(self, answers, answered=None):
        super().__init__()
        self.answers = answers
        self.answered = answered or {}

    def system_one(self, state, questions, assets=None, model=None):
        one = FakeClient(lambda st, qs: self.answers[model](st["text"]))  # both versions are asked at the same time
        res = one.system_one(state, questions, assets, model)
        self.calls += one.calls
        self.models += one.models
        res.model = self.answered.get(model, model)
        res.response["model"] = res.model
        return res


def same(text):
    return {"dept": "billing", "refund": 0.98 if "refund" in text else 0.02}


def unsure(text):
    """Right as often as `same`, but P(refund) 0.75 or 0.25: confidence 0.5, under the 0.6 gate."""
    return {"dept": "billing", "refund": 0.75 if "refund" in text else 0.25}


def wrong(text):
    """Confident and wrong on every refund row."""
    return {"dept": "billing", "refund": 0.02}


class Temp(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self._orig = workbench.WORKBENCH_DIR
        workbench.WORKBENCH_DIR = self.dir
        rows = [
            json.dumps(
                {
                    "text": ("refund %d" if i % 2 else "thanks %d") % i,
                    "_expect": {"dept": "billing", "refund": bool(i % 2)},
                }
            )
            for i in range(20)
        ]
        workbench.save_dataset({"name": "Tickets", "rows": "\n".join(rows), "questions": Q})
        checks.save_check("tickets", SPEC)

    def tearDown(self):
        workbench.WORKBENCH_DIR = self._orig
        shutil.rmtree(self.dir, ignore_errors=True)


class SearchTests(unittest.TestCase):
    def test_search_tunes_for_any_target(self):
        levels = [[90]] * 8 + [[40]] * 2
        right = [True] * 8 + [False, True]
        self.assertEqual(policy.search(levels, right, "estimate", (0.85,)), [[0]], "9 of 10 right reaches 85%")
        self.assertEqual(policy.search(levels, right, "estimate", (0.95,)), [[41]])
        self.assertEqual(len(policy.search(levels, right)), 3, "TARGETS by default")


class RunTests(Temp):
    def test_retune_explains_unavailable_grouped_cross_validation(self):
        answer = FakeClient().system_one({"text": "thanks"}, Q).answers
        results = [
            {
                "index": i,
                "row": {"text": "same", "channel": "email"} if i % 2 else {"channel": "email", "text": "same"},
                "answers": answer,
                "expect": {"dept": "billing", "refund": False},
            }
            for i in range(20)
        ]
        report = upgrade.retune(SPEC, checks.read(results, SPEC))
        self.assertIsNone(report["unseen"])
        self.assertIn("distinct labeled inputs", report["holdout_problem"])

    def test_retune_accepts_a_check_that_allows_no_mistakes(self):
        results = [
            {
                "index": i,
                "row": {"text": "ticket %d" % i},
                "answers": FakeClient().system_one({"text": "ticket"}, Q).answers,
                "expect": {"dept": "other", "refund": False},
            }
            for i in range(20)
        ]
        for bound in ("estimate", "lower"):
            with self.subTest(bound=bound):
                check = dict(SPEC, min_accuracy=1.0, bound=bound)
                report = upgrade.retune(check, checks.read(results, check))
                self.assertIsNone(report["problem"])
                self.assertEqual(report["gates"] is None, bound == "lower", "a lower bound never reaches 100%")

    def test_upgrade_proposals_require_refitting_answer_sets(self):
        fitted = {"dept": {"cut": 0.2, "coverage": 0.9}}
        for candidate, proposal in ((same, "saved"), (unsure, "retuned")):
            with self.subTest(proposal=proposal):
                checks.save_check("tickets", dict(SPEC, answer_sets=fitted))
                fake = VersionClient({"jev-1.14.0": same, "jev-1.15.0": candidate})
                rep = upgrade.run(fake, "tickets", "jev-1.15.0")
                self.assertIsNotNone(rep["proposals"][proposal])
                self.assertNotIn("answer_sets", rep["proposals"][proposal])
                self.assertIn("Refit Answer sets", " ".join(rep["notes"]))
                self.assertEqual(
                    workbench.load_dataset("tickets")["check"]["answer_sets"],
                    fitted,
                    "trying a candidate never changes the saved check",
                )

    def test_slice_failure_blocks_upgrade_even_when_overall_targets_pass(self):
        targets = [{"field": "text", "value": "refund 1", "min_accuracy": 1, "min_coverage": 1}]
        checks.save_check("tickets", dict(SPEC, slice_targets=targets))
        fake = VersionClient(
            {"jev-1.14.0": same, "jev-1.15.0": lambda text: wrong(text) if text == "refund 1" else same(text)}
        )
        rep = upgrade.run(fake, "tickets", "jev-1.15.0")
        self.assertEqual(rep["verdict"], "stay")
        self.assertTrue(rep["candidate"]["targets"]["accuracy"]["ok"])
        self.assertEqual(rep["candidate"]["slice_targets"][0]["status"], "fail")
        self.assertEqual(rep["retuned"]["report"]["slice_targets"][0]["status"], "fail")
        self.assertEqual(rep["proposals"], {"saved": None, "retuned": None})

    def test_upgrade_preserves_slice_configuration_in_saved_and_retuned_proposals(self):
        targets = [{"field": "text", "value": "refund 1", "min_accuracy": 1, "min_coverage": 1}]
        for candidate, proposal in ((same, "saved"), (unsure, "retuned")):
            with self.subTest(proposal=proposal):
                checks.save_check("tickets", dict(SPEC, slice_targets=targets))
                fake = VersionClient({"jev-1.14.0": same, "jev-1.15.0": candidate})
                rep = upgrade.run(fake, "tickets", "jev-1.15.0")
                saved = rep["proposals"][proposal]
                self.assertEqual(saved["slice_targets"], targets)
                checks.save_check("tickets", saved)
                self.assertEqual(workbench.load_dataset("tickets")["check"]["slice_targets"], targets)
                self.assertEqual(rep["calls"], 40, "slice evaluation makes no extra calls")

    def test_the_same_answers_keep_the_saved_thresholds(self):
        fake = VersionClient({"jev-1.14.0": same, "jev-1.15.0": same})
        rep = upgrade.run(fake, "tickets", "jev-1.15.0")
        asked = sorted((state["text"], model) for (state, _), model in zip(fake.calls, fake.models))
        texts = sorted(row["text"] for row in workbench.load_dataset("tickets")["rows"])
        versions = ("jev-1.14.0", "jev-1.15.0")
        self.assertEqual(asked, [(t, v) for t in texts for v in versions], "every row, asked of each version")
        self.assertEqual(rep["verdict"], "keep", rep["reasons"])
        self.assertEqual((rep["current"]["status"], rep["candidate"]["status"]), ("pass", "pass"))
        self.assertEqual(rep["paired"]["both_right"], 20)
        self.assertEqual(rep["paired"]["p"], 1.0)
        self.assertEqual([q["changed"] for q in rep["changed"]["questions"]], [0, 0])
        saved = rep["proposals"]["saved"]
        self.assertEqual(
            (saved["gates"], saved["model"], saved["tuned_on"]), (SPEC["gates"], "jev-1.15.0", "jev-1.15.0")
        )
        self.assertEqual((saved["min_accuracy"], saved["min_coverage"]), (0.9, 0.5), "the targets stay")
        self.assertNotIn("saved_at", saved)
        self.assertEqual(rep["calls"], 40)
        self.assertEqual(rep["sides"]["candidate"]["answered_by"], ["jev-1.15.0"])
        checks.save_check("tickets", saved)  # the page saves it through the ordinary endpoint
        self.assertEqual(workbench.load_dataset("tickets")["check"]["tuned_on"], "jev-1.15.0")

    def test_less_confident_answers_need_new_thresholds(self):
        fake = VersionClient({"jev-1.14.0": same, "jev-1.15.0": unsure})
        rep = upgrade.run(fake, "tickets", "jev-1.15.0")
        self.assertEqual(rep["verdict"], "retune", rep["reasons"])
        self.assertEqual(rep["candidate"]["status"], "fail", "the 0.6 refund gate automates nothing now")
        self.assertIsNone(rep["proposals"]["saved"])
        gates = rep["proposals"]["retuned"]["gates"]
        self.assertLessEqual(gates["refund"], 0.5)
        self.assertEqual(rep["retuned"]["report"]["status"], "pass")
        self.assertEqual(rep["retuned"]["unseen"]["folds"], 5)
        self.assertEqual(rep["retuned"]["unseen"]["accuracy"], 1.0)
        self.assertEqual([q["changed"] for q in rep["changed"]["questions"]], [0, 0], "same answers, less sure")

    def test_wrong_answers_stay_on_the_tuned_version(self):
        fake = VersionClient({"jev-1.14.0": same, "jev-1.15.0": wrong})
        rep = upgrade.run(fake, "tickets", "jev-1.15.0")
        self.assertEqual(rep["verdict"], "stay")
        self.assertEqual(rep["proposals"], {"saved": None, "retuned": None})
        p = rep["paired"]
        self.assertEqual((p["both_right"], p["current_only"], p["candidate_only"], p["both_wrong"]), (10, 10, 0, 0))
        self.assertLess(p["p"], 0.01)
        self.assertEqual((p["current"]["accuracy"], p["candidate"]["accuracy"]), (1.0, 0.5))
        refund = rep["changed"]["questions"][1]
        self.assertEqual((refund["qid"], refund["changed"], refund["rows"]), ("refund", 10, 20))
        self.assertEqual(rep["changed"]["rows_total"], 10)
        self.assertEqual(rep["changed"]["rows"][0]["changed"], {"refund": {"current": "yes", "candidate": "no"}})

    def test_an_alias_is_pinned_to_the_version_that_answered(self):
        fake = VersionClient({"jev-1.14.0": same, "jev-latest": same}, answered={"jev-latest": "jev-1.15.0"})
        rep = upgrade.run(fake, "tickets", "jev-latest")
        self.assertEqual(rep["sides"]["candidate"]["model"], "jev-latest")
        self.assertEqual(rep["proposals"]["saved"]["model"], "jev-1.15.0")

    def test_both_sides_answered_by_one_version_is_noted(self):
        fake = VersionClient({"jev-1.14.0": same, "jev-latest": same}, answered={"jev-latest": "jev-1.14.0"})
        rep = upgrade.run(fake, "tickets", "jev-latest")
        self.assertIn("reflect run-to-run variation", " ".join(rep["notes"]))

    def test_candidate_pin_requires_every_answer_to_report_the_same_version(self):
        version, other = "jev-1.15.0", "jev-1.16.0"
        profiles = (
            (version, None, None, same, [], 20, "error"),
            (version, "jev-preview", "jev-preview", same, ["jev-preview"], 20, "error"),
            (version, version, None, same, [version], 1, "error"),
            (version, version, "jev-preview", unsure, [version, "jev-preview"], 1, "error"),
            ("jev-latest", version, other, same, [version, other], 0, "error"),
            ("jev-latest", version, version, same, [version], 0, "keep"),
            (version, other, other, unsure, [other], 0, "retune"),
        )
        for model, reported, first, picks, answered_by, unreported, verdict in profiles:
            with self.subTest(model=model, reported=reported, first=first, verdict=verdict):
                client = JevClient(Settings(environ={"TYPESAFE_API_KEY": "sk-test"}, env_file=self.dir / ".env"))

                def response(payload):
                    text = payload["state"]["text"]
                    candidate = payload["model"] == model
                    version_id = (first if text == "thanks 0" else reported) if candidate else "jev-1.14.0"
                    body = {"answers": fake_answers(payload["questions"], (picks if candidate else same)(text))}
                    if version_id is not None:
                        body["model"] = version_id
                    return body

                with patch.object(client, "_post_system_one", side_effect=response) as transport:
                    rep = upgrade.run(client, "tickets", model)
                self.assertEqual((rep["calls"], transport.call_count), (40, 40))
                side = rep["sides"]["candidate"]
                self.assertEqual(
                    (side["model"], side["answered_by"], side["unreported_model_rows"]),
                    (model, answered_by, unreported),
                )
                self.assertEqual(rep["verdict"], verdict)
                if verdict == "error":
                    self.assertIn("no one version to pin", rep["reasons"][-1])
                    self.assertEqual(rep["proposals"], {"saved": None, "retuned": None})
                else:
                    proposal = rep["proposals"]["saved" if verdict == "keep" else "retuned"]
                    self.assertEqual((proposal["model"], proposal["tuned_on"]), (reported, reported))
                with redirect_stdout(out := io.StringIO()):
                    check_script.print_upgrade(rep)
                self.assertIn(f"asked {model}, reported " + (", ".join(answered_by) or "none"), out.getvalue())
                self.assertEqual("The candidate side has" in out.getvalue(), bool(unreported))

    def test_a_partial_current_version_does_not_imply_both_sides_match(self):
        client = JevClient(Settings(environ={"TYPESAFE_API_KEY": "sk-test"}, env_file=self.dir / ".env"))

        def response(payload):
            text = payload["state"]["text"]
            body = {"answers": fake_answers(payload["questions"], same(text))}
            if payload["model"] == "jev-latest" or text != "thanks 0":
                body["model"] = "jev-1.14.0"
            return body

        with patch.object(client, "_post_system_one", side_effect=response):
            rep = upgrade.run(client, "tickets", "jev-latest")
        self.assertEqual(rep["verdict"], "keep")
        self.assertEqual(rep["proposals"]["saved"]["model"], "jev-1.14.0")
        self.assertEqual(rep["sides"]["current"]["unreported_model_rows"], 1)
        self.assertNotIn("reflect run-to-run variation", " ".join(rep["notes"]))

    def test_a_run_makes_no_more_calls_once_it_stops(self):
        class Broke(FakeClient):
            def system_one(self, *a, **kw):
                self.calls.append(a)
                time.sleep(0.02)
                raise JevError("Budget reached", 402)

        broke = Broke()
        rep = upgrade.run(broke, "tickets", "jev-1.15.0")
        self.assertEqual(rep["verdict"], "error")
        self.assertIn("stopped early: Budget reached", rep["reasons"][0])
        self.assertLessEqual(len(broke.calls), 8, "only the calls already in flight")

    def test_a_budget_stop_leaves_both_versions_with_the_same_rows(self):
        class Budget(VersionClient):
            def system_one(self, *a, **kw):
                if len(self.calls) == 11:
                    raise JevError("Budget reached", 402)
                return super().system_one(*a, **kw)

        fake = Budget({"jev-1.14.0": same, "jev-1.15.0": same})
        with patch.object(workbench, "BULK_CONCURRENCY", 1):
            rep = upgrade.run(fake, "tickets", "jev-1.15.0")
        self.assertEqual((rep["verdict"], rep["calls"], rep["paired"]["rows"]), ("error", 11, 5))
        self.assertEqual([rep["sides"][s]["completed"] for s in upgrade.SIDES], [6, 5])
        self.assertAlmostEqual(rep["cost_usd"], sum(rep["sides"][s]["cost_usd"] for s in upgrade.SIDES))
        self.assertEqual(rep["input_tokens"], 11_000)
        self.assertEqual(rep["proposals"], {"saved": None, "retuned": None})
        reasons = " ".join(rep["reasons"])
        for side, missing in (("version the check was tuned on", 14), ("candidate", 15)):
            self.assertIn("The run of the %s: The run stopped early: Budget reached" % side, reasons)
            self.assertIn("The run of the %s: %d of 20 rows got no answer" % (side, missing), reasons)

    def test_rejects(self):
        fake = VersionClient({"jev-1.14.0": same})
        with self.assertRaisesRegex(WorkbenchError, "Name the model to try"):
            upgrade.run(fake, "tickets", " ")
        with self.assertRaisesRegex(WorkbenchError, "tuned on jev-1.14.0 already"):
            upgrade.run(fake, "tickets", "jev-1.14.0")
        checks.remove_check("tickets")
        with self.assertRaisesRegex(WorkbenchError, "has no check"):
            upgrade.run(fake, "tickets", "jev-1.15.0")
        self.assertEqual(fake.calls, [])


class ScriptTests(Temp):
    def main(self, *argv, client=None):
        out = io.StringIO()
        with patch.object(check_script, "JevClient", lambda: client), redirect_stdout(out):
            code = check_script.main(list(argv))
        return code, out.getvalue()

    @staticmethod
    def configured(candidate):
        fake = VersionClient({"jev-1.14.0": same, "jev-1.15.0": candidate})
        fake.configured, fake.backend = True, "fake"
        fake.guard = type(
            "G", (), {"snapshot": lambda self: {"live_calls": len(fake.calls), "input_tokens": 0, "spent_usd": 0.0}}
        )()
        return fake

    def test_exit_status_follows_the_verdict(self):
        code, out = self.main("--upgrade-to", "jev-1.15.0", client=self.configured(same))
        self.assertEqual(code, 0, out)
        self.assertIn("KEEP", out)
        code, out = self.main("tickets", "--upgrade-to", "jev-1.15.0", client=self.configured(unsure))
        self.assertEqual(code, 0, out)
        self.assertIn("RETUNE", out)
        self.assertIn("retuned gate: dept>=", out)
        out_file = self.dir / "upgrade.json"
        code, out = self.main("--upgrade-to", "jev-1.15.0", "--out", str(out_file), client=self.configured(wrong))
        self.assertEqual(code, 1, out)
        self.assertIn("STAY", out)
        self.assertEqual(json.loads(out_file.read_text())[0]["verdict"], "stay")
        self.assertEqual(
            workbench.load_dataset("tickets")["check"]["tuned_on"], "jev-1.14.0", "the script never moves it"
        )

    def test_unwritable_report_preserves_the_upgrade_summary(self):
        with redirect_stderr(io.StringIO()) as err:
            code, out = self.main("--upgrade-to", "jev-1.15.0", "--out", str(self.dir), client=self.configured(same))
        self.assertEqual(code, 2, out)
        self.assertIn("KEEP", out)
        self.assertIn("40 live calls", out)
        self.assertIn("Could not write the detailed report", err.getvalue())

    def test_upgrade_report_cannot_create_a_file_in_dataset_history(self):
        history = workbench.datasets_dir() / ".history"
        archive = self.dir / "archive"
        history.rename(archive)
        history.symlink_to(archive, target_is_directory=True)
        for folder in (history, archive):
            with self.subTest(folder=folder):
                destination = folder / "report.json"
                client = self.configured(same)
                code, out = self.main("--upgrade-to", "jev-1.15.0", "--out", str(destination), client=client)
                self.assertEqual(code, 2, out)
                self.assertIn("--out", out)
                self.assertEqual(client.calls, [])
                self.assertFalse(destination.exists())

    def test_rejects_the_ignored_model_override_for_runs_and_estimates(self):
        for mode in ([], ["--estimate"]):
            with (
                self.subTest(mode=mode),
                redirect_stderr(io.StringIO()) as err,
                patch.object(check_script, "JevClient", side_effect=AssertionError("Unexpected client creation")),
            ):
                with self.assertRaises(SystemExit) as exit_error:
                    check_script.main([*mode, "--upgrade-to", "jev-1.15.0", "--model", "jev-1.13.0"])
                self.assertEqual(exit_error.exception.code, 2)
                message = err.getvalue().splitlines()[-1]
                self.assertIn("--model", message)
                self.assertIn("--upgrade-to", message)

    def test_errors_exit_2(self):
        code, out = self.main("--upgrade-to", "jev-1.14.0", client=self.configured(same))
        self.assertEqual((code, "already" in out), (2, True), out)
        nokey = self.configured(same)
        nokey.configured = False
        code, out = self.main("--upgrade-to", "jev-1.15.0", client=nokey)
        self.assertEqual((code, "No API key" in out), (2, True))
        code, out = self.main("--upgrade-to", "jev-1.15.0", "--drift", "x.jsonl", client=self.configured(same))
        self.assertEqual((code, "one at a time" in out), (2, True), out)


if __name__ == "__main__":
    unittest.main()
