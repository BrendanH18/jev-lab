import json
import shutil
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from helpers import FakeClient  # noqa: E402
from jev import examples, images, workbench  # noqa: E402
from jev.client import JevError, JevResult  # noqa: E402

Q = {
    "dept": {"type": "choice", "instructions": "Which team?", "criteria": {"billing": "money", "tech": None}},
    "mood": {"type": "score", "instructions": "How upset?", "criteria": ["calm", "annoyed", "furious"]},
    "urgent": {"type": "noul", "instructions": "Urgent?"},
}


class ValidationTests(unittest.TestCase):
    def test_accepts_good_questions_and_examples(self):
        self.assertEqual(set(workbench.validate_questions(Q)), {"dept", "mood", "urgent"})
        for ex in examples.EXAMPLES:
            workbench.validate_questions(ex["questions"])
            self.assertEqual(workbench.item_expectation_errors(ex), {}, ex["id"])

    def test_rejects_bad_shapes(self):
        bad = [
            {},
            [],
            {"x": "not an object"},
            {"x": {"type": "essay", "instructions": "?"}},
            {"x": {"type": "choice", "instructions": "?", "criteria": {}}},
            {"x": {"type": "score", "instructions": "?", "criteria": ["only one"]}},
            {"x": {"type": "noul"}},
            {"x": {"type": "noul", "instructions": "?", "criteria": {"maybe": "x"}}},
            {"": {"type": "noul", "instructions": "?"}},
        ]
        for case in bad:
            with self.assertRaises(workbench.WorkbenchError, msg=repr(case)):
                workbench.validate_questions(case)
        with self.assertRaises(workbench.WorkbenchError):
            workbench.validate_state("")

    def test_box_questions_take_no_criteria_and_need_an_image(self):
        qs = workbench.validate_questions({"where": {"type": "box", "instructions": "the mug in `photo`"}})
        self.assertEqual(qs["where"], {"type": "box", "instructions": "the mug in `photo`"})
        with self.assertRaises(workbench.WorkbenchError):
            workbench.validate_questions({"where": {"type": "box", "instructions": "x", "criteria": {"a": "b"}}})
        with self.assertRaises(workbench.WorkbenchError) as ctx:
            workbench.run(FakeClient(), {"text": "no picture"}, qs)
        self.assertIn("need an image", str(ctx.exception))

    def test_images_must_be_referenced(self):
        q = {"bag": {"type": "noul", "instructions": "Is the bag in `photo` torn?"}}
        specs = {"photo-abc123": {"sample": "torn-bag"}}
        with self.assertRaises(workbench.WorkbenchError) as ctx:
            workbench.run(FakeClient(), {"photo": "nothing here"}, q, specs)
        self.assertIn("not referenced", str(ctx.exception))
        client = FakeClient(lambda s_, q_: {"bag": 0.9})
        out = workbench.run(client, {"photo": "photo-abc123"}, q, specs)
        self.assertEqual(out["answers"]["bag"]["noul"], 0.9)
        self.assertEqual(set(client.assets), {"photo-abc123"})

    def test_photo_example_validates(self):
        ex = examples.get("photo-locate")
        qs = workbench.validate_questions(ex["questions"])
        self.assertEqual(
            workbench.request_images(ex["state"], qs, ex["images"])["photo-torn-bag"]["sample"], "torn-bag"
        )


class ExpectationTests(unittest.TestCase):
    def test_checks(self):
        choice = {
            "type": "choice",
            "choice": "billing",
            "probabilities": {"billing": 0.8, "tech": 0.2},
            "confidence": 0.7,
        }
        self.assertTrue(workbench.check_expectation(choice, {"choice": "billing", "min": 0.7})["ok"])
        self.assertFalse(workbench.check_expectation(choice, {"choice": "tech"})["ok"])
        score = {"type": "score", "score": 1.4}
        self.assertTrue(workbench.check_expectation(score, {"min": 1, "max": 2})["ok"])
        self.assertFalse(workbench.check_expectation(score, {"max": 1})["ok"])
        noul = {"type": "noul", "noul": 0.2}
        self.assertTrue(workbench.check_expectation(noul, {"max": 0.5})["ok"])
        self.assertEqual(workbench.default_expectation(noul), {"max": 0.5})
        self.assertEqual(workbench.default_expectation(choice), {"choice": "billing"})
        self.assertEqual(workbench.default_expectation(score), {"min": 0.9, "max": 1.9})

    def test_box_expectations_use_overlap(self):
        answer = {"type": "box", "box": {"left": 0.2, "top": 0.2, "right": 0.6, "bottom": 0.6}, "confidence": 0.8}
        expect = workbench.default_expectation(answer)
        self.assertEqual(expect["iou_min"], 0.5)
        self.assertTrue(workbench.check_expectation(answer, expect)["ok"])
        shifted = {"box": {"left": 0.4, "top": 0.4, "right": 0.8, "bottom": 0.8}, "iou_min": 0.5}
        verdict = workbench.check_expectation(answer, shifted)
        self.assertFalse(verdict["ok"])
        self.assertIn("IoU 0.14", verdict["checks"][0])
        self.assertAlmostEqual(workbench.iou(answer["box"], answer["box"]), 1.0)
        self.assertEqual(workbench.iou(answer["box"], {"left": 0.7, "top": 0.7, "right": 0.9, "bottom": 0.9}), 0.0)


class ItemTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self._orig = workbench.WORKBENCH_DIR
        workbench.WORKBENCH_DIR = self.dir

    def tearDown(self):
        workbench.WORKBENCH_DIR = self._orig
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_missing_expected_answers_fail_the_run(self):
        item = {"id": "missing", "state": "x", "questions": Q, "expect": {"urgent": {"min": 0.9}}}
        for answers in ({}, {"dept": {"type": "choice", "choice": "billing"}}):
            with (
                self.subTest(answers=answers),
                patch.object(FakeClient, "system_one", return_value=JevResult({}, {"answers": answers}, 0)),
            ):
                report = workbench.run_items(FakeClient(), [item])
            self.assertEqual((report["passed"], report["failed"]), (0, 1))
            self.assertFalse(report["runs"][0]["results"]["urgent"]["ok"])

    def test_stale_expectations_are_refused_on_save_and_fail_existing_tests(self):
        item = {"name": "Stale", "state": "x", "questions": Q, "expect": {"removed": {"min": 0.9}}}
        with self.assertRaisesRegex(workbench.WorkbenchError, "removed"):
            workbench.save_item(item)
        result = workbench.run_item(FakeClient(), item)
        self.assertFalse(result["ok"])
        self.assertFalse(result["results"]["removed"]["ok"])

    def test_a_malformed_expectation_fails_its_test_without_running_it(self):
        q = {
            "urgent": {"type": "noul", "instructions": "Urgent?"},
            "where": {"type": "box", "instructions": "the tear in `photo`"},
        }
        bad = {
            "id": "bad",
            "name": "bad",
            "state": {"photo": "photo-abc123"},
            "questions": q,
            "images": {"photo-abc123": {"sample": "torn-bag"}},
            "expect": {"where": {"box": {}}, "urgent": {"min": 10**400}},
        }  # overflows float()
        good = {
            "id": "good",
            "name": "good",
            "state": "x",
            "questions": {"urgent": q["urgent"]},
            "expect": {"urgent": {"max": 0.5}},
        }
        (self.dir / "bad.json").write_text(json.dumps(bad))
        self.assertEqual(workbench.list_items(), [bad])
        client = FakeClient()
        with patch.object(client, "system_one", wraps=client.system_one) as call:
            report = workbench.run_items(client, [workbench.load_item("bad"), good])
        call.assert_called_once()
        runs = {r["id"]: r for r in report["runs"]}
        self.assertFalse(runs["bad"]["ok"])
        self.assertIn("invalid expectation", runs["bad"]["error"])
        self.assertIn("invalid expectation", runs["bad"]["results"]["where"]["checks"][0])
        self.assertFalse(runs["bad"]["results"]["urgent"]["ok"])
        self.assertTrue(runs["good"]["ok"], "the other test still runs and reports")
        self.assertEqual((report["passed"], report["failed"]), (1, 1))

    def test_invalid_authored_expectations_cannot_write_test_or_pictures(self):
        questions = dict(Q, where={"type": "box", "instructions": "the tear in `photo`"})
        spec = {"name": "Authored", "state": {"photo": "photo-test"}, "questions": questions}
        box = {"left": 0.1, "top": 0.2, "right": 0.8, "bottom": 0.9}
        cases = [
            (False, "object keyed by question id"),
            ([], "object keyed by question id"),
            (None, "object keyed by question id"),
            ({"urgent": None}, "use an object of checks"),
            ({"urgent": {"minimum": 0.5}}, "supported noul check"),
            ({"urgent": {"min": 0.5, "choice": "yes"}}, "supported noul check"),
            ({"urgent": {"min": True}}, "finite number"),
            ({"urgent": {"min": "0.5"}}, "finite number"),
            ({"urgent": {"min": float("nan")}}, "finite number"),
            ({"urgent": {"max": 1.1}}, "between 0 and 1"),
            ({"dept": {"choice": "sales"}}, "question's options"),
            ({"dept": {"choice": []}}, "question's options"),
            ({"dept": {"min": -0.1}}, "between 0 and 1"),
            ({"mood": {"min": 1.5, "max": 1}}, "less than or equal"),
            ({"mood": {"max": float("inf")}}, "finite number"),
            ({"where": {"iou_min": 0.5}}, "box must contain"),
            ({"where": {"box": box, "iou_min": 1.5}}, "between 0 and 1"),
            ({"where": {"box": dict(box, left=0.9)}}, "box edges must be ordered"),
            ({"where": {"box": dict(box, bottom=-0.1)}}, "between 0 and 1"),
        ]
        with patch.object(workbench, "_store_images") as store_images:
            for expect, error in cases:
                with self.subTest(expect=expect), self.assertRaisesRegex(workbench.WorkbenchError, error):
                    workbench.save_item(dict(spec, expect=expect))
        store_images.assert_not_called()
        self.assertEqual(list(self.dir.iterdir()), [])

    def test_documented_expectation_forms_remain_supported(self):
        box = {"left": 0.4, "top": 0.3, "right": 0.6, "bottom": 0.5}
        questions = dict(Q, where={"type": "box", "instructions": "the tear in `photo`"})
        spec = {
            "id": "documented",
            "state": {"photo": "photo-test"},
            "questions": questions,
            "images": {"photo-test": {"sample": "torn-bag"}},
        }
        client = FakeClient(lambda _state, _questions: {"dept": "billing", "mood": 2, "urgent": 0.5})
        for choice in ({"min": 0.5}, {"choice": "billing", "min": 0.5}):
            expect = {
                "dept": choice,
                "mood": {"min": 1.5, "max": 2.5},
                "urgent": {"min": 0.5, "max": 0.5},
                "where": {"box": box},
            }
            item = workbench.save_item(dict(spec, expect=expect))
            self.assertEqual(item["expect"], expect)
            self.assertTrue(workbench.run_item(client, item)["ok"])

    def test_legacy_invalid_expectation_maps_are_editable(self):
        spec = {"id": "legacy", "name": "Legacy", "state": "x", "questions": Q}
        path = self.dir / "legacy.json"
        for expect in (False, ["urgent"], None, {"urgent": {"min": float("nan")}}):
            with self.subTest(expect=expect):
                original = json.dumps(dict(spec, expect=expect))
                path.write_text(original)
                (item,) = workbench.list_items()
                view = workbench.item_for_browser(item)
                json.dumps(view, allow_nan=False)
                self.assertEqual(view["expectation_repair"]["text"], json.dumps(expect, indent=2))
                with patch.object(FakeClient, "system_one") as call:
                    run = workbench.run_item(FakeClient(), item)
                call.assert_not_called()
                self.assertFalse(run["ok"])
                self.assertEqual(run["error"], view["expectation_repair"]["error"])
                self.assertEqual(path.read_text(), original)
                repaired = workbench.save_item(dict(spec, expect={"urgent": {"min": 0.2}}))
                self.assertNotIn("expectation_repair", workbench.item_for_browser(repaired))
                self.assertEqual(workbench.load_item("legacy"), repaired)

    def test_legacy_empty_checks_remain_unchecked(self):
        saved = workbench.save_item({"name": "Empty checks", "state": "x", "questions": Q, "expect": {"urgent": {}}})
        item = workbench.load_item(saved["id"])
        view = workbench.item_for_browser(item)
        self.assertNotIn("expectation_repair", view)
        self.assertEqual(view["expect"], {})
        self.assertEqual(item["expect"], {"urgent": {}})
        client = FakeClient()
        run = workbench.run_item(client, item)
        self.assertTrue(run["ok"])
        self.assertIsNone(run["results"]["urgent"]["ok"])
        self.assertEqual(len(client.calls), 1)

    def test_colliding_name_leaves_the_existing_test_unchanged(self):
        spec = {"name": "Refund request", "state": "Original", "questions": Q}
        original = workbench.save_item(spec)
        path = self.dir / "refund-request.json"
        saved_text = path.read_text()
        with patch.object(workbench, "_store_images") as store_images:
            with self.assertRaisesRegex(workbench.WorkbenchError, "refund-request.*different test name"):
                workbench.save_item(dict(spec, name="Refund, request!", state="Unrelated"))
        store_images.assert_not_called()
        self.assertEqual(path.read_text(), saved_text)

        updated = workbench.save_item(dict(original, name="Renamed refund", state="Updated"))
        self.assertEqual(updated["id"], original["id"])
        self.assertEqual(workbench.list_items(), [updated])

    def test_concurrent_creates_have_only_one_winner(self):
        start = threading.Barrier(2)

        def create(state):
            start.wait(timeout=5)
            try:
                return workbench.save_item({"name": "Refund", "state": state, "questions": Q})
            except workbench.WorkbenchError as err:
                return str(err)

        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(create, ["First content", "Second content"]))
        self.assertEqual(
            [outcome for outcome in outcomes if isinstance(outcome, str)],
            ["A saved test already uses 'refund'. Choose a different test name."],
        )
        self.assertEqual([outcome for outcome in outcomes if isinstance(outcome, dict)], workbench.list_items())

    def test_save_list_run_delete(self):
        item = workbench.save_item(
            {
                "name": "Angry refund → billing!",
                "state": "I want my money back now",
                "questions": Q,
                "expect": {"dept": {"choice": "billing"}, "urgent": {"min": 0.5}},
            }
        )
        self.assertEqual(item["id"], "angry-refund-billing")
        self.assertEqual([i["id"] for i in workbench.list_items()], ["angry-refund-billing"])
        client = FakeClient(lambda s, q: {"dept": "billing", "urgent": 0.9})
        report = workbench.run_items(client, workbench.list_items())
        self.assertEqual((report["passed"], report["failed"]), (1, 0))
        run = report["runs"][0]
        self.assertTrue(run["results"]["dept"]["ok"])
        self.assertIsNone(run["results"]["mood"]["ok"])  # no expectation
        client = FakeClient(lambda s, q: {"dept": "tech", "urgent": 0.9})
        self.assertEqual(workbench.run_items(client, workbench.list_items())["failed"], 1)
        self.assertTrue(workbench.delete_item("angry-refund-billing"))
        self.assertEqual(workbench.list_items(), [])
        for bad in ("../x", "A B", ""):
            with self.assertRaises(workbench.WorkbenchError):
                workbench.load_item(bad)

    def test_interrupted_overwrite_preserves_saved_test(self):
        original = workbench.save_item({"name": "Refund", "state": "Original", "questions": Q})
        updated = dict(original, state="Updated")
        write_text = Path.write_text

        def interrupted_write(path, text):
            write_text(path, text[:5])
            self.assertEqual(workbench.list_items(), [original])
            raise OSError("interrupted save")

        with (
            patch.object(Path, "write_text", interrupted_write),
            self.assertRaisesRegex(OSError, "interrupted save"),
        ):
            workbench.save_item(updated)
        self.assertEqual(workbench.load_item("refund"), original)
        self.assertEqual(list(self.dir.iterdir()), [self.dir / "refund.json"])
        saved = workbench.save_item(updated)
        self.assertEqual(workbench.load_item("refund"), saved)

    def test_interrupted_picture_write_preserves_saved_test_and_can_be_retried(self):
        original = workbench.save_item({"name": "Refund", "state": "Original", "questions": Q})
        picture = images.sample_asset("crushed-box")
        updated = dict(original, state={"photo": "photo-up1234"}, images={"photo-up1234": images.wire_asset(picture)})
        path = self.dir / "images" / ("%s.%s" % (picture["sha"], picture["format"]))
        write_bytes = Path.write_bytes

        def interrupted_write(partial, data):
            write_bytes(partial, data[:5])
            self.assertFalse(path.exists())
            raise OSError("interrupted picture write")

        with (
            patch.object(Path, "write_bytes", interrupted_write),
            self.assertRaisesRegex(OSError, "interrupted picture write"),
        ):
            workbench.save_item(updated)
        self.assertEqual(workbench.load_item("refund"), original)
        self.assertEqual(list(path.parent.iterdir()), [])

        path.write_bytes(picture["data"][:5])  # simulate a partial file left by older saves
        saved = workbench.save_item(updated)
        self.assertEqual(path.read_bytes(), picture["data"])
        self.assertEqual(workbench.item_images(saved)["photo-up1234"]["sha"], picture["sha"])

    def test_saved_images_go_to_files_and_run_again(self):
        upload = images.wire_asset(images.sample_asset("crushed-box"))
        q = {
            "crushed": {"type": "noul", "instructions": "Is the box in `photo` crushed?"},
            "where": {"type": "box", "instructions": "the crushed corner in `photo`"},
        }
        item = workbench.save_item(
            {
                "name": "Crushed box",
                "state": {"photo": "photo-up1234", "other": "photo-smp567"},
                "questions": dict(q, same={"type": "noul", "instructions": "Same scene as `other`?"}),
                "images": {
                    "photo-up1234": {"format": "png", "data_base64": upload["data_base64"]},
                    "photo-smp567": {"sample": "torn-bag"},
                },
                "expect": {"where": {"box": {"left": 0.4, "top": 0.3, "right": 0.6, "bottom": 0.5}, "iou_min": 0.5}},
            }
        )
        stored = item["images"]
        self.assertEqual(stored["photo-smp567"], {"sample": "torn-bag"})
        self.assertRegex(stored["photo-up1234"]["file"], r"^[0-9a-f]{16}\.png$")
        self.assertTrue((self.dir / "images" / stored["photo-up1234"]["file"]).exists())
        self.assertNotIn(upload["data_base64"][:200], (self.dir / "crushed-box.json").read_text())
        client = FakeClient(lambda s_, q_: {"crushed": 0.9})
        report = workbench.run_items(client, workbench.list_items())
        self.assertEqual(report["passed"], 1, report)
        self.assertEqual(set(client.assets), {"photo-up1234", "photo-smp567"})
        browser = workbench.item_images_for_browser(workbench.load_item("crushed-box"))
        self.assertEqual(browser["photo-up1234"]["data_base64"], upload["data_base64"])
        with self.assertRaises(workbench.WorkbenchError):
            workbench.item_image({"file": "../../.env"})


class DatasetTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self._orig = workbench.WORKBENCH_DIR
        workbench.WORKBENCH_DIR = self.dir

    def tearDown(self):
        workbench.WORKBENCH_DIR = self._orig
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_save_list_load_delete(self):
        text = "\n".join(
            [
                json.dumps({"text": "Charged twice", "_expect": {"dept": "billing", "urgent": True}}),
                "plain text row",
                "",
                json.dumps({"text": "Login broken", "_expect": {"dept": "tech", "urgent": None}}),
            ]
        )
        saved = workbench.save_dataset({"name": "Tickets, March!", "notes": "first pass", "rows": text, "questions": Q})
        self.assertEqual(saved["id"], "tickets-march")
        self.assertEqual(len(saved["rows"]), 3, "the empty line is dropped")
        path = self.dir / "datasets" / "tickets-march.json"
        self.assertTrue(path.exists())
        self.assertNotIn("items", [p.name for p in self.dir.iterdir()])
        self.assertEqual(workbench.list_items(), [], "datasets are not saved tests")
        lines = path.read_text().splitlines()
        self.assertIn('    "plain text row",', lines, "one row per line")
        self.assertEqual(json.loads(path.read_text())["rows"], saved["rows"])
        [summary] = workbench.list_datasets()
        self.assertEqual((summary["rows"], summary["labeled"], summary["questions"]), (3, 2, 3))
        self.assertEqual(summary["labels"], {"dept": 2, "urgent": 1})
        loaded = workbench.load_dataset("tickets-march")
        self.assertEqual((loaded["rows"], loaded["questions"], loaded["notes"]), (saved["rows"], Q, "first pass"))
        self.assertNotIn("answers", json.dumps(loaded))
        workbench.save_dataset({"name": "tickets march", "rows": ["only row"]})
        replaced = workbench.load_dataset("tickets-march")
        self.assertEqual(replaced["rows"], ["only row"])
        self.assertNotIn("questions", replaced, "a dataset saved without questions has none")
        self.assertEqual(
            sorted((self.dir / "datasets").iterdir()),
            [self.dir / "datasets" / ".history", path],
            "no partial file is left behind",
        )
        self.assertEqual(
            [p.suffix for p in (self.dir / "datasets" / ".history" / "tickets-march").iterdir()], [".json"]
        )
        self.assertTrue(workbench.delete_dataset("tickets-march"))
        self.assertFalse(workbench.delete_dataset("tickets-march"))
        self.assertEqual(workbench.list_datasets(), [])

    def test_rows_round_trip_through_bulk(self):
        rows = [{"text": "a", "_expect": {"urgent": True}}, ["an", "array"], "text with\nnewline", False, 0, 1.5]
        workbench.save_dataset({"name": "mixed", "rows": rows})
        loaded = workbench.load_dataset("mixed")["rows"]
        self.assertEqual(loaded, rows)
        client = FakeClient(lambda s, q: {"urgent": 0.9})
        out = workbench.run_bulk(client, loaded, {"urgent": Q["urgent"]})
        self.assertEqual(out["completed"], 6)
        self.assertEqual(json.dumps(loaded[-3:]), "[false, 0, 1.5]")
        sent = [json.dumps(state) for state, _ in client.calls]
        for scalar in (False, 0, 1.5):
            self.assertIn(json.dumps({"text": scalar}), sent)
        self.assertEqual(out["labeled"], 1)
        self.assertEqual(out["results"][0]["expect"], {"urgent": True})

    def test_rejects_bad_datasets(self):
        cases = [
            ({"name": "", "rows": ["x"]}, "name"),
            ({"name": "!!!", "rows": ["x"]}, "name"),
            ({"name": "x", "rows": []}, "No rows"),
            ({"name": "x", "rows": "\n\n"}, "No rows"),
            ({"name": "x", "rows": {"text": "x"}}, "text or a list"),
            ({"name": "x", "rows": [float("inf")]}, "Row 1 must be"),
            ({"name": "x", "rows": [{"values": [float("nan")]}]}, "Row 1 must be"),
            ({"name": "x", "rows": ["ok", {"_expect": {"a": 1}}]}, "Row 2 has labels but no state"),
            ({"name": "x", "rows": [{"text": "x", "_expect": "billing"}]}, "must be an object"),
            ({"name": "x", "rows": ["r"] * (workbench.MAX_BULK_ROWS + 1)}, "up to 200 rows"),
            ({"name": "x", "rows": ["x" * (workbench.MAX_STATE_CHARS + 1)]}, "Row 1: state is too large"),
            ({"name": "x", "rows": ["x"], "questions": {"where": {"type": "box", "instructions": "the mug"}}}, "Box"),
        ]
        for spec, message in cases:
            with self.subTest(message=message):
                with self.assertRaises(workbench.WorkbenchError) as ctx:
                    workbench.save_dataset(spec)
                self.assertIn(message, str(ctx.exception))
        with patch.object(workbench, "MAX_DATASET_CHARS", 400):
            long_question = {"q": {"type": "noul", "instructions": "x" * 400}}
            with self.assertRaises(workbench.WorkbenchError) as ctx:
                workbench.save_dataset({"name": "x", "rows": ["short"], "questions": long_question})
            self.assertIn("too large", str(ctx.exception), "the cap covers the questions too")
        self.assertFalse((self.dir / "datasets").exists(), "nothing is written for a refused dataset")
        for bad in ("../x", "A B", "", "x/y"):
            with self.assertRaises(workbench.WorkbenchError):
                workbench.load_dataset(bad)
            with self.assertRaises(workbench.WorkbenchError):
                workbench.delete_dataset(bad)
        with self.assertRaises(workbench.WorkbenchError):
            workbench.load_dataset("missing")

    def test_unreadable_files_are_skipped_in_the_list(self):
        folder = self.dir / "datasets"
        folder.mkdir(parents=True)
        (folder / "broken.json").write_text("{not json")
        (folder / "norows.json").write_text("{}")
        (folder / "oddfields.json").write_text('{"rows": ["x"], "questions": 1}')
        workbench.save_dataset({"name": "good", "rows": ["x"]})
        self.assertEqual([d["id"] for d in workbench.list_datasets()], ["good"])
        with self.assertRaises(workbench.WorkbenchError):
            workbench.load_dataset("broken")
        with self.assertRaises(workbench.WorkbenchError):
            workbench.load_dataset("norows")


class BulkAndExportTests(unittest.TestCase):
    def test_python_export_accepts_keyword_reserved_and_colliding_ids(self):
        ids = ("class", "result", "answers", "True", "a-b", "a_b", "1x")
        questions = {qid: Q["urgent"] for qid in ids}
        returned = {qid: SimpleNamespace(noul=i / 10) for i, qid in enumerate(ids)}
        client = SimpleNamespace(system_one=lambda *args: SimpleNamespace(nouls=returned))
        constructor = lambda **kwargs: kwargs  # noqa: E731
        sdk = SimpleNamespace(
            TypeSafeClient=lambda **kwargs: client,
            Choice=constructor,
            Noul=constructor,
            NoulCriteria=constructor,
            Score=constructor,
        )
        code = workbench.export("x", questions, "jev-1.14.0")["python"]
        namespace = {}
        with patch.dict(sys.modules, typesafe_sdk=sdk):
            exec(compile(code, "export.py", "exec"), namespace)
        self.assertEqual(namespace["answers"], returned)

    def test_bulk_runs_every_row(self):
        client = FakeClient(lambda s, q: {"dept": "tech" if "bug" in s["text"] else "billing", "urgent": 0.6})
        report = workbench.run_bulk(client, ["bug in app", "charged twice", ""], Q)
        self.assertEqual(report["rows"], 2)
        self.assertEqual(report["completed"], 2)
        self.assertEqual([r["answers"]["dept"]["choice"] for r in report["results"]], ["tech", "billing"])
        self.assertEqual(client.calls[0][0], {"text": "bug in app"})
        self.assertGreater(report["cost_usd"], 0)

    def test_bulk_stops_submitting_after_auth_or_budget_errors(self):
        class StopClient(FakeClient):
            def system_one(self, state, questions, assets=None, model=None):
                if state["text"] == "stop":
                    raise JevError("budget", status=402)
                if state["text"] == "limit":
                    raise JevError("slow", status=429)
                return super().system_one(state, questions, model=model)

        with patch.object(workbench, "BULK_CONCURRENCY", 1):
            stopped = workbench.run_bulk(StopClient(), ["stop", "later", "more"], Q)
            limited = workbench.run_bulk(StopClient(), ["limit", "ok"], Q)
        self.assertEqual(stopped["stopped"], "budget")
        self.assertEqual(stopped["completed"], 0)
        self.assertTrue(stopped["results"][0]["error"])
        self.assertTrue(stopped["results"][1]["skipped"])
        self.assertTrue(stopped["results"][2]["skipped"])
        self.assertIsNone(limited["stopped"])
        self.assertEqual(limited["completed"], 1)
        self.assertIn("answers", limited["results"][1])
        self.assertNotIn("skipped", limited["results"][1])

    def test_bulk_refuses_box_questions(self):
        with self.assertRaises(workbench.WorkbenchError):
            workbench.run_bulk(FakeClient(), ["a row"], {"b": {"type": "box", "instructions": "x"}})

    def test_export_refuses_unsafe_image_names(self):
        q = {"bag": {"type": "noul", "instructions": "Is the bag in `photo` torn?"}}
        for specs in (
            {"photo-abc123": {"sample": "torn-bag'; rm -rf ~ #"}},
            {"photo-abc123": {"format": "jpg' && curl evil #"}},
            {"photo-abc'123": {"sample": "torn-bag"}},
            {"photo-abc123\n": {"sample": "torn-bag"}},
        ):
            with self.subTest(specs=specs), self.assertRaises(workbench.WorkbenchError):
                workbench.export({"photo": "photo-abc123"}, q, "jev-1.14.0", specs)
        ok = workbench.export({"photo": "photo-abc123"}, q, "jev-1.14.0", {"photo-abc123": {"format": "png"}})
        self.assertIn("-F 'image-0=@photo-abc123.png'", ok["curl"])

    def test_export_with_images_loads_files(self):
        q = {
            "bag": {"type": "noul", "instructions": "Is the bag in `photo` torn?"},
            "where": {"type": "box", "instructions": "the tear in `photo`"},
        }
        out = workbench.export({"photo": "photo-abc123"}, q, "jev-1.14.0", {"photo-abc123": {"sample": "torn-bag"}})
        self.assertIn("Image(Path('torn-bag.png'))", out["python"])
        self.assertIn("TypeSafeClient(model='jev-1.14.0')", out["python"])
        self.assertIn('"model": "jev-1.14.0"', out["javascript"])
        self.assertIn("systemOne({ state, model, questions, assets }", out["javascript"])
        self.assertIn("Box(", out["python"])
        self.assertIn("result.boxes['where']", out["python"])
        self.assertIn("TypeSafe-Danger-Zone-Images", out["python"])
        compile(out["python"], "export.py", "exec")
        self.assertIn('image(await openAsBlob("torn-bag.png"))', out["javascript"])
        self.assertIn('"part": "image-0"', out["curl"])
        self.assertIn("-F 'image-0=@torn-bag.png'", out["curl"])
        self.assertNotIn("data_base64", json.dumps(out))

    def test_export_snippets(self):
        out = workbench.export({"text": "hi"}, Q, "jev-latest")
        self.assertIn("Choice(", out["python"])
        self.assertIn("Score(", out["python"])
        self.assertIn("Noul(", out["python"])
        self.assertIn("result.choices['dept']", out["python"])
        self.assertIn("TypeSafeClient(model='jev-latest')", out["python"])
        self.assertIn('"model": "jev-latest"', out["javascript"])
        self.assertIn("client.systemOne({ state, model, questions })", out["javascript"])
        self.assertIn('"model": "jev-latest"', out["curl"])
        compile(out["python"], "export.py", "exec")  # the Python snippet must at least parse


if __name__ == "__main__":
    unittest.main()
