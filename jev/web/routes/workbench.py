"""The Workbench's requests and runs: Build, saved tests, Bulk, Compare, pictures and spend previews."""

from __future__ import annotations

from typing import Optional

from ... import compare, compare_workflows, csvimport, estimate, examples, gate, lint
from ... import workbench as wb
from ...config import SAMPLES_DIR
from ..app import App, BadRequest
from ..fields import bound, expected_revision, field, item_id, signal
from .connection import check_model

# --- Build ---------------------------------------------------------------------------------


def list_examples(_app: App, _body: dict) -> dict:
    return {"examples": examples.public_examples()}


def _build_model(app: App, body: dict) -> str:
    model = app.client.model
    expected = body.get("expected_model")
    if expected is not None and expected != model:
        raise BadRequest("The selected model changed. Review the current model and try again.")
    return model


def run(app: App, body: dict) -> dict:
    model = _build_model(app, body)
    return wb.run(app.client, body.get("state"), body.get("questions"), body.get("images"), model=model)


def export(app: App, body: dict) -> dict:
    return wb.export(body.get("state"), body.get("questions"), _build_model(app, body), body.get("images"))


def check_questions(_app: App, body: dict) -> dict:
    state, questions = wb.validate_state(body.get("state")), wb.validate_questions(body.get("questions"))
    refs = body.get("images")  # the Build tab's pictures, keyed by reference, as Export takes them
    return lint.check(state, questions, refs if isinstance(refs, dict) else {})


def validate_draft(_app: App, body: dict) -> dict:
    state = wb.validate_state(body.get("state"))
    questions = wb.validate_questions(body.get("questions"))
    assets = wb.request_images(state, questions, body.get("images"))
    return {"questions": len(questions), "pictures": len(assets)}


def export_gate(app: App, body: dict) -> dict:
    if body.get("dataset"):
        return gate.export_check(str(body["dataset"]))
    return gate.export(
        body.get("questions"),
        body.get("gates"),
        body.get("signal", "confidence"),
        body.get("model") or app.client.model,
        rules=body.get("rules"),
        answer_sets=body.get("answer_sets"),
    )


# --- saved tests ---------------------------------------------------------------------------


def list_items(_app: App, _body: dict) -> dict:
    return {"items": [wb.item_for_browser(item) for item in wb.list_items()]}


def save_item(_app: App, body: dict) -> dict:
    for name in ("id", "name", "notes"):
        if body.get(name) is not None and not isinstance(body[name], str):
            raise BadRequest("%s must be a string" % name)
    item = wb.save_item(body, expected_revision=expected_revision(body))
    return {"item": dict(item, revision=wb.items_revision([item]))}


def item_images(_app: App, body: dict) -> dict:
    item = wb.load_item(item_id(body), expected_revision=expected_revision(body))
    return {"images": wb.item_images_for_browser(item)}


def delete_item(_app: App, body: dict) -> dict:
    return {"deleted": wb.delete_item(item_id(body), expected_revision=expected_revision(body))}


def _selected_items(body: dict) -> list:
    ids, item = body.get("ids"), body.get("item")
    # Only a missing or null item means saved tests: false, 0 or {} must not fall back to running all of them.
    if "expected_revisions" in body:
        if item is not None:
            raise BadRequest("Choose saved tests or an unsaved request.")
        return wb.load_selected_items(ids, body["expected_revisions"])
    if ids is not None and not (isinstance(ids, list) and all(isinstance(i, str) for i in ids)):
        raise BadRequest("ids must be a list of saved test ids")
    if item is not None and not isinstance(item, dict):
        raise BadRequest("item must be an object")
    items = wb.list_items()
    if ids:
        items = [it for it in items if it["id"] in set(ids)]
    if item is not None:  # run an unsaved item
        items = [dict(item, questions=wb.validate_questions(item.get("questions")))]
    if not items:
        raise BadRequest("No saved tests yet. Save one from the Workbench first.")
    return items


def run_items(app: App, body: dict) -> dict:
    items = _selected_items(body)
    if "preview_revision" in body and body["preview_revision"] != wb.items_revision(items):
        raise BadRequest("The saved tests changed after the spend preview. Run again for a fresh preview.")
    return wb.run_items(app.client, items)


# --- Bulk ----------------------------------------------------------------------------------


def _rows(body: dict, fallback: bool = True) -> list:
    """The rows as text or a list. With `fallback`, the sample rows when there are none."""
    rows = body.get("rows")
    if isinstance(rows, str):
        rows = wb.parse_rows(rows)
    return rows or (wb.load_sample_rows() if fallback else [])


def _bulk_model(body: dict) -> Optional[str]:
    model = body.get("model")
    if model is not None and not isinstance(model, str):
        raise BadRequest("model must be a string")
    return (model or "").strip() or None


def run_bulk(app: App, body: dict) -> dict:
    model = _bulk_model(body)
    if model:
        check_model(app, model)
    rows = _rows(body, body.get("indices") is None)
    return wb.run_bulk(app.client, rows, body.get("questions"), field(body), model, body.get("indices"))


def bulk_sample(_app: App, _body: dict) -> dict:
    return {
        "rows": wb.load_sample_rows(),
        "questions": examples.BULK_QUESTIONS,
        "terse_questions": examples.TERSE_BULK_QUESTIONS,
    }


def reviews_sample(_app: App, _body: dict) -> dict:
    return {"rows": wb.parse_rows((SAMPLES_DIR / "reviews.jsonl").read_text(encoding="utf-8"))}


def import_csv(_app: App, body: dict) -> dict:
    return csvimport.convert(body.get("text"), body.get("questions"), body.get("columns"))


def save_pictures(_app: App, body: dict) -> dict:
    return {"names": wb.save_pictures(body.get("pictures"))}


def load_pictures(_app: App, body: dict) -> dict:
    return {"pictures": wb.load_pictures(body.get("names"))}


# --- Compare -------------------------------------------------------------------------------


def _retry_positions(body: dict) -> object:
    return body.get("positions", wb.ALL_COMPARE_RETRY_POSITIONS)


def run_compare(app: App, body: dict) -> dict:
    variants = wb.validate_variants(body.get("variants"))
    for variant in variants:
        check_model(app, variant["model"] or "")
    return wb.run_compare(app.client, _rows(body), variants, field(body))


def retry_compare(app: App, body: dict) -> dict:
    return wb.retry_compare(
        app.client,
        _rows(body),
        body.get("variants"),
        body.get("retry"),
        field(body),
        lambda model: check_model(app, model),
        positions=_retry_positions(body),
    )


def score_compare(_app: App, body: dict) -> dict:
    rows = compare_workflows.score_rows(body.get("rows"), body.get("option_keys"))
    return compare.evaluate(rows, signal(body), str(body.get("first") or "A"), bound(body))


def slice_compare(_app: App, body: dict) -> dict:
    rows = compare_workflows.score_rows(body.get("rows"), body.get("option_keys"))
    first = str(body.get("first") or "A")
    return compare_workflows.by_slice(rows, body.get("field"), signal(body), first, bound(body))


def label_compare(_app: App, body: dict) -> dict:
    return compare_workflows.labeling(body.get("rows"), body.get("questions"), body.get("indices"), body.get("qid"))


# --- spend previews ------------------------------------------------------------------------


def estimate_run(app: App, body: dict) -> dict:
    """What a paid Workbench run would send and hold against the budget (jev/estimate.py). Takes the run's own body
    plus its kind; makes no model call and reserves nothing. Model names are not checked against the key here, since
    that would call GET /v1/models; the run checks them."""
    client, kind = app.client, body.get("kind")
    model = str(body.get("model") or "").strip() or None
    if kind == "bulk":
        rows, indices = _rows(body, body.get("indices") is None), body.get("indices")
        return estimate.for_bulk(client, rows, body.get("questions"), field(body), _bulk_model(body), indices)
    if kind == "compare":
        return estimate.for_compare(client, _rows(body), body.get("variants"), field(body))
    if kind == "compare_retry":
        return estimate.for_compare_retry(
            client,
            _rows(body),
            body.get("variants"),
            body.get("retry"),
            field(body),
            positions=_retry_positions(body),
        )
    if kind == "check":
        return estimate.for_check(client, item_id(body), model)
    if kind == "drift":
        return estimate.for_drift(client, item_id(body), body.get("rows"), model)
    if kind == "upgrade":
        return estimate.for_upgrade(client, item_id(body), model)
    if kind == "items":
        return estimate.for_items(client, _selected_items(body))
    raise BadRequest("kind must be one of: %s" % ", ".join(estimate.KINDS))


ROUTES = {
    ("GET", "/api/workbench/examples"): list_examples,
    ("POST", "/api/workbench/run"): run,
    ("POST", "/api/workbench/export"): export,
    ("POST", "/api/workbench/lint"): check_questions,
    ("POST", "/api/workbench/draft/validate"): validate_draft,
    ("POST", "/api/workbench/gate/export"): export_gate,
    ("GET", "/api/workbench/items"): list_items,
    ("POST", "/api/workbench/items"): save_item,
    ("POST", "/api/workbench/items/delete"): delete_item,
    ("POST", "/api/workbench/items/images"): item_images,
    ("POST", "/api/workbench/items/run"): run_items,
    ("POST", "/api/workbench/bulk"): run_bulk,
    ("GET", "/api/workbench/bulk/sample"): bulk_sample,
    ("GET", "/api/workbench/bulk/sample/reviews"): reviews_sample,
    ("POST", "/api/workbench/import"): import_csv,
    ("POST", "/api/workbench/pictures"): save_pictures,
    ("POST", "/api/workbench/pictures/load"): load_pictures,
    ("POST", "/api/workbench/compare"): run_compare,
    ("POST", "/api/workbench/compare/retry"): retry_compare,
    ("POST", "/api/workbench/compare/score"): score_compare,
    ("POST", "/api/workbench/compare/slices"): slice_compare,
    ("POST", "/api/workbench/compare/labeling"): label_compare,
    ("POST", "/api/workbench/estimate"): estimate_run,
}
