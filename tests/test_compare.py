"""Compare runs two variants over the same rows and scores them side by side without more calls."""

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from helpers import FakeClient  # noqa: E402
from jev import calibrate, compare, examples, workbench  # noqa: E402
from jev.calibrate import CalibrationError  # noqa: E402
from jev.client import JevError  # noqa: E402


def noul(p):
    return {"type": "noul", "noul": p}


def choice(pick, options=("billing", "shipping")):
    return {
        "type": "choice",
        "choice": pick,
        "probabilities": {o: (0.9 if o == pick else 0.1) for o in options},
        "confidence": 0.8,
    }


def rows(*triples):
    return [{"index": i, "label": label, "answers": [a, b]} for i, (a, b, label) in enumerate(triples)]


class McNemarTests(unittest.TestCase):
    def test_exact_two_sided_p_values(self):
        self.assertEqual(compare.mcnemar(0, 0), 1.0)
        self.assertEqual(compare.mcnemar(3, 3), 1.0)
        self.assertAlmostEqual(compare.mcnemar(0, 5), 2 / 32)
        self.assertAlmostEqual(compare.mcnemar(9, 1), 2 * 11 / 1024)
        self.assertLess(compare.mcnemar(0, 400), 1e-100)  # large counts stay exact, without overflow


class EvaluateTests(unittest.TestCase):
    def setUp(self):
        self.report = compare.evaluate(
            rows(
                (noul(0.9), noul(0.8), "yes"),  # both right, agree
                (noul(0.9), noul(0.2), "yes"),  # only A right
                (noul(0.6), noul(0.3), "yes"),  # only A right
                (noul(0.4), noul(0.7), "yes"),  # only B right
                (noul(0.1), noul(0.9), "yes"),  # only B right
                (noul(0.2), noul(0.3), "yes"),  # both wrong, agree
                (noul(0.8), noul(0.1), None),  # unlabeled disagreement
                (noul(0.7), None, "yes"),  # B failed on this row: left out of both
            )
        )

    def test_both_variants_are_scored_on_the_rows_both_answered(self):
        a, b = self.report["variants"]
        self.assertEqual((a["labeled"], a["correct"], a["unlabeled"]), (6, 3, 1))
        self.assertEqual((b["labeled"], b["correct"], b["unlabeled"]), (6, 3, 1))
        self.assertEqual(len(a["sweep"]), 101)
        self.assertEqual((self.report["only_a"], self.report["only_b"], self.report["excluded"]), (1, 0, 0))

    def test_paired_counts_use_rows_both_scored(self):
        p = self.report["paired"]
        self.assertEqual((p["both_right"], p["a_only"], p["b_only"], p["both_wrong"], p["rows"]), (1, 2, 2, 1, 6))
        self.assertEqual(p["p_value"], 1.0)

    def test_disagreements_list_rows_with_different_answers(self):
        r = self.report
        self.assertEqual((r["answered_both"], r["agree"]), (7, 2))
        self.assertEqual([d["index"] for d in r["disagreements"]], [1, 2, 3, 4, 6])
        first = r["disagreements"][0]
        self.assertEqual((first["label"], first["verdict"]), ("yes", "a_only"))
        self.assertEqual([x["predicted"] for x in first["answers"]], ["yes", "no"])
        self.assertEqual([x["correct"] for x in first["answers"]], [True, False])
        self.assertAlmostEqual(first["answers"][1]["signal"], 0.6)
        unlabeled = r["disagreements"][-1]
        self.assertEqual((unlabeled["label"], unlabeled["verdict"]), (None, None))
        self.assertEqual([x["correct"] for x in unlabeled["answers"]], [None, None])

    def test_choice_options_may_differ_between_variants(self):
        report = compare.evaluate(
            rows(
                (choice("billing"), choice("billing", ("billing", "other")), "billing"),
                (choice("shipping"), choice("other", ("billing", "other")), "shipping"),
            )
        )
        a, b = report["variants"]
        # "shipping" is not one of B's options, so row 1's label is left out of both variants.
        self.assertEqual(b["invalid"][0]["index"], 1)
        self.assertEqual((a["labeled"], a["correct"], b["labeled"], b["correct"]), (1, 1, 1, 1))
        self.assertEqual((report["excluded"], report["paired"]["rows"]), (1, 1))
        self.assertEqual(report["disagreements"][0]["verdict"], None)

    def test_bound_passes_to_each_variant_and_accuracy_has_an_interval(self):
        a, b = self.report["variants"]
        self.assertEqual(self.report["bound"], "estimate")
        self.assertEqual((a["accuracy_low"], a["accuracy_high"]), calibrate.wilson(3, 6))
        data = rows(*[(noul(0.95), noul(0.95), "yes")] * 40)
        est = compare.evaluate(data)["variants"][0]["targets"]
        low = compare.evaluate(data, bound="lower")
        self.assertEqual(low["bound"], "lower")
        # 40 clean rows show 90% with 95% confidence (35 needed), but not 95% (73) or 99% (381).
        self.assertEqual([t["threshold"] is not None for t in est], [True, True, True])
        self.assertEqual([t["threshold"] is not None for t in low["variants"][0]["targets"]], [True, False, False])
        with self.assertRaises(CalibrationError):
            compare.evaluate(data, bound="vibes")

    def test_refusals(self):
        with self.assertRaises(CalibrationError):
            compare.evaluate(rows((noul(0.9), choice("billing"), "yes")))
        with self.assertRaises(CalibrationError):
            compare.evaluate(rows((noul(0.9), None, "yes")))
        with self.assertRaisesRegex(CalibrationError, "No row has answers from both"):
            compare.evaluate(rows((noul(0.9), None, "yes"), (None, noul(0.8), "yes")))
        with self.assertRaises(CalibrationError):
            compare.evaluate([{"index": 0, "answers": [noul(0.9)]}])
        with self.assertRaises(CalibrationError):
            compare.evaluate(rows((noul(0.9), noul(0.8), "yes")), signal="vibes")
        with self.assertRaises(CalibrationError):
            compare.evaluate("rows")


CHEAP = {"cost_usd": 0.001, "latency_ms": 100.0}
DEAR = {"cost_usd": 0.01, "latency_ms": 300.0}


def metered(*triples, meta=(CHEAP, DEAR)):
    return [dict(row, meta=list(meta)) for row in rows(*triples)]


class CascadeTests(unittest.TestCase):
    # Confidence for a Noul is |2p - 1|. Labels are all yes.
    ROWS = (
        (noul(0.95), noul(0.9), "yes"),  # A sure and right
        (noul(0.6), noul(0.8), "yes"),  # A unsure (0.2) and right; B right
        (noul(0.4), noul(0.9), "yes"),  # A unsure (0.2) and wrong; B right
        (noul(0.1), noul(0.2), "yes"),  # A sure and wrong; B wrong
        (noul(0.3), noul(0.7), "yes"),  # A fairly unsure (0.4) and wrong; B right
    )

    def test_sweep_escalates_rows_below_the_threshold(self):
        c = compare.evaluate(metered(*self.ROWS))["cascade"]
        self.assertEqual((c["first"], c["second"], c["rows"], len(c["sweep"])), ("A", "B", 5, 101))
        start, end = c["sweep"][0], c["sweep"][-1]
        self.assertEqual((start["escalated"], start["correct"]), (0, 2))  # threshold 0: A alone
        self.assertAlmostEqual(start["cost_usd"], 0.005)
        self.assertEqual((end["escalated"], end["correct"]), (5, 4))  # threshold 1: B on every row
        self.assertEqual(c["sweep"][20]["escalated"], 0)  # a signal equal to the threshold stays with A
        self.assertEqual(c["sweep"][21]["escalated"], 2)

    def test_match_is_the_cheapest_threshold_that_reaches_the_second_variant(self):
        c = compare.evaluate(metered(*self.ROWS))["cascade"]
        self.assertEqual((c["first_alone"]["accuracy"], c["second_alone"]["accuracy"]), (0.4, 0.8))
        self.assertAlmostEqual(c["second_alone"]["cost_usd"], 0.05)
        self.assertEqual(c["second_alone"]["latency_ms"], 300.0)
        m = c["match"]
        self.assertEqual((m["threshold"], m["escalated"], m["correct"]), (0.41, 3, 4))
        self.assertAlmostEqual(m["cost_usd"], 0.005 + 3 * 0.01)  # every first call, plus three second calls
        self.assertAlmostEqual(m["latency_ms"], (5 * 100 + 3 * 300) / 5)
        self.assertEqual(c["best"]["threshold"], 0.41)

    def test_a_cascade_can_beat_both_variants(self):
        c = compare.evaluate(metered((noul(0.95), noul(0.2), "yes"), (noul(0.45), noul(0.9), "yes")))["cascade"]
        self.assertEqual((c["first_alone"]["correct"], c["second_alone"]["correct"]), (1, 1))
        self.assertEqual(c["match"]["threshold"], 0.0)
        self.assertEqual((c["best"]["threshold"], c["best"]["correct"], c["best"]["escalated"]), (0.11, 2, 1))

    def test_first_can_be_b(self):
        c = compare.evaluate(metered(*self.ROWS), first="B")["cascade"]
        self.assertEqual((c["first"], c["second"]), ("B", "A"))
        self.assertEqual((c["first_alone"]["accuracy"], c["second_alone"]["accuracy"]), (0.8, 0.4))
        self.assertAlmostEqual(c["first_alone"]["cost_usd"], 0.05)
        self.assertEqual((c["match"]["threshold"], c["match"]["escalated"]), (0.0, 0))
        with self.assertRaises(CalibrationError):
            compare.evaluate(metered(*self.ROWS), first="C")

    def test_cost_is_unknown_when_any_row_lacks_usage(self):
        partial = metered(*self.ROWS)
        partial[2]["meta"] = [CHEAP, {"cost_usd": float("nan"), "latency_ms": 1}]
        huge = metered(*self.ROWS)
        huge[2]["meta"] = [CHEAP, {"cost_usd": 0.01, "latency_ms": 10**400}]  # too large for a float
        for given in (rows(*self.ROWS), partial, huge):
            c = compare.evaluate(given)["cascade"]
            self.assertIsNone(c["sweep"][50]["cost_usd"])
            self.assertIsNone(c["second_alone"]["latency_ms"])
            self.assertEqual(c["match"]["threshold"], 0.41)  # accuracy does not need usage

    def test_no_labels_means_no_cascade(self):
        self.assertIsNone(compare.evaluate(metered((noul(0.9), noul(0.2), None)))["cascade"])


Q = {"urgent": {"type": "noul", "instructions": "Does this need attention today?"}}
TERSE = {"urgent": {"type": "noul", "instructions": "Urgent?"}}


DEPT = {
    "type": "choice",
    "instructions": "Which team?",
    "criteria": {"billing": "Money", "shipping": "Parcels", "other": "Anything else"},
}
REVERSED = dict(DEPT, criteria=dict(reversed(list(DEPT["criteria"].items()))))


def outcome(**answers):
    return {"answers": answers}


class AgreementTests(unittest.TestCase):
    def test_reordered_needs_the_same_instructions_and_options_in_another_order(self):
        self.assertTrue(compare.reordered(DEPT, REVERSED))
        self.assertFalse(compare.reordered(DEPT, DEPT))
        self.assertFalse(compare.reordered(DEPT, dict(REVERSED, instructions="Which department?")))
        self.assertFalse(
            compare.reordered(
                DEPT, dict(REVERSED, criteria={"other": "Anything", "shipping": "Parcels", "billing": "Money"})
            )
        )
        self.assertFalse(
            compare.reordered(
                DEPT,
                {
                    "type": "choice",
                    "instructions": "Which team?",
                    "criteria": {"billing": "Money", "other": "Anything else"},
                },
            )
        )
        score = {"type": "score", "instructions": "How bad?", "criteria": ["mild", "bad"]}
        self.assertFalse(compare.reordered(score, dict(score, criteria=["bad", "mild"])))

    def test_counts_changed_answers_per_shared_question_without_labels(self):
        opts = ("billing", "shipping", "other")
        results = [
            {
                "runs": [
                    outcome(dept=choice("billing", opts), urgent=noul(0.9)),
                    outcome(dept=choice("billing", opts), urgent=noul(0.2)),
                ]
            },
            # A picked its first option and B its first option: same position, different option
            {
                "runs": [
                    outcome(dept=choice("billing", opts), urgent=noul(0.9)),
                    outcome(dept=choice("other", opts), urgent=noul(0.8)),
                ]
            },
            # Picked last in A and the middle in B: changed, but not by keeping the position
            {"runs": [outcome(dept=choice("other", opts)), outcome(dept=choice("shipping", opts))]},
            {"runs": [outcome(dept=choice("billing", opts)), {"error": "boom"}]},
            {
                "runs": [
                    outcome(dept={"type": "choice", "choice": "nope", "probabilities": {}}),
                    outcome(dept=choice("billing", opts)),
                ]
            },
        ]
        urgent = {"type": "noul", "instructions": "Urgent?"}
        rows = compare.agreement(results, [{"dept": DEPT, "urgent": urgent}, {"dept": REVERSED, "urgent": urgent}])
        self.assertEqual([r["qid"] for r in rows], ["dept", "urgent"])
        mixed = compare.agreement(
            results,
            [
                {"dept": DEPT, "urgent": urgent, "only_a": urgent},
                {"urgent": urgent, "dept": REVERSED, "only_b": urgent},
            ],
        )
        self.assertEqual([r["qid"] for r in mixed], ["dept", "urgent"])
        dept, urg = rows
        self.assertEqual((dept["answered"], dept["changed"], dept["reordered"], dept["same_position"]), (3, 2, True, 1))
        self.assertAlmostEqual(dept["rate"], 2 / 3)
        self.assertEqual((dept["low"], dept["high"]), calibrate.wilson(2, 3))
        self.assertEqual((urg["answered"], urg["changed"], urg["reordered"]), (2, 1, False))
        self.assertNotIn("same_position", urg)
        # With another model in B, a changed answer need not come from the order.
        other_model = compare.agreement(results, [{"dept": DEPT}, {"dept": REVERSED}], same_model=False)
        self.assertEqual((other_model[0]["changed"], other_model[0]["reordered"]), (2, False))
        # Every question goes out in one call, so any other change to the request rules out an order check.
        for b in (
            {"dept": REVERSED, "urgent": dict(urgent, instructions="Due today?")},
            {"dept": REVERSED},
            {"urgent": urgent, "dept": REVERSED},
        ):
            with self.subTest(b=list(b)):
                self.assertFalse(compare.agreement(results, [{"dept": DEPT, "urgent": urgent}, b])[0]["reordered"])
        self.assertTrue(
            compare.agreement(results, [{"dept": DEPT, "urgent": urgent}, {"dept": REVERSED, "urgent": urgent}])[0][
                "reordered"
            ]
        )

    def test_a_question_with_another_type_in_b_or_no_answers_is_handled(self):
        urgent = {"type": "noul", "instructions": "Urgent?"}
        rows = compare.agreement(
            [{"runs": [{"skipped": True}, {"skipped": True}]}],
            [{"dept": DEPT, "urgent": urgent}, {"dept": urgent, "urgent": urgent}],
        )
        self.assertEqual(
            rows,
            [
                {
                    "qid": "urgent",
                    "type": "noul",
                    "answered": 0,
                    "changed": 0,
                    "rate": None,
                    "low": None,
                    "high": None,
                    "reordered": False,
                    "perturbed": False,
                }
            ],
        )

    def test_run_compare_reports_agreement_for_reversed_options(self):
        # The fake picks the last option it is offered, so reversing the list changes every answer.
        report = workbench.run_compare(
            FakeClient(), ["a", "b", "c"], [{"questions": {"dept": DEPT}}, {"questions": {"dept": REVERSED}}]
        )
        preview = workbench.run_compare(
            FakeClient(),
            ["a"],
            [{"questions": {"dept": DEPT}}, {"questions": {"dept": REVERSED}, "model": "jev-preview"}],
        )
        self.assertFalse(preview["agreement"][0]["reordered"])
        self.assertEqual(
            report["agreement"],
            [
                {
                    "qid": "dept",
                    "type": "choice",
                    "answered": 3,
                    "changed": 3,
                    "rate": 1.0,
                    "low": calibrate.wilson(3, 3)[0],
                    "high": 1.0,
                    "reordered": True,
                    "perturbed": False,
                    "same_position": 3,
                    "options": 3,
                }
            ],
        )

    def test_an_input_check_needs_the_same_request_with_only_the_rows_perturbed(self):
        rewritten = lambda **answers: dict(outcome(**answers), input={"text": "rewritten"})  # noqa: E731
        results = [
            {"runs": [outcome(dept=choice("billing")), rewritten(dept=choice("shipping"))]},
            {"runs": [outcome(dept=choice("billing")), rewritten(dept=choice("billing"))]},
            # the rewrite left this row as it was: a plain repeat, left out of the input check
            {"runs": [outcome(dept=choice("billing")), outcome(dept=choice("shipping"))]},
        ]
        urgent = {"type": "noul", "instructions": "Urgent?"}
        same = {"dept": DEPT, "urgent": urgent}
        rows = compare.agreement(results, [same, same], perturbs=[None, "typos"])
        self.assertEqual(
            [(r["qid"], r["perturbed"], r["reordered"]) for r in rows], [("dept", True, False), ("urgent", True, False)]
        )
        self.assertEqual((rows[0]["answered"], rows[0]["changed"]), (2, 1))
        # Without a perturbation it is a plain agreement table; with another model, another question, or
        # another option order in B, a changed answer need not come from the rows.
        plain = compare.agreement(results, [same, same], perturbs=[None, None])[0]
        self.assertEqual((plain["perturbed"], plain["answered"], plain["changed"]), (False, 3, 2))
        self.assertFalse(
            compare.agreement(results, [same, same], same_model=False, perturbs=[None, "typos"])[0]["perturbed"]
        )
        for b in ({"dept": REVERSED, "urgent": urgent}, {"urgent": urgent, "dept": DEPT}, {"dept": DEPT}):
            with self.subTest(b=list(b)):
                row = compare.agreement(results, [same, b], perturbs=[None, "typos"])[0]
                self.assertEqual((row["perturbed"], row["reordered"]), (False, False))

    def test_run_compare_sends_b_the_perturbed_rows_and_reports_an_input_check(self):
        client = FakeClient(lambda state, q: {"urgent": 0.9 if state["text"].islower() else 0.1})
        rows = ["Ship it today", {"text": "where is it", "_expect": {"urgent": True}}]
        report = workbench.run_compare(client, rows, [{"questions": Q}, {"questions": Q, "perturb": "lowercase"}])
        self.assertEqual(
            sorted(state["text"] for state, _ in client.calls),  # calls run concurrently
            ["Ship it today", "ship it today", "where is it", "where is it"],
        )
        self.assertEqual([v["perturb"] for v in report["variants"]], [None, "lowercase"])
        # One row was lowercase already, so B sent it as written: a repeat, left out of the input check.
        self.assertEqual([(v["perturbed_rows"], v["unperturbed_rows"]) for v in report["variants"]], [(0, 0), (1, 1)])
        first, second = report["results"]
        self.assertEqual(first["row"], "Ship it today")  # the row as written, as A saw it
        self.assertNotIn("input", first["runs"][0])
        self.assertEqual(first["runs"][1]["input"], {"text": "ship it today"})
        self.assertNotIn("input", second["runs"][1])
        urgent = report["agreement"][0]
        self.assertEqual((urgent["perturbed"], urgent["answered"], urgent["changed"]), (True, 1, 1))
        labeled = workbench.run_compare(
            client,
            [{"text": "Now", "_expect": {"urgent": True}}],
            [{"questions": Q}, {"questions": Q, "perturb": "lowercase"}],
        )
        self.assertEqual(labeled["results"][0]["runs"][1]["input"], {"text": "now"})  # labels never reach the model

    def test_a_budget_stop_counts_only_rows_sent_rewritten(self):
        class Budget(FakeClient):
            def system_one(self, state, questions, assets=None, model=None):
                if len(self.calls) >= 2:
                    raise JevError("budget", status=402)
                return super().system_one(state, questions, model=model)

        with patch.object(workbench, "BULK_CONCURRENCY", 1):
            report = workbench.run_compare(
                Budget(), ["A", "B", "C"], [{"questions": Q}, {"questions": Q, "perturb": "lowercase"}]
            )
        self.assertEqual(report["stopped"], "budget")
        self.assertEqual((report["variants"][1]["perturbed_rows"], report["variants"][1]["unperturbed_rows"]), (1, 0))


class RunTests(unittest.TestCase):
    def test_runs_each_row_once_per_variant_with_its_model(self):
        client = FakeClient(lambda s, q: {"urgent": 0.9 if "today" in q["urgent"]["instructions"] else 0.1})
        report = workbench.run_compare(
            client,
            ["ship it", {"text": "now", "_expect": {"urgent": True}}],
            [{"questions": Q}, {"questions": TERSE, "model": " jev-preview "}],
        )
        self.assertEqual(len(client.calls), 4)
        self.assertEqual(sorted(client.models), ["jev-fake", "jev-fake", "jev-preview", "jev-preview"])
        self.assertEqual([v["model"] for v in report["variants"]], ["jev-fake", "jev-preview"])
        self.assertEqual([v["completed"] for v in report["variants"]], [2, 2])
        self.assertEqual(report["labeled"], 1)
        second = report["results"][1]
        self.assertEqual((second["row"], second["expect"]), ({"text": "now"}, {"urgent": True}))
        self.assertEqual([run["answers"]["urgent"]["noul"] for run in second["runs"]], [0.9, 0.1])
        self.assertNotIn("_expect", client.calls[2][0])
        self.assertAlmostEqual(report["cost_usd"], sum(v["cost_usd"] for v in report["variants"]))
        self.assertEqual(report["variants"][0]["latency_ms_median"], 12.0)

    def test_a_blank_model_is_resolved_once_for_the_whole_run(self):
        class Switching(FakeClient):
            def system_one(self, state, questions, assets=None, model=None):
                result = super().system_one(state, questions, model=model)
                self.model = "jev-switched"  # someone picks another model in Settings mid-run
                return result

        client = Switching()
        with patch.object(workbench, "BULK_CONCURRENCY", 1):
            report = workbench.run_compare(client, ["a", "b", "c"], [{"questions": Q}, {"questions": TERSE}])
        self.assertEqual(client.models, ["jev-fake"] * 6)
        self.assertEqual([v["model"] for v in report["variants"]], ["jev-fake", "jev-fake"])

    def test_a_budget_stop_leaves_both_variants_with_the_same_rows(self):
        class Budget(FakeClient):
            def system_one(self, state, questions, assets=None, model=None):
                if len(self.calls) >= 4:
                    raise JevError("budget", status=402)
                return super().system_one(state, questions, model=model)

        with patch.object(workbench, "BULK_CONCURRENCY", 1):
            report = workbench.run_compare(Budget(), ["a", "b", "c", "d"], [{"questions": Q}, {"questions": TERSE}])
        self.assertEqual(report["stopped"], "budget")
        self.assertEqual([v["completed"] for v in report["variants"]], [2, 2])
        self.assertEqual([v["errors"] for v in report["variants"]], [1, 0])
        self.assertEqual(report["results"][2]["runs"], [{"error": "budget"}, {"skipped": True}])
        self.assertEqual(report["results"][3]["runs"], [{"skipped": True}, {"skipped": True}])

    def test_retry_pins_the_shared_model_when_only_one_variant_answered(self):
        class Budget(FakeClient):
            stopped = True

            def system_one(self, state, questions, assets=None, model=None):
                if len(self.calls) == 1 and self.stopped:
                    raise JevError("budget", status=402)
                result = super().system_one(state, questions, model=model)
                if not self.stopped and state["text"] == "Second":
                    result.model = "jev-1.15.0"
                return result

        client = Budget()
        client.model = "jev-1.14.0"
        variants = [
            {"questions": Q, "model": "jev-latest"},
            {"questions": Q, "model": "jev-latest", "perturb": "lowercase"},
        ]
        inputs = ["First", "Second"]
        with patch.object(workbench, "BULK_CONCURRENCY", 1):
            first = workbench.run_compare(client, inputs, variants)
            self.assertEqual([v["completed"] for v in first["variants"]], [1, 0])
            self.assertEqual(first["results"][1]["runs"], [{"skipped": True}, {"skipped": True}])
            client.stopped = False
            retried = workbench.retry_compare(client, inputs, variants, first["retry"])
        self.assertEqual(
            [(state["text"], model) for (state, _), model in zip(client.calls, client.models)],
            [("First", "jev-latest"), ("first", "jev-1.14.0"), ("Second", "jev-1.14.0"), ("second", "jev-1.14.0")],
        )
        updates = dict(retried["updates"])
        self.assertEqual(list(updates), [1, 2, 3])
        self.assertIn("answers", updates[1])
        self.assertNotIn("answers", updates[2])
        self.assertGreater(updates[2]["discarded"]["cost_usd"], 0)
        self.assertIn("answers", updates[3])
        self.assertEqual(retried["retry"]["models"], ["jev-1.14.0", "jev-1.14.0", None, "jev-1.14.0"])
        self.assertIn("incompatible", retried["retry_error"])
        self.assertIsNone(retried["stopped"])

    def test_a_stop_between_the_two_calls_of_a_row_leaves_it_out_of_scoring(self):
        class Budget(FakeClient):
            def system_one(self, state, questions, assets=None, model=None):
                if len(self.calls) >= 3:
                    raise JevError("budget", status=402)
                return super().system_one(state, questions, model=model)

        with patch.object(workbench, "BULK_CONCURRENCY", 1):
            run = workbench.run_compare(
                Budget(),
                [{"text": t, "_expect": {"urgent": True}} for t in "ab"],
                [{"questions": Q}, {"questions": TERSE}],
            )
        self.assertEqual([v["completed"] for v in run["variants"]], [2, 1])
        report = compare.evaluate(
            [
                {
                    "index": r["index"],
                    "label": r["expect"]["urgent"],
                    "answers": [x.get("answers", {}).get("urgent") for x in r["runs"]],
                }
                for r in run["results"]
            ]
        )
        self.assertEqual(
            (report["only_a"], report["variants"][0]["labeled"], report["variants"][1]["labeled"]), (1, 1, 1)
        )

    def test_variant_validation(self):
        good = {"questions": Q}
        for variants in (
            None,
            [good],
            [good, good, good],
            [good, "x"],
            [good, {"questions": {}}],
            [good, {"questions": Q, "model": 3}],
            [good, {"questions": {"b": {"type": "box", "instructions": "x"}}}],
        ):
            with self.subTest(variants=variants), self.assertRaises(workbench.WorkbenchError):
                workbench.run_compare(FakeClient(), ["row"], variants)
        with self.assertRaisesRegex(workbench.WorkbenchError, "Variant B"):
            workbench.validate_variants([good, {"questions": {}}])

    def test_sample_variants_share_question_ids_and_types(self):
        plain, terse = examples.BULK_QUESTIONS, examples.TERSE_BULK_QUESTIONS
        self.assertEqual({k: q["type"] for k, q in plain.items()}, {k: q["type"] for k, q in terse.items()})
        self.assertEqual(list(plain["department"]["criteria"]), list(terse["department"]["criteria"]))
        self.assertEqual(len(plain["frustration"]["criteria"]), len(terse["frustration"]["criteria"]))
        workbench.validate_variants([{"questions": plain}, {"questions": terse}])


if __name__ == "__main__":
    unittest.main()
