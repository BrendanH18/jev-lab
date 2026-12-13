import base64
import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from helpers import FakeClient
from jev import bundles, checks, images, workbench

Q = {
    "damaged": {"type": "noul", "instructions": "Is the bag in `photo` damaged?"},
    "where": {"type": "box", "instructions": "The bag in `photo`"},
}
CHECK = {
    "gates": {"damaged": 0.8},
    "signal": "confidence",
    "bound": "estimate",
    "model": "jev-1.14.0",
    "tuned_on": "jev-1.14.0",
    "min_accuracy": 0.95,
    "min_coverage": 0.5,
    "slice_targets": [{"field": "text", "value": "broken", "min_accuracy": 0.95, "min_coverage": 0.5}],
}


def encoded(files):
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    return base64.b64encode(out.getvalue()).decode("ascii")


def contents(data):
    with zipfile.ZipFile(io.BytesIO(base64.b64decode(data))) as archive:
        return {name: archive.read(name) for name in archive.namelist()}


class BundleTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.patch = patch.object(workbench, "WORKBENCH_DIR", self.root / "source")
        self.patch.start()
        self.addCleanup(self.patch.stop)

    def saved(self):
        dataset = workbench.save_dataset(
            {
                "name": "Photo check",
                "notes": "Human labels",
                "questions": Q,
                "rows": [
                    {"text": "broken", "_image": "torn-bag", "_expect": {"damaged": True}},
                    {"text": "fine", "_image": "intact-bag", "_expect": {"damaged": False}, "_test": True},
                ],
            }
        )
        dataset = checks.save_check(dataset["id"], CHECK)
        dataset["test"] = {
            "locked_at": "2026-11-05T01:00:00Z",
            "looks": [
                {"at": "2026-11-05T02:00:00Z", "gates": {"damaged": 0.8}, "signal": "confidence", "model": "jev-1.14.0"}
            ],
        }
        workbench.write_dataset(dataset)
        return dataset

    def test_round_trip_picture_check_history_and_preview_is_read_only(self):
        original = self.saved()
        exported = bundles.export_bundle(original["id"])
        self.assertEqual(exported["filename"], "photo-check.zip")
        with patch.object(workbench, "WORKBENCH_DIR", self.root / "destination"):
            preview = bundles.preview_bundle(exported["data"])
            self.assertEqual(preview["images"], 2)
            self.assertEqual(preview["summary"]["test"]["looks"], 1)
            self.assertEqual(preview["summary"]["test"]["labeled"], 1)
            self.assertEqual(preview["dataset"]["test"], original["test"])
            self.assertFalse(preview["exists"])
            self.assertIsNone(preview["revision"])
            self.assertFalse(workbench.WORKBENCH_DIR.exists())
            imported = bundles.import_bundle(exported["data"])
            self.assertEqual(imported["check"], original["check"])
            self.assertIsNotNone(workbench.test_split_id(imported["test"]))
            self.assertEqual({k: v for k, v in imported["test"].items() if k != "split_id"}, original["test"])
            self.assertEqual(imported["questions"], Q)
            for row, prior in zip(imported["rows"], original["rows"]):
                self.assertEqual(row["_expect"], prior["_expect"])
                self.assertEqual(row.get("_test"), prior.get("_test"))
                self.assertTrue(workbench.IMAGE_FILE.fullmatch(row["_image"]))
                self.assertEqual(workbench.picture_asset(row["_image"])["data"], images.sample_bytes(prior["_image"]))
            # The imported photos can travel again without access to the original sample names.
            again = bundles.export_bundle(imported["id"])
            preview = bundles.preview_bundle(again["data"])
            self.assertTrue(preview["exists"])
            portable = preview["dataset"]
            self.assertEqual(portable["rows"][0], imported["rows"][0])
            self.assertEqual(portable["rows"][1], {k: v for k, v in imported["rows"][1].items() if k != "_expect"})
            self.assertNotIn("split_id", portable["test"])
            replacement = bundles.import_bundle(again["data"], replace=True, preview_revision=preview["revision"])
            self.assertNotEqual(replacement["test"]["split_id"], imported["test"]["split_id"])

    def test_collision_requires_explicit_replace_and_can_rename(self):
        dataset = self.saved()
        data = bundles.export_bundle(dataset["id"])["data"]
        before = workbench._dataset_path(dataset["id"]).read_bytes()
        with self.assertRaisesRegex(workbench.WorkbenchError, "Confirm replacement"):
            bundles.import_bundle(data)
        with self.assertRaisesRegex(workbench.WorkbenchError, "Preview the bundle again"):
            bundles.import_bundle(data, replace=True)
        self.assertEqual(workbench._dataset_path(dataset["id"]).read_bytes(), before)
        self.assertEqual(bundles.import_bundle(data, name="Another dataset")["id"], "another-dataset")
        with self.assertRaisesRegex(workbench.WorkbenchError, "true or false"):
            bundles.import_bundle(data, replace="true")

    def test_replacement_rejects_wrong_destination_and_revisions_changed_since_preview(self):
        dataset = self.saved()
        data = bundles.export_bundle(dataset["id"])["data"]
        original = workbench._dataset_path(dataset["id"]).read_bytes()
        source_preview = bundles.preview_bundle(data)
        name = "Renamed destination"
        target = workbench._dataset_path("renamed-destination")
        target.write_bytes(original)  # even identical bytes cannot transfer confirmation to another ID
        with self.assertRaisesRegex(workbench.WorkbenchError, "Preview the bundle again"):
            bundles.import_bundle(data, name, True, source_preview["revision"])

        preview = bundles.preview_bundle(data, name)
        self.assertEqual(preview["dataset"]["id"], target.stem)
        workbench.save_dataset({"name": name, "rows": ["newer edits"]})
        newer = target.read_bytes()
        held, token = [], bundles._replacement_token

        def checked_token(*args):
            held.append(workbench._DATASET_LOCK._is_owned())
            return token(*args)

        with (
            patch.object(bundles, "_replacement_token", checked_token),
            self.assertRaisesRegex(workbench.WorkbenchError, "Preview the bundle again"),
        ):
            bundles.import_bundle(data, name, True, preview["revision"])
        self.assertEqual(held, [True], "the saved revision is compared under the dataset update lock")
        self.assertEqual(target.read_bytes(), newer)
        self.assertEqual(workbench._dataset_path(dataset["id"]).read_bytes(), original)
        self.assertFalse(workbench.images_dir().exists())

        updated = bundles.preview_bundle(data, name)
        self.assertNotEqual(preview["revision"], updated["revision"])
        self.assertEqual(bundles.import_bundle(data, name, True, updated["revision"])["id"], target.stem)

    def test_replacement_preview_cannot_authorize_another_archive(self):
        saved = self.saved()
        first = bundles.export_bundle(saved["id"])["data"]
        alternate = workbench.save_dataset({"name": "Other source", "rows": ["Different archive"]})
        second = bundles.export_bundle(alternate["id"])["data"]
        path = workbench._dataset_path(saved["id"])
        before = path.read_bytes()
        preview = bundles.preview_bundle(first, saved["name"])

        with self.assertRaisesRegex(workbench.WorkbenchError, "Preview the bundle again"):
            bundles.import_bundle(second, saved["name"], True, preview["revision"])

        self.assertEqual(path.read_bytes(), before)
        alternate_preview = bundles.preview_bundle(second, saved["name"])
        imported = bundles.import_bundle(second, saved["name"], True, alternate_preview["revision"])
        self.assertEqual(imported["rows"], ["Different archive"])

    def test_destination_creation_and_deletion_require_an_up_to_date_preview(self):
        data = bundles.export_bundle(self.saved()["id"])["data"]
        name = "New destination"
        missing = bundles.preview_bundle(data, name)
        self.assertFalse(missing["exists"])
        saved = workbench.save_dataset({"name": name, "rows": ["created since preview"]})
        with self.assertRaisesRegex(workbench.WorkbenchError, "Confirm replacement"):
            bundles.import_bundle(data, name)
        with self.assertRaisesRegex(workbench.WorkbenchError, "Preview the bundle again"):
            bundles.import_bundle(data, name, True, missing["revision"])
        self.assertEqual(workbench.load_dataset(saved["id"]), saved)
        preview = bundles.preview_bundle(data, name)
        workbench.delete_dataset(saved["id"])
        with self.assertRaisesRegex(workbench.WorkbenchError, "Preview the bundle again"):
            bundles.import_bundle(data, name, True, preview["revision"])
        self.assertFalse(workbench._dataset_path(saved["id"]).exists())
        self.assertEqual(bundles.import_bundle(data, name)["id"], saved["id"])

    def test_picture_slice_follows_renamed_picture_and_still_passes_after_import(self):
        dataset = self.saved()
        target = {"field": "_image", "value": "torn-bag", "min_accuracy": 1, "min_coverage": 1}
        checks.save_check(dataset["id"], dict(CHECK, min_accuracy=1, slice_targets=[target]))
        client = FakeClient(lambda state, _: {"damaged": 0.99 if state["text"] == "broken" else 0.01})
        self.assertEqual(checks.run(client, dataset["id"])["status"], "pass")
        data = bundles.export_bundle(dataset["id"])["data"]
        with patch.object(workbench, "WORKBENCH_DIR", self.root / "destination"):
            preview = bundles.preview_bundle(data)
            renamed = preview["dataset"]["rows"][0]["_image"]
            self.assertNotEqual(renamed, "torn-bag")
            self.assertEqual(preview["dataset"]["check"]["slice_targets"], [dict(target, value=renamed)])
            imported = bundles.import_bundle(data)
            report = checks.run(client, imported["id"])
            self.assertEqual(report["status"], "pass")
            self.assertEqual(report["slice_targets"][0]["rows"], 1)
            again = bundles.export_bundle(imported["id"])["data"]
            self.assertEqual(bundles.preview_bundle(again)["dataset"]["check"], imported["check"])

    def test_export_and_import_allowlist_metadata(self):
        dataset = self.saved()
        dataset["answers"] = {"secret": "do not travel"}
        dataset["api_key"] = "do not travel"
        dataset["check"]["answers"] = "do not travel"
        dataset["check"]["slice_targets"][0]["result"] = "do not travel"
        dataset["test"]["looks"][0]["accuracy"] = "do not travel"
        workbench.write_dataset(dataset)
        data = bundles.export_bundle(dataset["id"])["data"]
        self.assertNotIn(b"do not travel", contents(data)["dataset.json"])
        files = contents(data)
        manifest = json.loads(files["dataset.json"])
        manifest["dataset"]["trace"] = "do not travel"
        files["dataset.json"] = json.dumps(manifest)
        self.assertNotIn("trace", bundles.preview_bundle(encoded(files))["dataset"])

    def test_check_without_a_recorded_save_date_can_travel(self):
        dataset = self.saved()
        dataset["check"].pop("saved_at")
        workbench.write_dataset(dataset)
        resaved = workbench.save_dataset(dataset)
        self.assertIsNone(resaved["check"]["saved_at"])
        exported = bundles.export_bundle(dataset["id"])
        self.assertEqual(bundles.preview_bundle(exported["data"])["dataset"]["check"], dataset["check"])

    def test_export_identifies_changed_picture_before_producing_an_unimportable_zip(self):
        dataset = self.saved()
        data = bundles.export_bundle(dataset["id"])["data"]
        imported = bundles.import_bundle(data, name="Imported")
        image = imported["rows"][0]["_image"]
        (workbench.images_dir() / image).write_bytes(images.sample_bytes("intact-bag"))
        with self.assertRaisesRegex(workbench.WorkbenchError, image):
            bundles.export_bundle(imported["id"])

    def test_image_slice_cannot_grow_when_two_picture_names_have_identical_bytes(self):
        dataset = self.saved()
        payload = base64.b64encode(images.sample_bytes("torn-bag")).decode()
        [upload] = workbench.save_pictures([{"data_base64": payload}])
        dataset["rows"].append({"text": "another bag", "_image": upload})
        workbench.write_dataset(dataset)
        target = {"field": "_image", "value": "torn-bag", "min_accuracy": 1}
        files = contents(bundles.export_bundle(dataset["id"])["data"])
        saved = checks.save_check(dataset["id"], dict(CHECK, slice_targets=[target]))
        with self.assertRaisesRegex(workbench.WorkbenchError, "would match additional rows"):
            bundles.export_bundle(dataset["id"])
        wrapper = json.loads(files["dataset.json"])
        wrapper["dataset"]["check"] = saved["check"]
        files["dataset.json"] = json.dumps(wrapper)
        data = encoded(files)
        with patch.object(workbench, "WORKBENCH_DIR", self.root / "destination"):
            for read in (bundles.preview_bundle, bundles.import_bundle):
                with self.assertRaisesRegex(workbench.WorkbenchError, "slice 'torn-bag' would match additional rows"):
                    read(data)
            self.assertFalse(workbench.WORKBENCH_DIR.exists())

    def test_rejects_invalid_archive_missing_picture_and_path_traversal(self):
        dataset = self.saved()
        files = contents(bundles.export_bundle(dataset["id"])["data"])
        for modified in [
            dict(files, **{"../evil": b"bad"}),
            {key: value for key, value in files.items() if key != "images/torn-bag"},
            dict(files, **{"images/torn-bag": b"not a photo"}),
        ]:
            with self.subTest(files=list(modified)):
                with self.assertRaises(workbench.WorkbenchError):
                    bundles.import_bundle(encoded(modified), name="Rejected")
        self.assertFalse(workbench._dataset_path("rejected").exists())
        for bad in ["not base64", base64.b64encode(b"not zip").decode(), ""]:
            with self.assertRaises(workbench.WorkbenchError):
                bundles.preview_bundle(bad)

    def test_rejects_oversized_expansion_and_duplicate_names(self):
        with self.assertRaisesRegex(workbench.WorkbenchError, "Expanded bundle"):
            bundles.preview_bundle(encoded({"dataset.json": b"x" * (bundles.MAX_BUNDLE_BYTES + 1)}))
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            archive.writestr("dataset.json", "{}")
            with self.assertWarns(UserWarning):
                archive.writestr("dataset.json", "{}")
        with self.assertRaisesRegex(workbench.WorkbenchError, "duplicate"):
            bundles.preview_bundle(base64.b64encode(buffer.getvalue()).decode())

    def test_rejects_invalid_version_check_history_and_hash(self):
        dataset = self.saved()
        original = contents(bundles.export_bundle(dataset["id"])["data"])
        for mutation in [
            lambda m: m.update(version=2),
            lambda m: m["dataset"]["check"].update(gates={"where": 0.8}),
            lambda m: m["dataset"]["test"].update(looks=["invalid"]),
            lambda m: m["dataset"].pop("test"),
        ]:
            manifest = json.loads(original["dataset.json"])
            mutation(manifest)
            modified = dict(original, **{"dataset.json": json.dumps(manifest)})
            with self.assertRaises(workbench.WorkbenchError):
                bundles.preview_bundle(encoded(modified))
        manifest = json.loads(original["dataset.json"])
        manifest["dataset"]["rows"][0]["_image"] = "0" * 16 + ".png"
        files = dict(original, **{"dataset.json": json.dumps(manifest)})
        files["images/" + "0" * 16 + ".png"] = files.pop("images/torn-bag")
        with self.assertRaisesRegex(workbench.WorkbenchError, "filename does not match"):
            bundles.preview_bundle(encoded(files))

    def test_existing_picture_is_never_overwritten(self):
        data = bundles.export_bundle(self.saved()["id"])["data"]
        preview = bundles.preview_bundle(data)
        name = preview["dataset"]["rows"][0]["_image"]
        workbench.images_dir().mkdir(parents=True)
        path = workbench.images_dir() / name
        path.write_bytes(b"different")
        with patch.object(Path, "read_bytes", side_effect=PermissionError("access denied")):
            for read in (bundles.preview_bundle, bundles.import_bundle):
                with self.assertRaisesRegex(workbench.WorkbenchError, "Could not read existing picture: " + name):
                    read(data, name="Rejected")
        with self.assertRaisesRegex(workbench.WorkbenchError, "different bytes"):
            bundles.preview_bundle(data)
        with self.assertRaisesRegex(workbench.WorkbenchError, "different bytes"):
            bundles.import_bundle(data, name="Rejected")
        self.assertEqual(path.read_bytes(), b"different")
        self.assertFalse(workbench._dataset_path("rejected").exists())

    def test_invalid_image_names_the_file_to_fix(self):
        data = bundles.export_bundle(self.saved()["id"])["data"]
        files = dict(contents(data), **{"images/torn-bag": b"not a picture"})
        with self.assertRaisesRegex(workbench.WorkbenchError, "torn-bag: Images must be PNG or JPEG"):
            bundles.preview_bundle(encoded(files))

    def test_text_dataset_without_questions_or_pictures(self):
        dataset = workbench.save_dataset({"name": "Plain", "rows": ["hello"]})
        data = bundles.export_bundle(dataset["id"])["data"]
        preview = bundles.preview_bundle(data)
        self.assertEqual(preview["images"], 0)
        self.assertEqual(preview["dataset"]["rows"], ["hello"])
        self.assertEqual(bundles.import_bundle(data, name="Imported")["rows"], ["hello"])
