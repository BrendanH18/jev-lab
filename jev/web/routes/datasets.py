"""Saved datasets and their rows: labels, repairs, history, guidelines, bundles, test splits and label agreement."""

from __future__ import annotations

from ... import (
    agreement,
    agreementsession,
    bundles,
    dataset_changes,
    dataset_edits,
    guidelines,
    health,
    history,
    preflight,
    prelabel,
    prelabel_drafts,
    testsplit,
)
from ... import workbench as wb
from ..app import App
from ..fields import expected_revision, item_id, signal


def _saved(dataset: dict) -> dict:
    # Return warnings separately so the revision describes only the data that was written.
    notes = {key: dataset.pop(key) for key in history.NOTES if key in dataset}
    return {"dataset": wb.dataset_summary(dataset), **notes}


def list_datasets(_app: App, _body: dict) -> dict:
    return {"datasets": wb.list_datasets()}


def save(_app: App, body: dict) -> dict:
    if "preview_revision" in body:
        return _saved(dataset_changes.save(body, body["preview_revision"]))
    return _saved(wb.save_dataset(body))


def preview(_app: App, body: dict) -> dict:
    return dataset_changes.preview(body)


def load(_app: App, body: dict) -> dict:
    dataset = wb.load_dataset(item_id(body))
    return {"dataset": dataset, "summary": wb.dataset_summary(dataset)}


def delete(_app: App, body: dict) -> dict:
    return {"deleted": wb.delete_dataset(item_id(body), expected_revision=expected_revision(body))}


# --- history, guidelines and bundles -------------------------------------------------------


def list_history(_app: App, body: dict) -> dict:
    return history.revisions(item_id(body))


def list_deleted(_app: App, _body: dict) -> dict:
    return history.recovery_list()


def preview_restore(_app: App, body: dict) -> dict:
    return history.preview(item_id(body), body.get("revision"))


def restore(_app: App, body: dict) -> dict:
    return _saved(history.restore(item_id(body), body.get("revision"), body.get("preview_revision")))


def load_guidelines(_app: App, body: dict) -> dict:
    return guidelines.load(item_id(body))


def save_guidelines(_app: App, body: dict) -> dict:
    return guidelines.save(item_id(body), body.get("guidelines"), expected_revision=expected_revision(body))


def export_bundle(_app: App, body: dict) -> dict:
    return bundles.export_bundle(item_id(body))


def preview_bundle(_app: App, body: dict) -> dict:
    return bundles.preview_bundle(body.get("data"), body.get("name"))


def import_bundle(_app: App, body: dict) -> dict:
    dataset = bundles.import_bundle(
        body.get("data"), body.get("name"), body.get("replace", False), body.get("preview_revision")
    )
    return {"dataset": wb.dataset_summary(dataset)}


# --- rows before a run: health, preflight, repairs and first labels ------------------------


def check_health(_app: App, body: dict) -> dict:
    return health.analyze(body.get("rows"), body.get("questions"), body.get("field"))


def check_rows(_app: App, body: dict) -> dict:
    return preflight.check(body.get("rows"), body.get("questions"))


def prepare_edits(_app: App, body: dict) -> dict:
    return dataset_edits.prepare(body.get("rows"), body.get("questions"))


def preview_edits(_app: App, body: dict) -> dict:
    return dataset_edits.preview(
        body.get("rows"), body.get("questions"), body.get("context"), body.get("action"), body.get("items")
    )


def apply_edits(_app: App, body: dict) -> dict:
    return dataset_edits.apply(
        body.get("rows"),
        body.get("questions"),
        body.get("context"),
        body.get("action"),
        body.get("items"),
        body.get("token"),
    )


def prelabel_queue(_app: App, body: dict) -> dict:
    return prelabel.prepare(body.get("rows"), body.get("questions"), body.get("field"), body.get("value"))


def apply_prelabels(_app: App, body: dict) -> dict:
    return prelabel.apply(body.get("rows"), body.get("questions"), body.get("items"))


def export_prelabel_csv(_app: App, body: dict) -> dict:
    return prelabel.export_labels(body.get("rows"), body.get("questions"), body.get("field"), body.get("value"))


def import_prelabel_csv(_app: App, body: dict) -> dict:
    return prelabel.import_labels(body.get("rows"), body.get("questions"), body.get("text"))


def export_prelabel_draft(_app: App, body: dict) -> dict:
    return prelabel_drafts.export_draft(body.get("rows"), body.get("questions"), body.get("items"))


def import_prelabel_draft(_app: App, body: dict) -> dict:
    return prelabel_drafts.import_draft(body.get("rows"), body.get("questions"), body.get("text"))


# --- the test split ------------------------------------------------------------------------


def lock_test(_app: App, body: dict) -> dict:
    share = body.get("share", testsplit.DEFAULT_SHARE)
    dataset = testsplit.lock(item_id(body), share, expected_revision=expected_revision(body))
    return {"dataset": wb.dataset_summary(dataset)}


def remove_test(_app: App, body: dict) -> dict:
    return {"removed": testsplit.remove(item_id(body), expected_revision=expected_revision(body))}


def score_test(_app: App, body: dict) -> dict:
    return testsplit.score(
        item_id(body),
        body.get("rows"),
        body.get("gates"),
        signal(body),
        body.get("rules"),
        body.get("model"),
        expected_revision=expected_revision(body),
    )


# --- label agreement -----------------------------------------------------------------------


def sample_agreement(_app: App, body: dict) -> dict:
    return agreement.sample(item_id(body), body.get("rows", 30), body.get("seed", 0))


def compare_agreement(_app: App, body: dict) -> dict:
    return agreement.compare(item_id(body), body.get("items"), body.get("text"))


def settle_agreement(_app: App, body: dict) -> dict:
    return agreement.settle(item_id(body), body.get("items"), expected_revision=expected_revision(body))


def export_agreement_session(_app: App, body: dict) -> dict:
    return agreementsession.export_session(
        item_id(body),
        body.get("context"),
        body.get("rows"),
        body.get("seed"),
        body.get("items"),
        body.get("settlements"),
    )


def import_agreement_session(_app: App, body: dict) -> dict:
    return agreementsession.import_session(item_id(body), body.get("session"))


ROUTES = {
    ("GET", "/api/workbench/datasets"): list_datasets,
    ("POST", "/api/workbench/datasets"): save,
    ("POST", "/api/workbench/datasets/preview"): preview,
    ("POST", "/api/workbench/datasets/load"): load,
    ("POST", "/api/workbench/datasets/delete"): delete,
    ("POST", "/api/workbench/datasets/history"): list_history,
    ("GET", "/api/workbench/datasets/history/deleted"): list_deleted,
    ("POST", "/api/workbench/datasets/history/preview"): preview_restore,
    ("POST", "/api/workbench/datasets/history/restore"): restore,
    ("POST", "/api/workbench/datasets/guidelines"): load_guidelines,
    ("POST", "/api/workbench/datasets/guidelines/save"): save_guidelines,
    ("POST", "/api/workbench/datasets/bundle/export"): export_bundle,
    ("POST", "/api/workbench/datasets/bundle/preview"): preview_bundle,
    ("POST", "/api/workbench/datasets/bundle/import"): import_bundle,
    ("POST", "/api/workbench/health"): check_health,
    ("POST", "/api/workbench/preflight"): check_rows,
    ("POST", "/api/workbench/dataset-edits/prepare"): prepare_edits,
    ("POST", "/api/workbench/dataset-edits/preview"): preview_edits,
    ("POST", "/api/workbench/dataset-edits/apply"): apply_edits,
    ("POST", "/api/workbench/prelabel"): prelabel_queue,
    ("POST", "/api/workbench/prelabel/apply"): apply_prelabels,
    ("POST", "/api/workbench/prelabel/csv/export"): export_prelabel_csv,
    ("POST", "/api/workbench/prelabel/csv/import"): import_prelabel_csv,
    ("POST", "/api/workbench/prelabel/draft/export"): export_prelabel_draft,
    ("POST", "/api/workbench/prelabel/draft/import"): import_prelabel_draft,
    ("POST", "/api/workbench/datasets/test/lock"): lock_test,
    ("POST", "/api/workbench/datasets/test/remove"): remove_test,
    ("POST", "/api/workbench/datasets/test/score"): score_test,
    ("POST", "/api/workbench/datasets/agreement/sample"): sample_agreement,
    ("POST", "/api/workbench/datasets/agreement"): compare_agreement,
    ("POST", "/api/workbench/datasets/agreement/settle"): settle_agreement,
    ("POST", "/api/workbench/datasets/agreement/session/export"): export_agreement_session,
    ("POST", "/api/workbench/datasets/agreement/session/import"): import_agreement_session,
}
