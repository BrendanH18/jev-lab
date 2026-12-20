"""Dataset revision history (jev/history.py): snapshots, retention, restore. No model calls, temp dirs only."""

import base64
import copy
import json
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from jev import bundles, checks, dataset_changes, drift, guidelines, history, testsplit, workbench
from jev.workbench import WorkbenchError

Q = {"urgent": {"type": "noul", "instructions": "Urgent?"}}
CHECK = {
    "gates": {"urgent": 0.8},
    "signal": "confidence",
    "bound": "estimate",
    "model": "jev-1.14.0",
    "min_accuracy": 0.9,
    "min_coverage": 0.5,
}
JEV = Path(__file__).resolve().parent.parent / "jev"


def rows(n=6, label="secret-label"):
    return [{"text": "ticket %d" % i, "_expect": {"urgent": i % 2 == 0}} for i in range(n)] + [
        {"text": "private-input", "_expect": {"urgent": True}, "note": label}
    ]


class HistoryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / "workbench"
        patcher = patch.object(workbench, "WORKBENCH_DIR", self.root)
        patcher.start()
        self.addCleanup(patcher.stop)

    def spec(self, data=None, notes=""):
        return {"name": "Tickets", "notes": notes, "questions": copy.deepcopy(Q), "rows": data or rows()}

    def kept(self, dataset_id="tickets"):
        return [p.stem for p in history._revisions(dataset_id)]

    def current(self, dataset_id="tickets"):
        return workbench._dataset_path(dataset_id).read_bytes()

    def test_first_save_keeps_nothing_and_replacement_keeps_exact_bytes(self):
        workbench.save_dataset(self.spec())
        self.assertEqual(self.kept(), [])
        before = self.current()
        workbench.save_dataset(self.spec(notes="second"))
        [revision] = self.kept()
        self.assertRegex(revision, history.REVISION)
        path = history.history_dir() / "tickets" / (revision + ".json")
        self.assertEqual(path.read_bytes(), before)
        self.assertEqual(path.parent.parent, workbench.datasets_dir() / ".history")
        self.assertEqual(list(path.parent.glob("*.partial")), [])

    def test_every_dataset_writer_snapshots_first(self):
        workbench.save_dataset(self.spec())
        bundle = bundles.export_bundle("tickets")["data"]  # replacing later, after other writes, is a real change
        writers = [
            ("save", lambda: workbench.save_dataset(self.spec(notes="edit"))),
            (
                "preview save",
                lambda: dataset_changes.save(
                    self.spec(notes="again"), dataset_changes.preview(self.spec(notes="again"))["revision"]
                ),
            ),
            ("check save", lambda: checks.save_check("tickets", CHECK)),
            (
                "drift labels",
                lambda: drift.append_labels("tickets", [{"row": {"text": "new"}, "labels": {"urgent": True}}], Q),
            ),
            ("check remove", lambda: checks.remove_check("tickets")),
            ("test lock", lambda: testsplit.lock("tickets", 0.3, seed=1)),
            ("test remove", lambda: testsplit.remove("tickets")),
            (
                "bundle replace",
                lambda: bundles.import_bundle(
                    bundle, replace=True, preview_revision=bundles.preview_bundle(bundle)["revision"]
                ),
            ),
            ("delete", lambda: workbench.delete_dataset("tickets")),
        ]
        for name, write in writers:
            with self.subTest(writer=name):
                before = self.current()
                count = len(self.kept())
                write()
                self.assertEqual(len(self.kept()), count + 1)
                newest = history.history_dir() / "tickets" / (self.kept()[-1] + ".json")
                self.assertEqual(newest.read_bytes(), before)

    def test_no_module_writes_dataset_files_outside_write_dataset(self):
        # Review appends (decisions.append) and agreement settling write through workbench.write_dataset too; this
        # keeps any new writer from bypassing the snapshot.
        for path in JEV.glob("*.py"):
            if path.name in ("workbench.py", "history.py"):
                continue
            source = path.read_text()
            with self.subTest(module=path.name):
                for match in re.finditer(r"_dataset_path\([^)]*\)[^\n]*", source):
                    self.assertNotRegex(match.group(0), r"\.(write_text|write_bytes|unlink|replace|rename|open)\(")
                self.assertNotIn("datasets_dir()", source)
        for module in ("decisions.py", "agreement.py", "drift.py", "checks.py", "testsplit.py", "bundles.py"):
            self.assertIn("workbench.write_dataset(", (JEV / module).read_text())

    def test_identical_content_is_not_duplicated(self):
        saved = workbench.save_dataset(self.spec())
        workbench.write_dataset(saved)  # same text: nothing to undo
        self.assertEqual(self.kept(), [])
        first = self.current()
        workbench.save_dataset(self.spec(notes="b"))
        path = workbench._dataset_path("tickets")
        path.write_bytes(first)  # the file goes back to the kept content by hand
        workbench.save_dataset(self.spec(notes="c"))
        self.assertEqual(len(self.kept()), 1)
        self.assertEqual(history.snapshot("tickets"), history.snapshot("tickets"))
        self.assertEqual(len(self.kept()), 2)

    def test_newest_twenty_are_kept_in_order(self):
        for n in range(history.KEEP + 5):
            workbench.save_dataset(self.spec(notes="version %d" % n))
        kept = self.kept()
        self.assertEqual(len(kept), history.KEEP)
        self.assertEqual(kept, sorted(kept))
        listed = history.revisions("tickets")["revisions"]
        self.assertEqual([r["revision"] for r in listed], kept[::-1])
        oldest = json.loads((history.history_dir() / "tickets" / (kept[0] + ".json")).read_text())
        self.assertEqual(oldest["notes"], "version 4")

    def test_listing_has_counts_and_question_ids_but_no_label_values_or_rows(self):
        workbench.save_dataset(self.spec())
        checks.save_check("tickets", CHECK)
        testsplit.lock("tickets", 0.3, seed=1)
        workbench.save_dataset(self.spec(notes="next"))
        report = history.revisions("tickets")
        self.assertTrue(report["exists"])
        entry = report["revisions"][0]
        self.assertEqual((entry["rows"], entry["labeled"], entry["questions"], entry["checks"]), (7, 7, ["urgent"], 1))
        self.assertGreaterEqual(entry["test_rows"], 2)
        text = json.dumps(report)
        for secret in ("secret-label", "private-input", "_expect", "ticket 1"):
            self.assertNotIn(secret, text)

    def test_listing_keeps_other_revisions_when_an_older_file_cannot_be_read(self):
        for version in ("first", "second", "third", "current"):
            workbench.save_dataset(self.spec(notes=version))
        paths = history._revisions("tickets")
        blocked = paths[1]
        original = {path: path.read_bytes() for path in [*paths, workbench._dataset_path("tickets")]}
        expected = history.revisions("tickets")
        entry = expected["revisions"][1]
        expected["revisions"][1] = {
            "revision": blocked.stem,
            "at": entry["at"],
            "current": False,
            "error": "Not a readable dataset file",
        }
        read_bytes = Path.read_bytes

        for failure in (PermissionError, OSError):

            def read_with_error(path, failure=failure):
                if path == blocked:
                    raise failure("cannot read archived file")
                return read_bytes(path)

            with self.subTest(failure=failure), patch.object(Path, "read_bytes", read_with_error):
                self.assertEqual(history.revisions("tickets"), expected)

        self.assertEqual(history._revisions("tickets"), paths)
        self.assertEqual({path: path.read_bytes() for path in original}, original)

    def test_delete_keeps_history_and_restore_recreates_the_dataset(self):
        workbench.save_dataset(self.spec(notes="keep me"))
        workbench.delete_dataset("tickets")
        self.assertEqual([d["id"] for d in workbench.list_datasets()], [])
        self.assertEqual([d["id"] for d in history.recovery_list()["datasets"]], ["tickets"])
        [entry] = history.revisions("tickets")["revisions"]
        self.assertFalse(history.revisions("tickets")["exists"])
        report = history.preview("tickets", entry["revision"])
        self.assertEqual((report["exists"], report["revision"], report["rows"]["after"]), (False, "missing", 7))
        self.assertFalse(workbench._dataset_path("tickets").exists(), "preview writes nothing")
        restored = history.restore("tickets", entry["revision"], report["revision"])
        self.assertEqual(restored["notes"], "keep me")
        self.assertEqual(workbench.load_dataset("tickets")["rows"], rows())
        self.assertEqual(history.recovery_list(), {"datasets": [], "damaged": []})

    def test_restore_is_undoable_and_brings_back_the_revisions_check(self):
        workbench.save_dataset(self.spec())
        checks.save_check("tickets", CHECK)
        with_check = self.current()
        checks.remove_check("tickets")
        changed = self.spec(data=rows()[:3], notes="smaller")
        workbench.save_dataset(changed)
        before_restore = self.current()
        target = [r for r in history.revisions("tickets")["revisions"] if r["checks"]][0]["revision"]
        report = history.preview("tickets", target)
        self.assertEqual(report["restoring"], target)
        self.assertEqual((report["rows"]["before"], report["rows"]["after"]), (3, 7))
        self.assertEqual((report["check"], report["check_changed"]), ("preserved", True))
        self.assertNotIn("secret-label", json.dumps(report))
        self.assertEqual(self.current(), before_restore)
        restored = history.restore("tickets", target, report["revision"])
        self.assertEqual(restored["check"]["gates"], {"urgent": 0.8})
        self.assertEqual(json.loads(with_check)["check"], workbench.load_dataset("tickets")["check"])
        # The file the restore replaced is now the newest revision, so the restore can be undone.
        newest = self.kept()[-1]
        self.assertEqual((history.history_dir() / "tickets" / (newest + ".json")).read_bytes(), before_restore)
        undo = history.preview("tickets", newest)
        history.restore("tickets", newest, undo["revision"])
        self.assertEqual(workbench.load_dataset("tickets")["notes"], "smaller")
        self.assertNotIn("check", workbench.load_dataset("tickets"))

    def test_restore_brings_back_the_revisions_guidelines_and_writes_no_notes(self):
        workbench.save_dataset(self.spec())
        guidelines.save("tickets", {"urgent": {"note": "Urgent means a customer is blocked today."}})
        guidelines.save("tickets", {"urgent": {"note": "Rewritten note."}})
        target = self.kept()[-1]  # the file holding the first note
        report = history.preview("tickets", target)
        self.assertEqual(report["guidelines"]["changed"], ["urgent"])
        self.assertNotIn("Urgent means", json.dumps(report))
        history.restore("tickets", target, report["revision"])
        self.assertEqual(
            workbench.load_dataset("tickets")["guidelines"]["urgent"]["note"],
            "Urgent means a customer is blocked today.",
        )
        # A revision whose guideline names a question the restore no longer has: dropped, reported, never written.
        raw = json.loads((history.history_dir() / "tickets" / (target + ".json")).read_text())
        raw["guidelines"]["gone"] = {"note": "for a removed question"}
        (history.history_dir() / "tickets" / (target + ".json")).write_text(json.dumps(raw))
        report = history.preview("tickets", target)
        restored = history.restore("tickets", target, report["revision"])
        self.assertTrue(restored["guidelines_dropped"])
        saved = workbench.load_dataset("tickets")
        self.assertNotIn("guidelines_dropped", saved)
        self.assertEqual(sorted(saved["guidelines"]), ["urgent"])

    def test_stale_preview_is_rejected_without_writing(self):
        workbench.save_dataset(self.spec())
        workbench.save_dataset(self.spec(notes="two"))
        target = self.kept()[0]
        report = history.preview("tickets", target)
        checks.save_check("tickets", CHECK)  # someone else's change after the preview
        before, kept = self.current(), self.kept()
        held, token = [], dataset_changes._revision

        def checked_token(dataset_id):
            held.append(workbench._DATASET_LOCK._is_owned())
            return token(dataset_id)

        with patch.object(dataset_changes, "_revision", checked_token):
            with self.assertRaisesRegex(WorkbenchError, "Preview the restore again"):
                history.restore("tickets", target, report["revision"])
            with self.assertRaisesRegex(WorkbenchError, "Preview the restore again"):
                history.restore("tickets", target, None)
        self.assertEqual((self.current(), self.kept()), (before, kept))
        self.assertEqual(held, [True], "the file token is compared under the dataset update lock")

    def test_stale_delete_is_refused_under_the_lock_without_writing(self):
        workbench.save_dataset(self.spec())
        [shown] = [entry["revision"] for entry in workbench.list_datasets()]  # what the catalog displayed
        checks.save_check("tickets", CHECK)  # another tab's change after the catalog loaded
        before, kept = self.current(), self.kept()
        held, verify = [], workbench.verify_dataset_revision

        def checked_verify(dataset, expected):
            held.append(workbench._DATASET_LOCK._is_owned())
            return verify(dataset, expected)

        with patch.object(workbench, "verify_dataset_revision", checked_verify):
            for stale in (shown, "None"):  # the save route sends an explicit null as "None"
                with self.subTest(stale=stale), self.assertRaisesRegex(workbench.DatasetChanged, "Select Load"):
                    workbench.delete_dataset("tickets", expected_revision=stale)
            self.assertEqual((self.current(), self.kept()), (before, kept))
            [fresh] = [entry["revision"] for entry in workbench.list_datasets()]
            self.assertTrue(workbench.delete_dataset("tickets", expected_revision=fresh))
        self.assertEqual(held, [True, True, True], "the revision is compared under the dataset update lock")
        self.assertFalse(workbench._dataset_path("tickets").exists())
        self.assertEqual(history._revision_path("tickets", self.kept()[-1]).read_bytes(), before)

    def test_restore_recovers_a_damaged_current_file_and_keeps_its_bytes(self):
        original = rows()
        original[0]["_test"] = True
        workbench.save_dataset(self.spec(original, notes="recover this revision"))
        workbench.save_dataset(self.spec(original, notes="later version"))
        [target] = self.kept()
        path = workbench._dataset_path("tickets")

        depth = sys.getrecursionlimit() + 10
        damaged = {
            "invalid JSON": b'{"private-input":',
            "no rows list": b'{"rows": "secret-label"}',
            "unusable current check": json.dumps({"check": dict(CHECK, min_accuracy=10**400)}).encode(),
            "JSON nesting exceeds parser limit": b"[" * depth + b"0" + b"]" * depth,
        }
        for case, broken in damaged.items():
            with self.subTest(case=case):
                path.write_bytes(broken)
                self.assertEqual(workbench.list_datasets(), [])
                recovery = history.recovery_list()
                self.assertEqual(recovery["datasets"], [])
                self.assertEqual([entry["id"] for entry in recovery["damaged"]], ["tickets"])
                report = history.preview("tickets", target)
                self.assertTrue(report["exists"])
                self.assertIn("damaged", report["current_warning"])
                self.assertIn("scoring history", report["history_warning"])
                self.assertEqual(report["rows"], {"after": len(original)})
                self.assertEqual(report["test"], {"after": 1})
                self.assertNotIn("private-input", json.dumps(report))
                self.assertNotIn("secret-label", json.dumps(report))
                self.assertEqual(self.current(), broken)

                changed = broken + b"\n"
                path.write_bytes(changed)
                with self.assertRaisesRegex(WorkbenchError, "Preview the restore again"):
                    history.restore("tickets", target, report["revision"])
                self.assertEqual(self.current(), changed)

                report = history.preview("tickets", target)
                history.restore("tickets", target, report["revision"])
                self.assertEqual(workbench.load_dataset("tickets")["notes"], "recover this revision")
                self.assertEqual(history._revision_path("tickets", self.kept()[-1]).read_bytes(), changed)
                self.assertIn("error", history.revisions("tickets")["revisions"][0])
                self.assertEqual(history.recovery_list(), {"datasets": [], "damaged": []})

    def test_recovery_catalog_keeps_other_results_when_current_or_newest_files_cannot_be_read(self):
        workbench.save_dataset(self.spec())
        workbench.save_dataset(self.spec(notes="later version"))
        workbench.save_dataset(dict(self.spec(), name="Deleted"))
        workbench.delete_dataset("deleted")
        workbench.save_dataset(dict(self.spec(), name="Archived"))
        workbench.delete_dataset("archived")
        blocked = {workbench._dataset_path("tickets"), history._revisions("archived")[-1]}
        read_bytes = Path.read_bytes

        def read_with_permissions(path):
            if path in blocked:
                raise PermissionError("cannot read dataset file")
            return read_bytes(path)

        with patch.object(Path, "read_bytes", read_with_permissions):
            recovery = history.recovery_list()
        self.assertEqual([entry["id"] for entry in recovery["datasets"]], ["deleted"])
        self.assertEqual(recovery["damaged"], [])

    def test_restore_reports_a_malformed_revision_check_before_removing_it(self):
        dataset = workbench.save_dataset(self.spec())
        workbench.write_dataset(dict(dataset, check="unreadable check"))
        workbench.write_dataset(dataset)
        target = self.kept()[-1]
        preview = history.preview("tickets", target)
        self.assertEqual(preview["check"], "removed")
        self.assertIn("must be an object", preview["check_dropped"])
        restored = history.restore("tickets", target, preview["revision"])
        self.assertEqual(restored["check_dropped"], preview["check_dropped"])
        self.assertNotIn("check_dropped", workbench.load_dataset("tickets"))

    def test_restore_preserves_a_legacy_check_without_a_timestamp(self):
        dataset = workbench.save_dataset(self.spec())
        workbench.write_dataset(dict(dataset, check=CHECK))
        workbench.write_dataset(dataset)
        target = self.kept()[-1]
        preview = history.preview("tickets", target)
        restored = history.restore("tickets", target, preview["revision"])
        self.assertNotIn("saved_at", restored["check"])

    def test_restore_keeps_test_looks_recorded_since_the_revision(self):
        workbench.save_dataset(self.spec())
        testsplit.lock("tickets", 0.3, seed=1)
        workbench.save_dataset(self.spec(notes="after split", data=workbench.load_dataset("tickets")["rows"]))
        target = self.kept()[-1]
        dataset = workbench.load_dataset("tickets")
        dataset["test"]["looks"].append(
            {"at": "2026-11-01T00:00:00Z", "gates": {"urgent": 0.5}, "signal": "confidence"}
        )
        workbench.write_dataset(dataset)
        report = history.preview("tickets", target)
        history.restore("tickets", target, report["revision"])
        self.assertEqual(len(workbench.load_dataset("tickets")["test"]["looks"]), 1)

    def test_restoring_a_deleted_dataset_keeps_looks_recorded_after_the_revision(self):
        workbench.save_dataset(self.spec())
        testsplit.lock("tickets", 0.3, seed=1)
        workbench.save_dataset(self.spec(notes="after split", data=workbench.load_dataset("tickets")["rows"]))
        target = self.kept()[-1]  # the split, with no looks yet
        dataset = workbench.load_dataset("tickets")
        dataset["test"]["looks"].append(
            {"at": "2026-11-01T00:00:00Z", "gates": {"urgent": 0.5}, "signal": "confidence"}
        )
        workbench.write_dataset(dataset)
        workbench.delete_dataset("tickets")
        report = history.preview("tickets", target)
        history.restore("tickets", target, report["revision"])
        self.assertEqual(len(workbench.load_dataset("tickets")["test"]["looks"]), 1)

    def test_restore_recovers_looks_after_a_split_was_removed(self):
        workbench.save_dataset(self.spec())
        testsplit.lock("tickets", 0.3, seed=1)
        target = history.snapshot("tickets")
        dataset = workbench.load_dataset("tickets")
        look = {"at": "2026-11-01T00:00:00Z", "gates": {"urgent": 0.5}, "signal": "confidence"}
        dataset["test"]["looks"].append(look)
        workbench.write_dataset(dataset)
        workbench.write_dataset(dict(dataset, test={"looks": 1}))
        workbench.write_dataset(dataset)
        testsplit.remove("tickets")
        self.assertNotIn("test", workbench.load_dataset("tickets"))
        report = history.preview("tickets", target)
        restored = history.restore("tickets", target, report["revision"])
        self.assertEqual(restored["test"]["looks"], [look])

    def test_deleted_restore_keeps_the_newest_looks_in_order_at_the_cap(self):
        workbench.save_dataset(self.spec())
        testsplit.lock("tickets", 0.3, seed=1)

        def look(n):
            return {"at": "2026-11-01T00:00:%02dZ" % (n % 60), "n": n, "gates": {"urgent": 0.5}, "signal": "confidence"}

        cap = testsplit.MAX_LOOKS_KEPT
        dataset = workbench.load_dataset("tickets")
        dataset["test"]["looks"] = [look(n) for n in range(1, cap + 1)]
        workbench.write_dataset(dataset)
        dataset["test"]["looks"] = [look(n) for n in range(2, cap + 2)]
        workbench.write_dataset(dataset)
        workbench.delete_dataset("tickets")
        target = self.kept()[-1]  # the file as deleted: looks 2..cap+1
        report = history.preview("tickets", target)
        history.restore("tickets", target, report["revision"])
        looks = workbench.load_dataset("tickets")["test"]["looks"]
        self.assertEqual([x["n"] for x in looks], list(range(2, cap + 2)))

    def test_restore_keeps_identical_looks_scored_in_the_same_second(self):
        workbench.save_dataset(self.spec())
        testsplit.lock("tickets", 0.3, seed=1)
        dataset = workbench.load_dataset("tickets")
        same = {"at": "2026-11-01T00:00:00Z", "gates": {"urgent": 0.5}, "signal": "confidence"}
        dataset["test"]["looks"] = [dict(same), dict(same)]
        workbench.write_dataset(dataset)
        target = self.kept()[-1]  # the split before any look
        report = history.preview("tickets", target)
        history.restore("tickets", target, report["revision"])
        self.assertEqual(len(workbench.load_dataset("tickets")["test"]["looks"]), 2)
        workbench.delete_dataset("tickets")  # every kept revision holds both looks now: not doubled
        target = self.kept()[-1]
        report = history.preview("tickets", target)
        history.restore("tickets", target, report["revision"])
        self.assertEqual(len(workbench.load_dataset("tickets")["test"]["looks"]), 2)

    def test_two_locks_with_identical_members_and_dates_keep_independent_windows(self):
        workbench.save_dataset(self.spec())
        for count in (1, 2):
            dataset = testsplit.lock("tickets", 0.3, seed=1)
            dataset["test"]["locked_at"] = "2026-11-01T00:00:00Z"
            workbench.write_dataset(dataset)
            target = history.snapshot("tickets")
            dataset["test"]["looks"] = [{"at": "same"}] * count
            workbench.write_dataset(dataset)
            testsplit.remove("tickets")
            if count == 1:
                first = target
        for revision, expected in [(target, 2), (first, 1), (target, 2)]:
            report = history.preview("tickets", revision)
            restored = history.restore("tickets", revision, report["revision"])
            self.assertEqual(restored["test"]["looks"], [{"at": "same"}] * expected)

    def test_legacy_window_does_not_cross_an_unlocked_revision(self):
        workbench.save_dataset(self.spec())
        dataset = testsplit.lock("tickets", 0.3, seed=1)
        del dataset["test"]["split_id"]
        workbench.write_dataset(dataset)
        target = history.snapshot("tickets")
        dataset["test"]["looks"] = [{"at": "first split"}]
        workbench.write_dataset(dataset)
        testsplit.remove("tickets")
        dataset["test"]["looks"] = [{"at": "other split"}]
        workbench.write_dataset(dataset)
        report = history.preview("tickets", target)
        restored = history.restore("tickets", target, report["revision"])
        self.assertEqual(restored["test"]["looks"], [{"at": "first split"}])
        restored["test"]["looks"].append({"at": "after restore"})
        workbench.write_dataset(restored)
        report = history.preview("tickets", target)
        again = history.restore("tickets", target, report["revision"])
        self.assertEqual(again["test"], restored["test"])

    def test_two_legacy_revisions_recover_looks_from_the_same_restored_split(self):
        workbench.save_dataset(self.spec())
        legacy = testsplit.lock("tickets", 0.3, seed=1)
        del legacy["test"]["split_id"]
        workbench.write_dataset(legacy)
        first = history.snapshot("tickets")
        workbench.write_dataset(dict(legacy, notes="second revision"))
        second = history.snapshot("tickets")
        testsplit.remove("tickets")

        def restore(revision):
            report = history.preview("tickets", revision)
            return history.restore("tickets", revision, report["revision"])

        initial = restore(second)
        initial["test"]["looks"].append({"at": "after restore"})
        workbench.write_dataset(initial)
        self.assertEqual(restore(first)["test"], initial["test"])
        self.assertEqual(restore(second)["test"], initial["test"])

    def test_replacing_test_inputs_starts_an_independent_split(self):
        workbench.save_dataset(self.spec())
        original = testsplit.lock("tickets", 0.3, seed=1)
        original["test"]["looks"].append({"at": "scored"})
        workbench.write_dataset(original)
        target = history.snapshot("tickets")

        same = copy.deepcopy(original)
        same["rows"].reverse()
        for row in same["rows"]:
            if row.get("_test"):
                row["_expect"] = {"urgent": False}
        saved = workbench.save_dataset(same)
        self.assertEqual(saved["test"], original["test"])

        edited = next(row for row in saved["rows"] if row.get("_test"))
        edited["text"] += " edited"
        replacement = workbench.save_dataset(saved)
        self.assertNotEqual(replacement["test"]["split_id"], original["test"]["split_id"])
        self.assertEqual(replacement["test"]["looks"], [])
        report = history.preview("tickets", target)
        restored = history.restore("tickets", target, report["revision"])
        self.assertEqual(restored["test"], original["test"])

    def test_unreadable_older_revision_warns_when_it_breaks_a_legacy_chain(self):
        workbench.save_dataset(self.spec())
        legacy = testsplit.lock("tickets", 0.3, seed=1)
        del legacy["test"]["split_id"]
        workbench.write_dataset(legacy)
        first = history.snapshot("tickets")
        workbench.write_dataset(dict(legacy, notes="intervening revision"))
        damaged = history.snapshot("tickets")
        workbench.write_dataset(dict(legacy, notes="later revision"))
        second = history.snapshot("tickets")
        history._revision_path("tickets", damaged).write_bytes(b"\xff")

        earlier = history.preview("tickets", first)
        restored = history.restore("tickets", first, earlier["revision"])
        restored["test"]["looks"].append({"at": "after restore"})
        workbench.write_dataset(restored)

        later = history.preview("tickets", second)
        self.assertIn("unreadable", later["history_warning"])
        restored = history.restore("tickets", second, later["revision"])
        self.assertEqual(restored["history_warning"], later["history_warning"])
        self.assertEqual(restored["test"]["looks"], [])

    def test_latest_capped_window_keeps_a_repeated_final_look(self):
        workbench.save_dataset(self.spec())
        dataset = testsplit.lock("tickets", 0.3, seed=1)
        a, b = {"at": "same"}, {"at": "other"}
        dataset["test"]["looks"] = [a] * testsplit.MAX_LOOKS_KEPT
        workbench.write_dataset(dataset)
        target = history.snapshot("tickets")
        for new in (b, a):
            dataset["test"]["looks"] = dataset["test"]["looks"][1:] + [new]
            workbench.write_dataset(dataset)
        testsplit.remove("tickets")
        report = history.preview("tickets", target)
        restored = history.restore("tickets", target, report["revision"])
        self.assertEqual(restored["test"]["looks"], [a] * (testsplit.MAX_LOOKS_KEPT - 2) + [b, a])

    def test_damaged_intervening_revision_warns_in_preview_and_restore(self):
        workbench.save_dataset(self.spec())
        dataset = testsplit.lock("tickets", 0.3, seed=1)
        target = history.snapshot("tickets")
        dataset["test"]["looks"] = [{"at": "lost"}]
        workbench.write_dataset(dataset)
        testsplit.remove("tickets")
        damaged = history._revision_path("tickets", self.kept()[-1])
        damaged.write_bytes(b"\xff")
        report = history.preview("tickets", target)
        self.assertIn("unreadable", report["history_warning"])
        restored = history.restore("tickets", target, report["revision"])
        self.assertEqual(report["history_warning"], restored["history_warning"])
        self.assertNotIn("history_warning", workbench.load_dataset("tickets"))
        self.assertEqual(restored["test"]["looks"], [])

    def test_ids_and_revisions_are_validated_against_traversal(self):
        workbench.save_dataset(self.spec())
        workbench.save_dataset(self.spec(notes="two"))
        good = self.kept()[0]
        for bad_id in ("../tickets", ".history", "", "Tickets", "a/b", "x" * 61):
            with self.subTest(id=bad_id), self.assertRaisesRegex(WorkbenchError, "Invalid dataset id"):
                history.revisions(bad_id)
            with self.subTest(id=bad_id), self.assertRaisesRegex(WorkbenchError, "Invalid dataset id"):
                history.preview(bad_id, good)
        for bad in ("../../tickets", good + "/../x", good[:-1], None, 3, "../tickets", good + ".json"):
            with self.subTest(revision=bad), self.assertRaisesRegex(WorkbenchError, "Invalid revision id"):
                history.preview("tickets", bad)
        with self.assertRaisesRegex(WorkbenchError, "no longer kept"):
            history.preview("tickets", "20000101T000000000000Z-000000000000")

    def test_revision_named_for_another_dataset_is_refused(self):
        workbench.save_dataset(self.spec())
        workbench.save_dataset(self.spec(notes="two"))
        path = history.history_dir() / "tickets" / (self.kept()[0] + ".json")
        raw = json.loads(path.read_text())
        raw["name"] = "Other"
        path.write_text(json.dumps(raw))
        with self.assertRaisesRegex(WorkbenchError, "different dataset"):
            history.preview("tickets", self.kept()[0])

    def test_history_is_never_listed_or_bundled(self):
        workbench.save_dataset(self.spec())
        workbench.save_dataset(self.spec(notes="two"))
        self.assertTrue((workbench.datasets_dir() / ".history").is_dir())
        self.assertEqual([d["id"] for d in workbench.list_datasets()], ["tickets"])
        self.assertEqual([d["id"] for d in checks.listed()], [])
        with self.assertRaisesRegex(WorkbenchError, "Invalid dataset id"):
            workbench.load_dataset(".history")
        exported = bundles.export_bundle("tickets")
        import io
        import zipfile

        with zipfile.ZipFile(io.BytesIO(base64.b64decode(exported["data"]))) as archive:
            self.assertEqual(archive.namelist(), ["dataset.json"])
            self.assertNotIn(".history", archive.read("dataset.json").decode())

    def test_revisions_never_hold_model_answers(self):
        workbench.save_dataset(self.spec())
        checks.save_check("tickets", CHECK)
        testsplit.lock("tickets", 0.3, seed=1)
        drift.append_labels(
            "tickets",
            [
                {
                    "row": {"text": "new one"},
                    "labels": {"urgent": True},
                    "answers": {"urgent": 0.97},
                    "candidates": {"urgent": [True]},
                }
            ],
            Q,
        )
        workbench.delete_dataset("tickets")
        allowed = {"id", "name", "notes", "saved_at", "questions", "rules", "check", "test", "rows"}
        for path in (history.history_dir() / "tickets").glob("*.json"):
            dataset = json.loads(path.read_text())
            self.assertLessEqual(set(dataset), allowed)
            for row in dataset["rows"]:
                if isinstance(row, dict):
                    self.assertLessEqual(set(row) - {"text", "note"}, {"_expect", "_test"})
            self.assertNotIn("0.97", path.read_text())
            self.assertNotIn("candidates", path.read_text())
            self.assertNotIn("answers", path.read_text())


if __name__ == "__main__":
    unittest.main()
