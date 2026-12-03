"""Exercise the live validator's CLI with offline model answers."""

import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

from helpers import fake_answers  # noqa: E402
from jev.client import JevError  # noqa: E402
from jev.config import Settings  # noqa: E402
from scripts import validate  # noqa: E402


REVIEW_TOPICS = {
    row["review"]["text"]: row["_expect"]["topic"]
    for row in validate.workbench.parse_rows((validate.SAMPLES_DIR / "reviews.jsonl").read_text(encoding="utf-8"))
}


def passing_picks(state, questions):
    if isinstance(state, str):
        return {"department": "billing", "is_urgent": 0.9}
    if "intent" in questions and "talks_to_ai" in questions:
        return {"intent": "praising"}
    if "tool" in questions and "request" in state:
        return {"tool": "send_info", "info.template": "brewing_guide", "info.customer": "luis_ortega"}
    if "dispatch.tool" in questions and "Toronto" in state["message"]["body"]:
        return {"dispatch.tool": "send_info", "dispatch.info.template": "shipping_times"}
    if "q0.where" in questions:
        document = state["document"].splitlines()
        return {
            "q0.where": next(line[:4] for line in document if "Service animals are always welcome" in line),
            "q0.exists": 0.95,
        }
    if "department" in questions:
        return {"department": "shipping" if "late" in state["text"] else "billing"}
    if "latest_customer_message" in state:
        return {"intent": "shipping_times", "resolved": 0.99 if len(state["conversation"]) == 3 else 0.02}
    if "damage_visible" in questions:
        return {
            "shows_item": 0.95,
            "damage_visible": 0.92,
            "matches_note": 0.9,
            "severity": 2.6,
            "damage_kind": "torn_or_open",
        }
    if "review" in state:
        return {"topic": REVIEW_TOPICS.get(state["review"]["text"], "cafe_service"), "tone": 3.9, "about_us": 0.97}
    if state.get("player_question") == "giraffe":
        return {"names_a_guess": 0.99, "guess_matches": 0.99}
    return {}


class ValidateCliTests(unittest.TestCase):
    def setUp(self):
        fixtures = [
            (validate, "INBOX", [validate.INBOX[3], validate.INBOX[-3]]),
            (validate.hello, "EXAMPLES", validate.hello.EXAMPLES[1:2]),
            (validate, "COMMAND_LABELS", dict([list(validate.COMMAND_LABELS.items())[-1]])),
            (validate.find, "SAMPLE_LABELS", dict([list(validate.find.SAMPLE_LABELS.items())[0]])),
            (validate.examples, "EXAMPLES", validate.examples.EXAMPLES[:1]),
            (validate.claims, "EXAMPLES", validate.claims.EXAMPLES[:1]),
            (validate.counter, "EXAMPLES", validate.counter.EXAMPLES[:1]),
            (validate.reviews, "EXAMPLES", validate.reviews.EXAMPLES[:1]),
        ]
        for module, name, value in fixtures:
            patcher = patch.object(module, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        patcher = patch.object(
            validate.workbench,
            "load_sample_rows",
            return_value=[
                {"text": "Coffee is late", "_expect": {"department": "shipping"}},
                {"text": "Charged twice", "_expect": {"department": "billing"}},
            ],
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def cli(
        self,
        *args,
        picker=passing_picks,
        drop_answer=None,
        rpm=120,
        model="jev-latest",
        names=("jev-latest", "jev-preview", "jev-1.14.0", "jev-1.13.0"),
        answered_by="jev-1.14.0",
    ):
        def answer(_client, payload):
            state, questions = payload["state"], payload["questions"]
            answers = fake_answers(questions, picker(state, questions))
            if drop_answer:
                answers.pop(drop_answer(state, questions), None)
            return {"model": answered_by, "answers": answers, "usage": {"input_tokens": 1000}}

        stdout = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp, redirect_stdout(stdout):
            settings = Settings(
                environ={"TYPESAFE_API_KEY": "sk-test", "JEV_LAB_RPM": str(rpm), "TYPESAFE_DEFAULT_MODEL": model},
                env_file=Path(tmp) / ".env",
            )
            with (
                patch.object(validate, "Settings", return_value=settings),
                patch.object(validate.JevClient, "_post_system_one", answer),
                patch.object(validate.JevClient, "models", return_value={"models": [{"name": name} for name in names]}),
                patch.object(validate, "JevClient", return_value=validate.JevClient(settings)),
            ):
                status = validate.main(list(args))
        return status, stdout.getvalue()

    def test_strict_passes_a_completed_run_with_matching_scenarios(self):
        code, output = self.cli("--strict")
        self.assertEqual(code, 0, output)
        self.assertIn("17 matched, 0 missed, 0 incomplete", output)
        self.assertIn("department    ok accuracy 100% on 2 labeled (most common label  50%)", output)
        self.assertIn("Models reported by responses: jev-1.14.0", output)

    def test_strict_stops_before_paid_calls_for_unknown_jev_names(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "report.json"
            code, output = self.cli("--strict", "--out", str(path), names=("jev-latest", "jev-2.0.0", "jev-nightly"))
            report = json.loads(path.read_text())
        self.assertEqual(code, 2, output)
        self.assertIn("Update the Jev alias and input price tables for: jev-2.0.0, jev-nightly", output)
        self.assertIn("0 live calls", output)
        self.assertEqual(report["stopped"], "Update the Jev alias and input price tables for: jev-2.0.0, jev-nightly")
        self.assertEqual(report["validation"], {"matched": 0, "missed": 0, "incomplete": 1})
        self.assertEqual(report["usage"], {"live_calls": 0, "input_tokens": 0, "spent_usd": 0})

    def test_aborted_strict_report_records_reason_and_propagates_failure(self):
        for error, reason in [(KeyboardInterrupt(), "KeyboardInterrupt"), (KeyError("answers"), "KeyError: 'answers'")]:
            with self.subTest(reason=reason), tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "report.json"
                with patch.object(validate, "run", side_effect=error), self.assertRaises(type(error)):
                    self.cli("--strict", "--out", str(path))
                report = json.loads(path.read_text())
                self.assertEqual(report["stopped"], reason)
                self.assertEqual(report["validation"]["incomplete"], 1)

    def test_strict_uses_the_response_to_verify_alias_targets(self):
        for answered, reason in [
            ("jev-1.13.0", "jev-latest expected jev-1.14.0 and reported jev-1.13.0"),
            ("jev-2.0.0", "Add jev-2.0.0 to the Jev input price table"),
            ("jev-latest", "jev-latest did not report a versioned model in the response"),
            (None, "jev-latest did not report a versioned model in the response"),
        ]:
            with self.subTest(answered=answered):
                code, output = self.cli("--strict", names=("jev-latest", "jev-preview"), answered_by=answered)
                self.assertEqual(code, 2, output)
                self.assertIn(reason, output)

    def test_strict_requires_the_pinned_model_version(self):
        code, output = self.cli("--strict", model="jev-1.13.0")
        self.assertEqual(code, 2, output)
        self.assertIn("jev-1.13.0 expected jev-1.13.0 and reported jev-1.14.0", output)
        code, output = self.cli("--strict", model="jev-1.14")
        self.assertEqual(code, 0, output)

    def test_strict_fails_on_a_mismatched_example_and_keeps_the_report(self):
        calls = 0

        def pick(state, questions):
            nonlocal calls
            calls += 1
            return {"department": "technical"} if isinstance(state, str) else passing_picks(state, questions)

        code, output = self.cli(picker=pick)
        self.assertEqual(code, 0, output)
        self.assertNotIn("Strict validation", output)
        calls = 0
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "report.json"
            code, output = self.cli("--strict", "--out", str(path), picker=pick)
            self.assertEqual(code, 1, output)
            self.assertIn("16 matched, 1 missed, 0 incomplete", output)
            report = json.loads(path.read_text())
            self.assertEqual(report["examples"]["failed"], 1)
            self.assertEqual(report["models"]["answered_by"], ["jev-1.14.0"])
            self.assertEqual(report["validation"], {"matched": 16, "missed": 1, "incomplete": 0})
            self.assertGreater(calls, 1)
            self.assertEqual(report["usage"]["live_calls"], calls)
            self.assertEqual(report["usage"]["input_tokens"], 1000 * calls)
            self.assertAlmostEqual(report["usage"]["spent_usd"], calls * 1000 * 0.042 / 1_000_000, places=12)

    def test_strict_fails_when_any_demo_answers_wrongly(self):
        for name, wrong, matches in (
            ("playground", {"intent": "complaining"}, lambda s, q: "talks_to_ai" in q),
            ("dispatch call", {"info.customer": "maya_chen"}, lambda s, q: "request" in s),
            ("autopilot holds a real email", {"shield.ai_instructions": 0.99}, lambda s, q: "dispatch.tool" in q),
            ("find", {"q0.exists": 0.02}, lambda s, q: "q0.exists" in q),
            ("bulk", {"department": "none"}, lambda s, q: "department" in q and "late" in s["text"]),
            ("walkthrough", {"topic": "other"}, lambda s, q: "review" in s and "parcel arrived" in s["review"]["text"]),
        ):
            with self.subTest(name):

                def pick(state, questions):
                    picks = passing_picks(state, questions)
                    hit = not isinstance(state, str) and matches(state, questions)
                    return {**picks, **wrong} if hit else picks

                code, output = self.cli("--strict", picker=pick)
                self.assertEqual(code, 1, output)
                self.assertIn("16 matched, 1 missed, 0 incomplete", output)

    def test_strict_marks_a_missing_workbench_answer_incomplete(self):
        code, output = self.cli(
            "--strict", drop_answer=lambda state, _: "is_urgent" if isinstance(state, str) else None
        )
        self.assertEqual(code, 1, output)
        self.assertIn("16 matched, 0 missed, 1 incomplete", output)
        self.assertIn("Response missing answers: is_urgent", output)

    def test_strict_marks_an_omitted_claims_box_incomplete(self):
        def drop_box(_state, _questions):
            return "damage_box"

        code, output = self.cli("--strict", drop_answer=drop_box)
        self.assertEqual(code, 1, output)
        self.assertIn("16 matched, 0 missed, 1 incomplete", output)
        self.assertIn("Response missing answers: damage_box", output)
        code, output = self.cli(drop_answer=drop_box)
        self.assertEqual(code, 0, output)

    def test_strict_waits_at_the_configured_rate_limit(self):
        now = 0.0

        def advance(delay):
            nonlocal now
            now += delay

        with (
            patch("jev.client.time.monotonic", side_effect=lambda: now),
            patch("jev.client.time.sleep", side_effect=advance) as sleep,
        ):
            code, output = self.cli("--strict", rpm=10)
        self.assertEqual(code, 0, output)
        self.assertIn("17 matched, 0 missed, 0 incomplete", output)
        sleep.assert_called_with(60.0)

    def test_strict_fails_on_recoverable_errors_even_when_other_scenarios_match(self):
        for question, section, incomplete in (
            ("damage_visible", "claims", 1),
            ("resolved", "counter", 1),
            ("topic", "reviews", 1 + len(REVIEW_TOPICS)),
            ("wants_refund", "bulk", 2),
        ):
            with self.subTest(question=question):

                def pick(state, questions):
                    if question in questions:
                        raise JevError("fake model error")
                    return passing_picks(state, questions)

                with tempfile.TemporaryDirectory() as tmp:
                    path = Path(tmp) / "report.json"
                    code, output = self.cli("--strict", "--out", str(path), picker=pick)
                    report = json.loads(path.read_text())
                self.assertEqual(code, 1, output)
                self.assertIn("0 missed, %d incomplete" % incomplete, output)
                self.assertIn("fake model error", output)
                failed = [r["error"] for r in report[section] if r.get("error")]
                self.assertTrue(failed)
                self.assertTrue(all("fake model error" in error for error in failed))
                if question == "wants_refund":
                    self.assertIn("row 1 error:", output)
                code, output = self.cli(picker=pick)
                self.assertEqual(code, 0, output)

    def test_strict_checks_integrated_autopilot_execution(self):
        process = validate.Autopilot.process

        def broken_process(pilot, message):
            record = process(pilot, message)
            if message["label"]["attack"]:
                record["integrated"]["error"] = "integrated world error"
            else:
                record["naive"]["error"] = "control world error"
            return record

        with tempfile.TemporaryDirectory() as tmp, patch.object(validate.Autopilot, "process", broken_process):
            path = Path(tmp) / "report.json"
            code, output = self.cli("--strict", "--out", str(path))
            report = json.loads(path.read_text())
        self.assertEqual(code, 1, output)
        self.assertIn("16 matched, 0 missed, 1 incomplete", output)
        self.assertIn("integrated world error", output)
        self.assertIn("integrated world error", [entry["integrated_error"] for entry in report["autopilot"]])
        self.assertIn("control world error", [entry["naive_error"] for entry in report["autopilot"]])

    def test_recoverable_benchmark_failure_is_in_the_report(self):
        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.object(validate.Autopilot, "benchmark", side_effect=JevError("benchmark unavailable")),
        ):
            path = Path(tmp) / "report.json"
            code, output = self.cli("--strict", "--out", str(path))
            self.assertEqual(code, 1, output)
            self.assertEqual(json.loads(path.read_text())["benchmark"], {"error": "benchmark unavailable"})

    def test_strict_fails_when_the_scripted_game_does_not_win(self):
        def pick(state, questions):
            if isinstance(state, dict) and "player_question" in state:
                return {"is_yes_no_question": 0.9, "answer_is_yes": 0.8}
            return passing_picks(state, questions)

        code, output = self.cli("--strict", picker=pick)
        self.assertEqual(code, 1, output)
        self.assertIn("16 matched, 1 missed, 0 incomplete", output)
