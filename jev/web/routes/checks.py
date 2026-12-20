"""A dataset's saved check: running it, comparing new traffic, trying a new model and reviewing its decisions."""

from __future__ import annotations

from typing import Optional

from ... import checks, decisions, drift, driftsession, reviewsession, upgrade
from ... import workbench as wb
from ..app import App
from ..fields import expected_revision, item_id
from .connection import check_model


def save(app: App, body: dict) -> dict:
    spec = body.get("check")
    if isinstance(spec, dict):
        # A blank model is the one this server asks now.
        spec = dict(spec, model=str(spec.get("model") or "").strip() or app.client.model)
        check_model(app, spec["model"])
    revision = str(body["upgrade_revision"]) if "upgrade_revision" in body else None
    dataset = checks.save_check(
        item_id(body), spec, expected_revision=expected_revision(body), upgrade_revision=revision
    )
    return {"dataset": wb.dataset_summary(dataset)}


def delete(_app: App, body: dict) -> dict:
    dataset = checks.remove_check(item_id(body), expected_revision=expected_revision(body))
    return {"removed": dataset is not None, "dataset": wb.dataset_summary(dataset) if dataset else None}


def _model(app: App, body: dict) -> Optional[str]:
    """The model to run on, checked against the key, or None for the one the check was saved with."""
    model = str(body.get("model") or "").strip()
    check_model(app, model)
    return model or None


def run(app: App, body: dict) -> dict:
    return checks.run(app.client, item_id(body), _model(app, body), preview_revision=body.get("preview_revision"))


def run_drift(app: App, body: dict) -> dict:
    model = _model(app, body)
    return drift.run(app.client, item_id(body), body.get("rows"), model, preview_revision=body.get("preview_revision"))


def run_upgrade(app: App, body: dict) -> dict:
    model = _model(app, body) or ""
    return upgrade.run(app.client, item_id(body), model, preview_revision=body.get("preview_revision"))


def add_drift_labels(_app: App, body: dict) -> dict:
    return drift.append_labels(item_id(body), body.get("items"), body.get("questions"))


def export_drift_session(_app: App, body: dict) -> dict:
    return driftsession.export_session(item_id(body), body.get("context"), body.get("members"), body.get("items"))


def import_drift_session(_app: App, body: dict) -> dict:
    return driftsession.import_session(item_id(body), body.get("session"))


# --- the review queue ----------------------------------------------------------------------


def review_queue(_app: App, body: dict) -> dict:
    return decisions.queue(item_id(body), body.get("text"), body.get("audit", 0), body.get("seed", 0))


def add_decisions(_app: App, body: dict) -> dict:
    return decisions.append(item_id(body), body.get("items"))


def export_decisions(_app: App, body: dict) -> dict:
    return {"csv": decisions.export_labels(item_id(body), body.get("items"))}


def import_decisions(_app: App, body: dict) -> dict:
    return decisions.import_labels(item_id(body), body.get("items"), body.get("text"))


def export_review_session(_app: App, body: dict) -> dict:
    return reviewsession.export_session(
        item_id(body),
        body.get("text"),
        body.get("seed"),
        body.get("audit"),
        body.get("context"),
        body.get("items"),
    )


def import_review_session(_app: App, body: dict) -> dict:
    return reviewsession.import_session(item_id(body), body.get("text"), body.get("session"))


ROUTES = {
    ("POST", "/api/workbench/checks"): save,
    ("POST", "/api/workbench/checks/delete"): delete,
    ("POST", "/api/workbench/checks/run"): run,
    ("POST", "/api/workbench/checks/drift"): run_drift,
    ("POST", "/api/workbench/checks/drift/add"): add_drift_labels,
    ("POST", "/api/workbench/checks/drift/session/export"): export_drift_session,
    ("POST", "/api/workbench/checks/drift/session/import"): import_drift_session,
    ("POST", "/api/workbench/checks/upgrade"): run_upgrade,
    ("POST", "/api/workbench/checks/decisions"): review_queue,
    ("POST", "/api/workbench/checks/decisions/add"): add_decisions,
    ("POST", "/api/workbench/checks/decisions/export"): export_decisions,
    ("POST", "/api/workbench/checks/decisions/import"): import_decisions,
    ("POST", "/api/workbench/checks/decisions/session/export"): export_review_session,
    ("POST", "/api/workbench/checks/decisions/session/import"): import_review_session,
}
