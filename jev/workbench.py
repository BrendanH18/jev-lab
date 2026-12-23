"""Workbench: write your own state and questions, save them as tests, run them in bulk, export code.

This is the part of Jev Lab that turns "cool demo" into "how do I build with this". A workbench
item is plain JSON: a state, a map of questions, and optional expectations. Items are saved under
data/workbench/ so they can be committed with a project like any other test fixture. Pictures an
item uses are saved beside it in data/workbench/images/, named by a hash of their bytes. Bulk rows and
their labels can be saved as datasets in data/workbench/datasets/.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import math
import re
import secrets
import statistics
import threading
import time
from collections import defaultdict
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from contextlib import contextmanager, suppress
from itertools import chain, islice
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, List, Optional

from . import calibrate, compare, images, orders, perturb
from .client import STEADY_CONCURRENCY, WIDEST, Batch, CallSkipped, JevClient, JevError, is_versioned, pin_note
from .config import SAMPLES_DIR, WORKBENCH_DIR

MAX_QUESTIONS = 100
MAX_CHOICE_OPTIONS = 255
MAX_SCORE_LEVELS = 25
MAX_STATE_CHARS = 120_000
MAX_BULK_ROWS = 200
MAX_DATASET_CHARS = 2_000_000
BULK_CONCURRENCY = WIDEST  # at most: a run starts with STEADY_CONCURRENCY and sets its own pace (client.Batch)
SLUG = re.compile(r"[^a-z0-9]+")
IMAGE_FILE = re.compile(r"[0-9a-f]{16}\.(png|jpg)")
QUESTION_TYPES = ("noul", "choice", "score", "box")
LABEL_KEY = "_expect"  # a bulk row's labels: removed before the call, returned beside the answers
# A bulk row's picture: a bundled sample's name or a file in data/workbench/images. It is sent as an image asset,
# and the row's state names it under PHOTO_FIELD, so questions can say `photo` as Claims's do.
IMAGE_KEY = "_image"
PHOTO_FIELD = "photo"
# A dataset row held out as a test row (jev/testsplit.py): the marker is removed before the call, and the Workbench
# leaves the row out of every tuning panel and Compare, so thresholds and wording are never chosen on it.
TEST_KEY = "_test"
MAX_SAVED_PICTURES = 20  # pictures stored per request


class WorkbenchError(ValueError):
    pass


# --- validation ----------------------------------------------------------------------------


def validate_questions(questions: Any) -> Dict[str, dict]:
    if not isinstance(questions, dict) or not questions:
        raise WorkbenchError("questions must be a non-empty object keyed by question id")
    if len(questions) > MAX_QUESTIONS:
        raise WorkbenchError("At most %d questions per request" % MAX_QUESTIONS)
    out: Dict[str, dict] = {}
    for qid, q in questions.items():
        if not isinstance(qid, str) or not qid.strip():
            raise WorkbenchError("Question ids must be non-empty strings")
        if qid.strip() in out:
            raise WorkbenchError("Question ids must be unique after trimming whitespace: %r" % qid.strip())
        if not isinstance(q, dict):
            raise WorkbenchError("Question %r must be an object" % qid)
        qtype = q.get("type")
        if qtype not in QUESTION_TYPES:
            raise WorkbenchError("Question %r: type must be noul, choice, score, or box" % qid)
        clean: dict = {"type": qtype}
        if q.get("instructions") in (None, ""):
            raise WorkbenchError("Question %r needs instructions" % qid)
        clean["instructions"] = q["instructions"]
        criteria = q.get("criteria")
        if qtype == "choice":
            if not isinstance(criteria, dict) or not criteria:
                raise WorkbenchError("Question %r: choice criteria must be an object of option -> description" % qid)
            if len(criteria) > MAX_CHOICE_OPTIONS:
                raise WorkbenchError("Question %r: at most %d options" % (qid, MAX_CHOICE_OPTIONS))
            clean["criteria"] = criteria
        elif qtype == "score":
            if not isinstance(criteria, list) or len(criteria) < 2:
                raise WorkbenchError("Question %r: score criteria must be a list of at least two levels" % qid)
            if len(criteria) > MAX_SCORE_LEVELS:
                raise WorkbenchError("Question %r: at most %d levels" % (qid, MAX_SCORE_LEVELS))
            clean["criteria"] = criteria
        elif qtype == "box":
            if criteria not in (None, {}, []):
                raise WorkbenchError("Question %r: box questions take no criteria" % qid)
        else:
            if criteria not in (None, {}):
                if not isinstance(criteria, dict) or not set(criteria) <= {"true", "false"}:
                    raise WorkbenchError("Question %r: noul criteria may only have true/false keys" % qid)
                clean["criteria"] = criteria
        out[qid.strip()] = clean
    return out


def validate_state(state: Any) -> Any:
    if state is None or state == "":
        raise WorkbenchError("state is required")
    if len(json.dumps(state)) > MAX_STATE_CHARS:
        raise WorkbenchError("state is too large (limit %d characters as JSON)" % MAX_STATE_CHARS)
    return state


def has_box(questions: Dict[str, dict]) -> bool:
    return any(q["type"] == "box" for q in questions.values())


def request_images(state: Any, questions: Dict[str, dict], specs: Any) -> Dict[str, dict]:
    """Validated assets for a request. Every image must be referenced; a Box question needs one."""
    try:
        assets = images.parse_images(specs)
    except images.ImageError as err:
        raise WorkbenchError(str(err)) from err
    unused = images.unreferenced(assets, state, questions)
    if unused:
        raise WorkbenchError(
            "Image %s is not referenced. Put its reference in the state or a question, or remove it." % unused[0]
        )
    if has_box(questions) and not assets:
        raise WorkbenchError("Box questions need an image. Add one under Images and reference it in the state.")
    return assets


def run(client: JevClient, state: Any, questions: Any, image_specs: Any = None, *, model: str | None = None) -> dict:
    state, questions = validate_state(state), validate_questions(questions)
    assets = request_images(state, questions, image_specs)
    result = client.system_one(state, questions, assets=assets or None, model=model)
    return {"answers": result.answers, "meta": result.meta(), "trace": result.trace()}


# --- expectations --------------------------------------------------------------------------


EDGES = ("left", "top", "right", "bottom")
EXPECTATION_KEYS = {
    "choice": {"choice", "min", "max"},
    "noul": {"min", "max"},
    "score": {"min", "max"},
    "box": {"box", "iou_min"},
}


def _expectation_number(value: Any, field: str, *, fraction: bool) -> None:
    try:
        finite = type(value) in (int, float) and math.isfinite(value)
    except OverflowError:
        finite = False
    if not finite:
        raise WorkbenchError("%s must be a finite number" % field)
    if fraction and not 0 <= value <= 1:
        raise WorkbenchError("%s must be between 0 and 1" % field)


def _validate_expectation(question: dict, expect: Any) -> None:
    if not isinstance(expect, dict):
        raise WorkbenchError("use an object of checks, or omit this question's expectation")
    if not expect:  # Earlier Build versions saved {} when all bounds were cleared.
        return
    kind = question["type"]
    for key in expect:
        if key not in EXPECTATION_KEYS[kind]:
            raise WorkbenchError("%r is not a supported %s check" % (key, kind))
    if "choice" in expect and (not isinstance(expect["choice"], str) or expect["choice"] not in question["criteria"]):
        raise WorkbenchError("choice must name one of the question's options")
    for key in ("min", "max"):
        if key in expect:
            _expectation_number(expect[key], key, fraction=kind != "score")
    if "min" in expect and "max" in expect and expect["min"] > expect["max"]:
        raise WorkbenchError("min must be less than or equal to max")
    if kind == "box":
        box = expect.get("box")
        if not isinstance(box, dict) or set(box) != set(EDGES):
            raise WorkbenchError("box must contain left, top, right and bottom edges")
        for edge in EDGES:
            _expectation_number(box[edge], "box.%s" % edge, fraction=True)
        if box["left"] > box["right"] or box["top"] > box["bottom"]:
            raise WorkbenchError("box edges must be ordered left to right and top to bottom")
        if "iou_min" in expect:
            _expectation_number(expect["iou_min"], "iou_min", fraction=True)


def item_expectation_errors(item: dict) -> Dict[str | None, str]:
    expect = item.get("expect", {})
    if not isinstance(expect, dict):
        return {None: "expect must be an object keyed by question id"}
    errors: Dict[str | None, str] = {}
    for qid, checks in expect.items():
        if qid not in item["questions"]:
            errors[qid] = "Expectation refers to unknown question %r" % qid
            continue
        try:
            _validate_expectation(item["questions"][qid], checks)
        except WorkbenchError as err:
            errors[qid] = "Question %r has an invalid expectation: %s" % (qid, err)
    return errors


def iou(a: dict, b: dict) -> float:
    """Intersection over union of two boxes given as edge fractions: 1 is identical, 0 is disjoint."""
    w = max(0.0, min(a["right"], b["right"]) - max(a["left"], b["left"]))
    h = max(0.0, min(a["bottom"], b["bottom"]) - max(a["top"], b["top"]))
    inter = w * h
    area = lambda e: max(0.0, e["right"] - e["left"]) * max(0.0, e["bottom"] - e["top"])  # noqa: E731
    union = area(a) + area(b) - inter
    return inter / union if union > 0 else 0.0


def check_expectation(answer: dict, expect: dict) -> dict:
    """expect examples: {"choice": "billing"}, {"min": 0.7}, {"max": 0.3}, {"min": 1, "max": 2},
    and for a Box {"box": {"left": .., "top": .., "right": .., "bottom": ..}, "iou_min": 0.5}."""
    checks: List[str] = []
    ok = True
    if answer["type"] == "box":
        overlap = iou({k: float(answer["box"][k]) for k in EDGES}, {k: float(expect["box"][k]) for k in EDGES})
        floor = float(expect.get("iou_min", 0.5))
        hit = overlap >= floor
        return {"ok": hit, "checks": ["IoU %.2f %s %.2f" % (overlap, "≥" if hit else "<", floor)]}
    if answer["type"] == "choice":
        value = answer["choice"]
        if "choice" in expect:
            hit = value == expect["choice"]
            ok &= hit
            checks.append("choice %s %s" % ("=" if hit else "≠", expect["choice"]))
        prob = float(answer.get("probabilities", {}).get(value, 0.0))
        target = prob
    elif answer["type"] == "score":
        target = float(answer["score"])
    else:
        target = float(answer["noul"])
    if "min" in expect:
        hit = target >= float(expect["min"])
        ok &= hit
        checks.append("%.2f %s %.2f" % (target, "≥" if hit else "<", float(expect["min"])))
    if "max" in expect:
        hit = target <= float(expect["max"])
        ok &= hit
        checks.append("%.2f %s %.2f" % (target, "≤" if hit else ">", float(expect["max"])))
    return {"ok": bool(ok), "checks": checks}


def default_expectation(answer: dict) -> dict:
    """A sensible expectation from an answer you have looked at and agree with."""
    if answer["type"] == "choice":
        return {"choice": answer["choice"]}
    if answer["type"] == "box":
        return {"box": {k: round(float(answer["box"][k]), 3) for k in EDGES}, "iou_min": 0.5}
    if answer["type"] == "score":
        s = float(answer["score"])
        return {"min": round(max(0.0, s - 0.5), 2), "max": round(s + 0.5, 2)}
    return {"min": 0.5} if float(answer["noul"]) >= 0.5 else {"max": 0.5}


# --- saved items ---------------------------------------------------------------------------

_ITEM_LOCK = threading.Lock()


class SavedTestChanged(WorkbenchError):
    def __init__(self) -> None:
        super().__init__("A saved test changed or was deleted. Review the current list in Tests before trying again.")


def slugify(name: str) -> str:
    slug = SLUG.sub("-", name.lower()).strip("-")[:60]
    if not slug:
        raise WorkbenchError("Give the item a name")
    return slug


def _path(item_id: str) -> Path:
    if not re.fullmatch(r"[a-z0-9-]{1,60}", item_id or ""):
        raise WorkbenchError("Invalid item id")
    return WORKBENCH_DIR / (item_id + ".json")


def images_dir() -> Path:
    return WORKBENCH_DIR / "images"


def _write_atomic(path: Path, data: str | bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name("%s.%s.partial" % (path.name, secrets.token_hex(8)))
    try:
        if isinstance(data, str):
            partial.write_text(data)
        else:
            partial.write_bytes(data)
        partial.replace(path)
    except BaseException:
        with suppress(OSError):
            partial.unlink(missing_ok=True)
        raise


def _store_images(state: Any, questions: Dict[str, dict], specs: Any) -> Dict[str, dict]:
    """Keep samples by name; write uploads to images/<hash>.<format> so the JSON stays small."""
    stored = {}
    for ref, entry in request_images(state, questions, specs).items():
        if entry.get("sample"):
            stored[ref] = {"sample": entry["sample"]}
            continue
        name = "%s.%s" % (entry["sha"], entry["format"])
        path = images_dir() / name
        try:
            existing = path.read_bytes()
        except FileNotFoundError:
            existing = None
        if existing != entry["data"]:
            _write_atomic(path, entry["data"])
        stored[ref] = {"file": name}
    return stored


def item_image(spec: dict) -> dict:
    """An asset entry for one saved image reference."""
    if spec.get("file"):
        if not IMAGE_FILE.fullmatch(str(spec["file"])):
            raise WorkbenchError("Invalid image file name")
        try:
            return images.asset((images_dir() / spec["file"]).read_bytes())
        except FileNotFoundError:
            raise WorkbenchError("Missing image data/workbench/images/%s" % spec["file"])
    return images.parse_upload(spec)


def item_images(item: dict) -> Dict[str, dict]:
    return {ref: item_image(spec) for ref, spec in (item.get("images") or {}).items()}


def item_images_for_browser(item: dict) -> Dict[str, dict]:
    """What the Workbench needs to show and resend a saved item's pictures."""
    out = {}
    for ref, spec in (item.get("images") or {}).items():
        if spec.get("sample"):
            out[ref] = {"sample": spec["sample"]}
        else:
            entry = item_image(spec)
            out[ref] = {"format": entry["format"], "data_base64": images.wire_asset(entry)["data_base64"]}
    return out


def save_item(spec: dict, *, expected_revision: Optional[str] = None) -> dict:
    name = (spec.get("name") or "").strip()
    state, questions = validate_state(spec.get("state")), validate_questions(spec.get("questions"))
    item_id = spec.get("id")
    item = {
        "id": item_id or slugify(name),
        "name": name or item_id,
        "notes": (spec.get("notes") or "")[:2000],
        "state": state,
        "questions": questions,
        "expect": spec.get("expect", {}),
        "saved_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    errors = item_expectation_errors(item)
    if errors:
        raise WorkbenchError(next(iter(errors.values())))
    path = _path(item["id"])
    with _ITEM_LOCK:
        if not item_id and (path.exists() or path.is_symlink()):
            raise WorkbenchError("A saved test already uses %r. Choose a different test name." % item["id"])
        if expected_revision is not None:
            load_item(item["id"], expected_revision=expected_revision)
        stored = _store_images(state, questions, spec.get("images"))
        if stored:
            item["images"] = stored
        text = json.dumps(item, indent=2, ensure_ascii=False) + "\n"
        _write_atomic(path, text)
    return item


def list_items() -> List[dict]:
    items = []
    if WORKBENCH_DIR.exists():
        for path in sorted(WORKBENCH_DIR.glob("*.json")):
            try:
                items.append(json.loads(path.read_text()))
            except (FileNotFoundError, ValueError):
                continue
    return items


def items_revision(items: List[dict]) -> str:
    """Bind a spend preview to these saved inputs and their question order."""
    return hashlib.sha256(json.dumps(items, separators=(",", ":")).encode()).hexdigest()


def item_for_browser(item: dict) -> dict:
    # Hash the saved file's contents before normalizing legacy expectations for display.
    item = dict(item, revision=items_revision([item]))
    errors = item_expectation_errors(item)
    if errors:
        draft = json.dumps(item["expect"], indent=2, ensure_ascii=False)
        # Old hand-edited files can contain NaN and Infinity, which browsers cannot parse as JSON.
        item = dict(
            item,
            expect=json.loads(draft, parse_constant=lambda _: None),
            expectation_repair={"error": next(iter(errors.values())), "text": draft},
        )
    expect = item.get("expect")
    if isinstance(expect, dict) and {} in expect.values():
        return dict(item, expect={qid: checks for qid, checks in expect.items() if checks != {}})
    return item


def load_item(item_id: str, *, expected_revision: Optional[str] = None) -> dict:
    path = _path(item_id)
    try:
        item = json.loads(path.read_text())
    except (FileNotFoundError, ValueError) as err:
        if expected_revision is not None:
            raise SavedTestChanged() from err
        if isinstance(err, ValueError):
            raise WorkbenchError("Saved item %r is not valid JSON" % item_id) from err
        raise WorkbenchError("No saved item %r" % item_id) from err
    if expected_revision is not None and expected_revision != items_revision([item]):
        raise SavedTestChanged()
    return item


def load_selected_items(ids: Any, expected_revisions: Any) -> List[dict]:
    """Take one snapshot for the exact selection, then release the lock before any model calls."""
    if (
        not isinstance(ids, list)
        or not ids
        or not all(isinstance(item_id, str) for item_id in ids)
        or len(set(ids)) != len(ids)
    ):
        raise WorkbenchError("Select one or more distinct saved tests.")
    if not isinstance(expected_revisions, dict) or any(not isinstance(expected_revisions.get(key), str) for key in ids):
        raise SavedTestChanged()
    with _ITEM_LOCK:
        return [load_item(key, expected_revision=expected_revisions[key]) for key in ids]


def delete_item(item_id: str, *, expected_revision: Optional[str] = None) -> bool:
    path = _path(item_id)
    with _ITEM_LOCK:
        if expected_revision is not None:
            load_item(item_id, expected_revision=expected_revision)
        if path.exists():
            path.unlink()
            return True
        return False


# --- saved datasets ------------------------------------------------------------------------
# A dataset is Bulk rows and their `_expect` labels, and optionally the question set the labels are for,
# saved as data/workbench/datasets/<id>.json (gitignored) so labels outlast a reload. It holds
# inputs and labels only: answers are never saved, so every answer the Bulk tab shows comes from a run. A file that is
# replaced or deleted is kept first as a local revision under datasets/.history/<id>/ (jev/history.py).


def datasets_dir() -> Path:
    return WORKBENCH_DIR / "datasets"


_DATASET_LOCK = threading.RLock()


@contextmanager
def dataset_update() -> Iterator[None]:
    """Serialize a complete dataset mutation within this server, including its initial read.

    Atomic replacement protects readers from partial JSON; this lock also keeps concurrent
    appends, label edits, checks, and test looks from replacing each other's changes.
    """
    with _DATASET_LOCK:
        yield


def _dataset_path(dataset_id: str) -> Path:
    if not re.fullmatch(r"[a-z0-9-]{1,60}", dataset_id or ""):
        raise WorkbenchError("Invalid dataset id")
    return datasets_dir() / (dataset_id + ".json")


def validate_rows(rows: Any) -> List[Any]:
    """Rows as Bulk takes them: text (one row per line) or a list. Empty rows are dropped."""
    if isinstance(rows, str):
        rows = parse_rows(rows)
    if not isinstance(rows, list):
        raise WorkbenchError("rows must be text or a list")
    rows = [r for r in rows if r not in (None, "")]
    if not rows:
        raise WorkbenchError("No rows to save")
    if len(rows) > MAX_BULK_ROWS:
        raise WorkbenchError(
            "A dataset holds up to %d rows, the most one Bulk run takes; this has %d. "
            "Split the rows into several datasets." % (MAX_BULK_ROWS, len(rows))
        )
    for number, row in enumerate(rows, 1):
        if not isinstance(row, (str, dict, list, int, float)):
            raise WorkbenchError("Row %d must be a JSON value with finite numbers" % number)
        try:
            json.dumps(row, allow_nan=False)
        except (ValueError, TypeError) as err:
            raise WorkbenchError("Row %d must be a JSON value with finite numbers" % number) from err
        state, _labels = split_labels(row, number)
        try:
            row_test(state)
            validate_state(without_marks(state))
            row_picture(state)
        except WorkbenchError as err:
            raise WorkbenchError("Row %d: %s" % (number, err))
    return rows


def picture_name(name: Any) -> str:
    """A row picture's name, checked: a bundled sample, or a file saved in data/workbench/images."""
    if isinstance(name, str) and (name in images.SAMPLES or IMAGE_FILE.fullmatch(name)):
        return name
    raise WorkbenchError(
        "%s must name a sample picture (%s) or a picture saved with Add pictures"
        % (IMAGE_KEY, ", ".join(images.SAMPLES))
    )


def row_test(row: Any) -> bool:
    """Whether a row is held out as a test row. The marker must be true, on an object row."""
    if not isinstance(row, dict) or TEST_KEY not in row:
        return False
    if row[TEST_KEY] is not True:
        raise WorkbenchError("%s must be true, or left out" % TEST_KEY)
    return True


def run_tuning_rows(client: JevClient, dataset: dict, questions: Dict[str, dict], *models: str) -> List[dict]:
    """A run_bulk report per model over a saved dataset's tuning rows, with each result's "index" its row's position in
    the dataset, as Bulk numbers the rows once the dataset is loaded, rather than its position among the tuning rows.
    Several models are asked together, row by row, so a run stopped early leaves them with nearly the same rows."""
    rows = dataset["rows"]
    positions = [i for i, row in enumerate(rows) if not (isinstance(row, dict) and row.get(TEST_KEY) is True)]
    tuning = [rows[i] for i in positions]
    reports = run_sides(client, [(tuning, model) for model in models], questions, alternate=True)
    for report in reports:
        for result in report["results"]:
            result["index"] = positions[result["index"]]
    return reports


def tuning_rows(dataset: dict) -> List[Any]:
    """A saved dataset's rows that tuning reads: every row but its test rows. A check reruns these, as its gate was
    tuned on them, so a check's report never shows a test row's answers."""
    return [row for row in dataset["rows"] if not (isinstance(row, dict) and row.get(TEST_KEY) is True)]


def without_marks(row: Any) -> Any:
    """A row without its labels and test marker: what identifies it, as the model sees it apart from its picture."""
    if not isinstance(row, dict):
        return row
    return {k: v for k, v in row.items() if k not in (LABEL_KEY, TEST_KEY)}


def row_picture(row: Any) -> Optional[str]:
    """The picture a row names under IMAGE_KEY, or None. A picture row is an object without its own PHOTO_FIELD."""
    if not isinstance(row, dict) or IMAGE_KEY not in row:
        return None
    if PHOTO_FIELD in row:
        raise WorkbenchError(
            "a row with %s cannot also have its own %r field: the picture is sent under it" % (IMAGE_KEY, PHOTO_FIELD)
        )
    return picture_name(row[IMAGE_KEY])


def picture_asset(name: str) -> dict:
    """The image asset for a row picture's name."""
    name = picture_name(name)
    try:
        if name in images.SAMPLES:
            return images.sample_asset(name)
        return item_image({"file": name})
    except images.ImageError as err:
        raise WorkbenchError(str(err)) from err


def save_pictures(uploads: Any) -> List[str]:
    """Store browser uploads ({"data_base64"}) under data/workbench/images by hash; return their names."""
    if not isinstance(uploads, list) or not uploads:
        raise WorkbenchError("pictures must be a nonempty list")
    if len(uploads) > MAX_SAVED_PICTURES:
        raise WorkbenchError("At most %d pictures at a time" % MAX_SAVED_PICTURES)
    names = []
    for number, spec in enumerate(uploads, 1):
        if not isinstance(spec, dict) or spec.get("sample"):
            raise WorkbenchError("Picture %d must be an uploaded image" % number)
        try:
            entry = images.parse_upload(spec)
        except images.ImageError as err:
            raise WorkbenchError("Picture %d: %s" % (number, err)) from err
        name = "%s.%s" % (entry["sha"], entry["format"])
        images_dir().mkdir(parents=True, exist_ok=True)
        if not (images_dir() / name).exists():
            (images_dir() / name).write_bytes(entry["data"])
        names.append(name)
    return names


def load_pictures(names: Any) -> Dict[str, dict]:
    """{name: {"format", "data_base64"}} for row pictures, so the browser can show them."""
    if not isinstance(names, list) or len(names) > MAX_BULK_ROWS or not all(isinstance(name, str) for name in names):
        raise WorkbenchError("names must be a list of up to %d picture names" % MAX_BULK_ROWS)
    out = {}
    for name in dict.fromkeys(names):
        entry = picture_asset(name)
        out[name] = {"format": entry["format"], "data_base64": images.wire_asset(entry)["data_base64"]}
    return out


def dataset_revision(dataset: dict) -> str:
    """Hash a saved snapshot, preserving the order of rows, questions and Choice options."""
    # The file writer moves rows to the end. Ignore only the order of the top-level fields.
    data = json.dumps({k: dataset[k] for k in sorted(dataset)}, separators=(",", ":")).encode()
    return hashlib.sha256(data).hexdigest()


class DatasetChanged(WorkbenchError):
    def __init__(self) -> None:
        super().__init__("The saved dataset or check changed. Select Load to review it before trying again.")


def verify_dataset_revision(dataset: dict, expected_revision: Optional[str]) -> None:
    """Check the snapshot under the dataset update lock, before writing any history."""
    if expected_revision is not None and expected_revision != dataset_revision(dataset):
        raise DatasetChanged()


def dataset_summary(dataset: dict, *, revised: bool = True) -> dict:
    """What the dataset list shows: the counts, without the rows. The revision, which takes writing the whole dataset
    out again, is None unless `revised`."""
    rows = dataset.get("rows") or []
    labeled: Dict[str, int] = {}
    labeled_rows = 0
    test_labeled = 0
    for row in rows:
        labels = row.get(LABEL_KEY) if isinstance(row, dict) else None
        if isinstance(labels, dict) and any(v is not None for v in labels.values()):
            labeled_rows += 1
            if row.get(TEST_KEY) is True:
                test_labeled += 1
            for qid, value in labels.items():
                if value is not None:
                    labeled[qid] = labeled.get(qid, 0) + 1
    test = dataset.get("test") if isinstance(dataset.get("test"), dict) else None
    test_rows = sum(1 for row in rows if isinstance(row, dict) and row.get(TEST_KEY) is True)
    check = dataset.get("check")
    check = check if isinstance(check, dict) else None
    pin = pin_note(str(check.get("model") or ""), check.get("tuned_on")) if check else None
    return {
        "id": dataset.get("id"),
        "revision": dataset_revision(dataset) if revised else None,
        "name": dataset.get("name"),
        "notes": dataset.get("notes", ""),
        "saved_at": dataset.get("saved_at"),
        "rows": len(rows),
        "labeled": labeled_rows,
        "labels": labeled,
        "questions": len(dataset.get("questions") or {}),
        "check": check,
        "check_notes": [pin] if pin else [],
        "guidelines": len(dataset["guidelines"]) if isinstance(dataset.get("guidelines"), dict) else 0,
        "test": {
            "rows": test_rows,
            "labeled": test_labeled,
            "share": test_labeled / labeled_rows if labeled_rows else None,
            "looks": len(test.get("looks") or []) if test else 0,
            "locked_at": test.get("locked_at") if test else None,
        }
        if test_rows
        else None,
    }


def _dataset_text(dataset: dict) -> str:
    """Pretty JSON with one row per line, so a labeling change is a one-line diff."""
    head = json.dumps({k: v for k, v in dataset.items() if k != "rows"}, indent=2, ensure_ascii=False)
    rows = ",\n".join("    " + json.dumps(row, ensure_ascii=False) for row in dataset["rows"])
    return head[:-2] + ',\n  "rows": [\n' + rows + "\n  ]\n}\n"


@dataset_update()
def write_dataset(dataset: dict) -> None:
    """Replace data/workbench/datasets/<id>.json with `dataset`, atomically, after keeping the file it replaces as a
    revision (jev/history.py). Every dataset writer comes through here."""
    from . import history  # history imports this module

    text = _dataset_text(dataset)
    if len(text) > MAX_DATASET_CHARS:
        raise WorkbenchError("The dataset is too large to save (limit %d characters as JSON)" % MAX_DATASET_CHARS)
    path = _dataset_path(dataset["id"])
    history.snapshot(dataset["id"], text)
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name("%s.%d.partial" % (path.name, threading.get_ident()))  # one per concurrent save
    partial.write_text(text, encoding="utf-8")
    partial.replace(path)


def _prior(dataset_id: str, key: str) -> Any:
    """The object saved under `key` in the dataset file this save replaces, or None."""
    try:
        value = json.loads(_dataset_path(dataset_id).read_text(encoding="utf-8")).get(key)
    except (OSError, ValueError, AttributeError, RecursionError):
        return None
    return value if isinstance(value, dict) else None


def test_split_id(record: dict) -> Optional[str]:
    """The local identity of a held-out split, absent from legacy and portable records."""
    value = record.get("split_id")
    return value if isinstance(value, str) and re.fullmatch(r"[0-9a-f]{32}", value) else None


def test_split_members(rows: list) -> list[str]:
    """The held-out input occurrences, ignoring order, human labels and test markers."""
    from . import decisions

    return sorted(decisions._key(row) for row in rows if row_test(row))


def _prior_check(dataset_id: str) -> Any:
    """The check saved in the dataset file this save replaces, or None."""
    return _prior(dataset_id, "check")


def prepare_dataset(spec: dict, *, inherit_current: bool = True) -> dict:
    """Validate a prospective dataset without writing it.

    A check saved in the file it replaces (jev/checks.py) is kept while it still fits the questions saved
    now, so adding rows or labels keeps it. Otherwise it is dropped and the returned dataset says why under
    "check_dropped" (not written to the file). Labeling guidelines (jev/guidelines.py) given in `spec` replace the
    saved ones; otherwise the saved ones are kept where they still fit the questions, and any dropped are listed
    under "guidelines_dropped" (not written to the file either). A revision restore sets `inherit_current` to False
    and recovers that revision's check, guidelines, and test history separately."""
    from . import checks, guidelines  # both import this module

    name = str(spec.get("name") or "").strip()[:120]
    if not SLUG.sub("", name.lower()):
        raise WorkbenchError("Give the dataset a name")
    dataset = {
        "id": slugify(name),
        "name": name,
        "notes": str(spec.get("notes") or "")[:2000],
        "saved_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    if spec.get("questions"):
        dataset["questions"] = bulk_questions(spec["questions"])
    if spec.get("rules"):  # Policy's consistency rules (jev/rules.py), as written, comments included
        from . import rules
        from .calibrate import CalibrationError

        try:
            parsed = rules.parse(spec["rules"])
            rules.check(parsed, rules.kinds_from_questions(dataset.get("questions") or {}))
        except CalibrationError as err:
            raise WorkbenchError(str(err)) from err
        if parsed:
            dataset["rules"] = spec["rules"].strip()
    prior = _prior_check(dataset["id"]) if inherit_current else None
    dropped = None
    if prior is not None:
        try:
            dataset["check"] = dict(
                checks.validate_check(prior, dataset.get("questions")), saved_at=prior.get("saved_at")
            )
        except WorkbenchError as err:
            dropped = str(err)
    if spec.get("guidelines") is not None:  # human-only: never part of a request, a check, or a gate
        guides, guides_dropped = guidelines.validate(spec["guidelines"], dataset.get("questions")), []
    else:
        saved_guides = _prior(dataset["id"], "guidelines") if inherit_current else None
        guides, guides_dropped = guidelines.reconcile(saved_guides, dataset.get("questions"))
    if guides:
        dataset["guidelines"] = guides
    dataset["rows"] = validate_rows(spec.get("rows"))
    if members := test_split_members(dataset["rows"]):
        prior = None
        if inherit_current:
            try:
                previous = load_dataset(dataset["id"])
                if test_split_members(previous["rows"]) == members:
                    prior = previous.get("test")
            except (WorkbenchError, OSError):
                pass
        if not isinstance(prior, dict):
            prior = {}
        dataset["test"] = {
            "locked_at": prior.get("locked_at") or dataset["saved_at"],
            "looks": prior.get("looks") if isinstance(prior.get("looks"), list) else [],
        }
        if not prior:
            dataset["test"]["split_id"] = secrets.token_hex(16)
        elif split_id := test_split_id(prior):
            dataset["test"]["split_id"] = split_id
    if dataset.get("questions"):  # a dataset reruns its questions, so a Box question needs a picture on every row
        _need_pictures([split_labels(r, i + 1) for i, r in enumerate(dataset["rows"])], dataset["questions"])
    if len(_dataset_text(dataset)) > MAX_DATASET_CHARS:
        raise WorkbenchError("The dataset is too large to save (limit %d characters as JSON)" % MAX_DATASET_CHARS)
    notes = {"check_dropped": dropped, "guidelines_dropped": guides_dropped}
    return dict(dataset, **{k: v for k, v in notes.items() if v})


@dataset_update()
def save_dataset(spec: dict) -> dict:
    """Write a validated dataset; preserve compatible checks, labeling guidelines, and test history."""
    dataset = prepare_dataset(spec)
    notes = {k: dataset.pop(k) for k in ("check_dropped", "guidelines_dropped") if k in dataset}
    write_dataset(dataset)
    return dict(dataset, **notes)


def list_datasets() -> List[dict]:
    out = []
    if datasets_dir().exists():
        for path in sorted(datasets_dir().glob("*.json")):
            try:
                dataset = _decode_dataset(path.read_bytes(), path.stem)
                out.append(dataset_summary(dataset))
            except (WorkbenchError, OSError, TypeError, AttributeError):  # skip damaged or inaccessible files
                continue
    return out


def _decode_dataset(data: bytes, dataset_id: str) -> dict:
    try:
        dataset = json.loads(data.decode("utf-8"))
    except (ValueError, RecursionError):
        raise WorkbenchError("data/workbench/datasets/%s.json is not valid JSON" % dataset_id)
    if not isinstance(dataset, dict) or not isinstance(dataset.get("rows"), list):
        raise WorkbenchError("data/workbench/datasets/%s.json has no rows list" % dataset_id)
    return dict(dataset, id=dataset_id)


def load_dataset(dataset_id: str) -> dict:
    try:
        data = _dataset_path(dataset_id).read_bytes()
    except FileNotFoundError:
        raise WorkbenchError(
            "No saved dataset %r. Check the ID or open Recover deleted or damaged datasets in Workbench." % dataset_id
        )
    return _decode_dataset(data, dataset_id)


@dataset_update()
def delete_dataset(dataset_id: str, *, expected_revision: Optional[str] = None) -> bool:
    """Delete a saved dataset. Its history (jev/history.py) is kept, with the deleted file as the newest revision."""
    from . import history

    path = _dataset_path(dataset_id)
    if expected_revision is not None:
        verify_dataset_revision(load_dataset(dataset_id), expected_revision)
    if path.exists():
        history.snapshot(dataset_id)
        path.unlink()
        return True
    return False


def run_item(client: JevClient, item: dict) -> dict:
    started = time.perf_counter()
    errors = item_expectation_errors(item)
    if errors:
        return {
            "id": item.get("id"),
            "name": item.get("name"),
            "error": next(iter(errors.values())),
            "ok": False,
            "results": {
                qid: {"ok": False, "checks": [message], "answer": None}
                for qid, message in errors.items()
                if qid is not None
            },
            "elapsed_ms": (time.perf_counter() - started) * 1000,
        }
    try:
        assets = item_images(item)
        result = client.system_one(item["state"], item["questions"], assets=assets or None)
    except (JevError, WorkbenchError, images.ImageError) as err:
        return {
            "id": item.get("id"),
            "name": item.get("name"),
            "error": str(err),
            "ok": False,
            "results": {},
            "elapsed_ms": (time.perf_counter() - started) * 1000,
        }
    results = {}
    expectations = item.get("expect", {})
    ok = True
    for qid in dict.fromkeys([*item["questions"], *result.answers]):
        answer = result.answers.get(qid)
        if answer is None:
            verdict = {"ok": False, "checks": ["missing answer"]}
        elif expectations.get(qid):
            try:
                if answer["type"] != item["questions"][qid]["type"]:
                    raise ValueError("answer type does not match the question")
                verdict = check_expectation(answer, expectations[qid])
            except (KeyError, TypeError, ValueError, AttributeError, OverflowError) as err:
                verdict = {"ok": False, "checks": ["could not check answer: %s" % err]}
        else:
            verdict = {"ok": None, "checks": ["no expectation"]}
        if verdict["ok"] is False:
            ok = False
        results[qid] = dict(verdict, answer=answer)
    return {
        "id": item.get("id"),
        "name": item.get("name"),
        "ok": bool(ok),
        "results": results,
        "meta": result.meta(),
        "trace": result.trace(),
        "elapsed_ms": (time.perf_counter() - started) * 1000,
    }


def run_items(client: JevClient, items: List[dict]) -> dict:
    started = time.perf_counter()
    never = threading.Event()  # a test's failure stays with that test
    runs = map_until_stopped(lambda it: run_item(client, it), items, BULK_CONCURRENCY, never, dict)
    passed = sum(1 for r in runs if r["ok"])
    return {
        "runs": runs,
        "passed": passed,
        "failed": len(runs) - passed,
        "wall_ms": (time.perf_counter() - started) * 1000,
        "cost_usd": sum(r.get("meta", {}).get("cost_usd", 0.0) for r in runs),
    }


# --- bulk ----------------------------------------------------------------------------------


def load_sample_rows() -> List[dict]:
    """The labeled support tickets: one JSON object per line, labels under LABEL_KEY."""
    return parse_rows((SAMPLES_DIR / "tickets.jsonl").read_text())


# A label or test-marker key where JSON text can hold one: at the start of a line or after {, [ or ,.
_MARK_KEY = re.compile(r'(?:^|[{\[,])\s*"(?:%s|%s)"\s*:' % (LABEL_KEY, TEST_KEY))


def parse_rows(text: str) -> List[Any]:
    """One row per nonempty line. A line that is a JSON object becomes that object; others stay text.

    Lines end at "\n" only (a trailing "\r" is stripped), as the browser counts them; splitlines()
    would also break inside a JSON string at characters such as U+2028 that JSON leaves unescaped.
    """
    rows: List[Any] = []
    for number, line in enumerate(text.split("\n"), 1):
        # A pasted UTF-8 BOM must not turn a labeled object into plain model input.
        line = line.lstrip().lstrip("\ufeff").strip()
        if not line:
            continue
        if line.startswith("{"):
            try:
                value = json.loads(line)
            except ValueError:
                value = None
            if isinstance(value, dict):
                rows.append(value)
                continue
        if _MARK_KEY.search(line):
            # As text it would take its labels or test marker to the model: a JSON array's row line and its comma,
            # or a pretty-printed array's "_expect": {...} line.
            raise WorkbenchError(
                "Line %d holds labels or a test marker but is not one JSON object. Put one object on each line "
                "with no comma after it, or paste a valid JSON array." % number
            )
        rows.append(line)
    return rows


def split_labels(row: Any, number: int) -> tuple:
    """(state row, labels or None). Labels never reach the model."""
    if not isinstance(row, dict) or LABEL_KEY not in row:
        return row, None
    labels = row[LABEL_KEY]
    if not isinstance(labels, dict):
        raise WorkbenchError("Row %d: %s must be an object keyed by question id" % (number, LABEL_KEY))
    state = {k: v for k, v in row.items() if k != LABEL_KEY}
    if not state:
        raise WorkbenchError("Row %d has labels but no state" % number)
    return state, labels


def bulk_questions(questions: Any) -> Dict[str, dict]:
    """Questions for Bulk. Box questions are allowed here; a run checks that every row has a picture for them."""
    return validate_questions(questions)


def _need_pictures(split: List[tuple], questions: Dict[str, dict], indices: Optional[List[int]] = None) -> None:
    if has_box(questions):
        selected = range(len(split)) if indices is None else indices
        bare = [i + 1 for i in selected if row_picture(split[i][0]) is None]
        if bare:
            raise WorkbenchError(
                "Box questions need a picture on every row: row %d has no %s. Add pictures, or "
                "remove the Box questions." % (bare[0], IMAGE_KEY)
            )


def _indexed_bulk_rows(rows: List[Any]) -> Iterator[tuple]:
    """The first MAX_BULK_ROWS nonempty rows with their one-based input positions."""
    return islice(((i, row) for i, row in enumerate(rows, 1) if row not in (None, "")), MAX_BULK_ROWS)


def _split_rows(rows: List[Any]) -> List[tuple]:
    """(state row, labels or None) for the first MAX_BULK_ROWS nonempty rows."""
    split = [split_labels(row, i) for i, (_, row) in enumerate(_indexed_bulk_rows(rows), 1)]
    if not split:
        raise WorkbenchError("No rows to run")
    for i, (row, _) in enumerate(split):
        try:
            row_test(row)
            row_picture(row)
        except WorkbenchError as err:
            raise WorkbenchError("Row %d: %s" % (i + 1, err)) from err
    return split


def _row_base(split: List[tuple], index: int) -> dict:
    row, labels = split[index]
    return {"index": index, "row": row, "expect": labels} if labels is not None else {"index": index, "row": row}


def _state(split: List[tuple], index: int, field: str) -> Any:
    """The state a row is sent as: a JSON row as it is, a text row under `field`. A picture row's IMAGE_KEY is
    replaced by PHOTO_FIELD naming its image (see _picture)."""
    row = split[index][0]
    if isinstance(row, dict) and TEST_KEY in row:
        row = {k: v for k, v in row.items() if k != TEST_KEY}  # the object as it was, whatever Bulk's text field
    picture = row_picture(row)
    if picture is not None:
        row = {k: v for k, v in row.items() if k != IMAGE_KEY}
        row[PHOTO_FIELD] = _ref(picture)
    return row if isinstance(row, (dict, list)) else {field: row}


def _ref(picture: str) -> str:
    """The asset reference a row picture is sent under: stable per picture, and a valid reference."""
    return "photo_" + hashlib.sha256(picture.encode("utf-8")).hexdigest()[:16]


def _picture(split: List[tuple], index: int) -> Optional[Dict[str, dict]]:
    """{reference: asset} for a picture row, else None."""
    picture = row_picture(split[index][0])
    return {_ref(picture): picture_asset(picture)} if picture is not None else None


def job_state(split: List[tuple], index: int, field: str, kind: Optional[str]) -> tuple:
    """(state a job sends, {"input": state} when a perturbation changed the row, else {}). jev/estimate.py prices the
    same state, so its spend preview is of the request a run sends."""
    state = _state(split, index, field)
    if kind:
        rewritten = perturb.apply(kind, state, index)
        if isinstance(rewritten, dict) and isinstance(state, dict) and PHOTO_FIELD in state:
            rewritten[PHOTO_FIELD] = state[PHOTO_FIELD]  # rewrite the words, never the picture's reference
        if perturb.changed(state, rewritten):
            return rewritten, {"input": rewritten}
    return state, {}


def picture_refs(split: List[tuple], index: int) -> List[str]:
    """The asset references a row's request carries, without reading the picture (the keys of _picture)."""
    picture = row_picture(split[index][0])
    return [_ref(picture)] if picture is not None else []


def _run_jobs(client: JevClient, split: List[tuple], jobs: List[tuple], field: str) -> tuple:
    """jobs: [(row index, questions, model or None, perturbation or None)]. Returns (one outcome per job,
    the errors that stopped the run, in order).

    An outcome is {"answers", "meta"}, {"error"}, or {"skipped": True}. When a perturbation changed the
    row, the outcome also holds the state it sent as "input". A missing key or exhausted budget stops new
    calls; other errors stay with their row.
    """
    # Read each selected picture once, before any call. A retry never needs an already answered row's picture.
    pictures: Dict[Optional[str], Optional[dict]] = {None: None}
    for index in dict.fromkeys(job[0] for job in jobs):
        name = row_picture(split[index][0])
        if name not in pictures:
            pictures[name] = _picture(split, index)
    stop = threading.Event()
    stops: List[str] = []

    def one(job):
        index, questions, model, kind = job
        state, sent = job_state(split, index, field, kind)
        try:
            assets = pictures[row_picture(split[index][0])]
            result = client.system_one(state, questions, model=model, assets=assets)
            return dict(sent, answers=result.answers, meta=result.meta())
        except JevError as err:
            if err.status in (401, 402):
                stops.append(str(err))
                stop.set()
            return dict(sent, error=str(err))

    outcomes = map_until_stopped(one, jobs, BULK_CONCURRENCY, stop, lambda _job: {"skipped": True})
    return outcomes, stops


def prepare_bulk(rows: List[Any], questions: Any) -> tuple:
    """(validated questions, split rows) for a Bulk run: one call per row, the first MAX_BULK_ROWS rows."""
    questions, split, _selected = prepare_bulk_selection(rows, questions)
    return questions, split


def prepare_bulk_selection(rows: List[Any], questions: Any, indices: Any = None) -> tuple:
    """Questions, full capped split, and the original indices to run. Explicit empty selections make no calls."""
    questions = bulk_questions(questions)
    split = _split_rows(rows)
    if indices is None:
        selected = list(range(len(split)))
    else:
        if not isinstance(indices, list) or any(type(i) is not int or not 0 <= i < len(split) for i in indices):
            raise WorkbenchError(
                "indices must be a list of row numbers within the first %d rows (starting at 0)" % len(split)
            )
        if len(set(indices)) != len(indices):
            raise WorkbenchError("indices must not repeat a row number")
        selected = list(indices)
    _need_pictures(split, questions, selected)
    return questions, split, selected


def run_bulk(
    client: JevClient,
    rows: List[Any],
    questions: Any,
    field: str = "text",
    model: Optional[str] = None,
    indices: Any = None,
) -> dict:
    """Selected rows with the same questions. Freeze the requested model once for the whole batch."""
    questions, split, selected = prepare_bulk_selection(rows, questions, indices)
    asked = model or client.model
    started = time.perf_counter()
    outcomes, stops = _run_jobs(client, split, [(i, questions, asked, None) for i in selected], field)
    results = [dict(_row_base(split, i), **outcome) for i, outcome in zip(selected, outcomes)]
    return _bulk_report(results, stops, asked, (time.perf_counter() - started) * 1000)


def _bulk_report(results: List[dict], stops: List[str], model: str, wall_ms: float) -> dict:
    done = [r for r in results if "answers" in r]
    return {
        "results": results,
        "wall_ms": wall_ms,
        "rows": len(results),
        "completed": len(done),
        "stopped": stops[0] if stops else None,
        "model": model,
        "labeled": sum(1 for r in results if r.get("expect")),
        "cost_usd": sum(r["meta"]["cost_usd"] for r in done),
        "input_tokens": sum(r["meta"]["input_tokens"] for r in done),
    }


def run_sides(client: JevClient, sides: List[tuple], questions: Any, *, alternate: bool = False) -> List[dict]:
    """A run_bulk report for each (rows, model) side, all asked through one pool, so two sides take little longer than
    one. The sides go one after the other, so a run stopped early has answered the first side's rows first. With
    `alternate` they go row by row. "stopped" is set on each side the stop left without answers, and every side
    reports the run's wall time."""
    split: List[tuple] = []  # every side's rows, so that a job's index says which side and row it is
    jobs, bounds = [], []
    for rows, model in sides:
        asked, part = prepare_bulk(rows, questions)
        jobs.append([(len(split) + i, asked, model, None) for i in range(len(part))])
        bounds.append((len(split), part, model))
        split.extend(part)
    order = list(chain.from_iterable(zip(*jobs) if alternate else jobs))
    started = time.perf_counter()
    outcomes, stops = _run_jobs(client, split, order, "text")
    wall_ms = (time.perf_counter() - started) * 1000
    by_index = {job[0]: outcome for job, outcome in zip(order, outcomes)}
    reports = []
    for start, part, model in bounds:
        results = [dict(_row_base(part, i), **by_index[start + i]) for i in range(len(part))]
        cut = any("skipped" in r or r.get("error") in stops for r in results)
        reports.append(_bulk_report(results, stops if cut else [], model, wall_ms))
    return reports


# --- compare -------------------------------------------------------------------------------

# Sign compact retry receipts without keeping calls on the server. The signing key stays
# separate from the request token made available to the browser.
_COMPARE_RETRY_KEY = secrets.token_bytes(32)
ALL_COMPARE_RETRY_POSITIONS = object()


def validate_variants(variants: Any) -> List[dict]:
    """Two variants, each a Bulk question set, an optional model name (None uses the current model), and an
    optional perturbation of the rows it is sent (jev/perturb.py; None sends them as written)."""
    if not isinstance(variants, list) or len(variants) != len(compare.NAMES):
        raise WorkbenchError("Compare needs exactly two variants")
    out = []
    for name, variant in zip(compare.NAMES, variants):
        if not isinstance(variant, dict):
            raise WorkbenchError("Variant %s must be an object with questions and a model" % name)
        try:
            questions = bulk_questions(variant.get("questions"))
        except WorkbenchError as err:
            raise WorkbenchError("Variant %s: %s" % (name, err)) from err
        model = variant.get("model")
        if model is not None and not isinstance(model, str):
            raise WorkbenchError("Variant %s: model must be a string" % name)
        kind = variant.get("perturb") or None
        if kind is not None and kind not in perturb.KINDS:
            raise WorkbenchError("Variant %s: perturb must be one of %s" % (name, ", ".join(perturb.KINDS)))
        average = variant.get("average_orders", False)
        if not isinstance(average, bool):
            raise WorkbenchError("Variant %s: average_orders must be true or false" % name)
        if average and not orders.averaged_ids(questions):
            raise WorkbenchError(
                "Variant %s: averaging over both orders needs a Choice question with two or more options" % name
            )
        out.append(
            {"questions": questions, "model": (model or "").strip() or None, "perturb": kind, "average_orders": average}
        )
    return out


def _pair(outcomes: List[dict], questions: Dict[str, dict]) -> dict:
    """One outcome for an averaged variant from its two calls (jev/orders.py): the options as written, then
    reversed. When either call did not answer, the row has no answer: an error, or skipped by a stop. The
    spend of a call that did answer stays in "meta", so the variant's cost counts it."""
    first, second = outcomes
    spent = [o["meta"] for o in outcomes if "meta" in o]
    meta = {"meta": orders.combine_meta(spent)} if spent else {}
    sent = {"input": first["input"]} if "input" in first else {}
    if "answers" in first and "answers" in second:
        answers, picks = orders.average(first["answers"], second["answers"], questions)
        return dict(sent, answers=answers, orders=picks, **meta)
    failed = next((o for o in outcomes if "error" in o), None)
    return dict(sent, **meta, **({"error": failed["error"]} if failed else {"skipped": True}))


def prepare_compare(client: JevClient, rows: List[Any], variants: Any) -> tuple:
    """(variants, models, question sets asked per variant, split rows, test rows left out, jobs) for a Compare run.
    jobs: [(row index, variant index, questions, model, perturbation)], interleaved row by row."""
    variants = validate_variants(variants)
    # Resolve a blank model once: the current model can change in Settings while the run is going,
    # and every call of a variant must use the same model.
    models = [v["model"] or client.model for v in variants]
    asked = [
        [v["questions"]] + ([orders.reverse_options(v["questions"])] if v["average_orders"] else []) for v in variants
    ]
    split = _split_rows(rows)
    held_out = sum(1 for row, _ in split if row_test(row))
    split = [s for s in split if not row_test(s[0])]  # test rows never choose between variants
    if not split:
        raise WorkbenchError("Every row is a test row. Compare chooses between variants, so it leaves test rows out.")
    for v in variants:
        _need_pictures(split, v["questions"])
    jobs = [
        (i, j, questions, model, v["perturb"])
        for i in range(len(split))
        for j, (v, model, sets) in enumerate(zip(variants, models, asked))
        for questions in sets
    ]
    return variants, models, asked, split, held_out, jobs


def run_compare(client: JevClient, rows: List[Any], variants: Any, field: str = "text") -> dict:
    """Both variants over the same rows: one call per row and variant, two for a variant that averages
    over both orders, interleaved row by row so a run stopped by the budget leaves the variants with
    nearly the same rows. Scoring (compare.evaluate) uses only rows both variants answered."""
    prepared = prepare_compare(client, rows, variants)
    _, _, _, split, _, jobs = prepared
    started = time.perf_counter()
    flat, stops = _run_compare_jobs(client, split, jobs, field)
    report = _compare_report(prepared, flat, stops, (time.perf_counter() - started) * 1000)
    versions = [_compare_answer_model(call) if "answers" in call else None for call in flat]
    receipt = _compare_receipt(rows, prepared, field, versions)
    return dict(
        report,
        source_row_numbers=[i for i, row in _indexed_bulk_rows(rows) if not row_test(row)],
        retry=receipt,
        calls=[_compare_call(call) for call in flat] if receipt else [],
    )


def _run_compare_jobs(client: JevClient, split: List[tuple], jobs: List[tuple], field: str) -> tuple:
    return _run_jobs(client, split, [(i, questions, model, kind) for i, _, questions, model, kind in jobs], field)


def _compare_report(prepared: tuple, flat: List[dict], stops: List[str], wall_ms: float) -> dict:
    variants, models, asked, split, held_out, _ = prepared
    width = sum(len(sets) for sets in asked)
    results = []
    for i in range(len(split)):
        calls, runs = flat[i * width : (i + 1) * width], []
        for v, sets in zip(variants, asked):
            taken, calls = calls[: len(sets)], calls[len(sets) :]
            runs.append(_pair(taken, v["questions"]) if len(taken) == 2 else taken[0])
        results.append(dict(_row_base(split, i), runs=runs))
    summaries = []
    for v, variant in enumerate(variants):
        done = [r["runs"][v] for r in results if "answers" in r["runs"][v]]
        spent = [r["runs"][v]["meta"] for r in results if "meta" in r["runs"][v]]
        latencies = [o["meta"]["latency_ms"] for o in done]
        kind = variant["perturb"]
        summaries.append(
            {
                "name": compare.NAMES[v],
                "model": models[v],
                "perturb": kind,
                # rows sent rewritten, and rows sent as written because the rewrite left them unchanged
                "perturbed_rows": sum(1 for r in results if "input" in r["runs"][v]),
                "unperturbed_rows": sum(
                    1 for r in results if kind and "input" not in r["runs"][v] and "skipped" not in r["runs"][v]
                ),
                "average_orders": variant["average_orders"],
                "orders": orders.disagreement([r["runs"][v] for r in results], variant["questions"])
                if variant["average_orders"]
                else None,
                "questions": variant["questions"],
                "completed": len(done),
                "errors": sum(1 for r in results if "error" in r["runs"][v]),
                "cost_usd": sum(m["cost_usd"] for m in spent),
                "input_tokens": sum(m["input_tokens"] for m in spent),
                "latency_ms_median": statistics.median(latencies) if latencies else None,
            }
        )
    return {
        "variants": summaries,
        "results": results,
        "rows": len(split),
        "held_out": held_out,
        "stopped": stops[0] if stops else None,
        "agreement": compare.agreement(
            results,
            [v["questions"] for v in variants],
            models[0] == models[1],
            [v["perturb"] for v in variants],
            [v["average_orders"] for v in variants],
        ),
        "labeled": sum(1 for r in results if r.get("expect")),
        "wall_ms": wall_ms,
        "cost_usd": sum(s["cost_usd"] for s in summaries),
    }


def _compare_call(call: dict) -> dict:
    """Include the same display predictions used by server-side agreement for browser-side merges."""
    if "answers" not in call:
        return call
    picks = {}
    for qid, answer in call["answers"].items():
        try:
            picks[qid] = calibrate.read(answer)[0]
        except (KeyError, TypeError, ValueError, AttributeError):
            continue
    return dict(call, picks=picks)


def _compare_token(rows: List[Any], prepared: tuple, field: str, versions: list) -> str:
    variants, models, _, _, _, _ = prepared
    frozen = [dict(variant, model=model) for variant, model in zip(variants, models)]
    # Object order matters for Choice options, question order, and order-sensitive inputs.
    context = json.dumps([rows, frozen, field, versions], separators=(",", ":")).encode("ascii")
    return hmac.new(_COMPARE_RETRY_KEY, context, hashlib.sha256).hexdigest()


def _compare_receipt(rows: List[Any], prepared: tuple, field: str, versions: list) -> Optional[dict]:
    if None not in versions:
        return None
    return {"models": versions, "token": _compare_token(rows, prepared, field, versions)}


def _compare_retry_versions(receipt: Any, rows: List[Any], prepared: tuple, field: str) -> list:
    versions = receipt.get("models") if isinstance(receipt, dict) else None
    token = receipt.get("token") if isinstance(receipt, dict) else None
    if (
        not isinstance(versions, list)
        or len(versions) != len(prepared[5])
        or any(v is not None and not isinstance(v, str) for v in versions)
        or not isinstance(token, str)
        or not re.fullmatch(r"[0-9a-f]{64}", token)
        or not hmac.compare_digest(token, _compare_token(rows, prepared, field, versions))
    ):
        raise WorkbenchError("Retry needs a valid receipt for the original Compare request. Run both variants again.")
    return versions


def _compare_retry_model(asked: str, observed: set) -> Optional[str]:
    if not observed:
        return asked
    if len(observed) == 1:
        model = next(iter(observed))
        if is_versioned(model) and (not is_versioned(asked) or asked == model):
            return model
    return None


def _compare_answer_model(call: dict) -> str:
    model = call["meta"].get("model")
    return model if isinstance(model, str) else ""


def prepare_compare_retry(
    client: JevClient,
    rows: List[Any],
    variants: Any,
    receipt: Any,
    field: str,
    positions: Any = ALL_COMPARE_RETRY_POSITIONS,
) -> tuple:
    """Select pending calls and freeze their models to the versions the completed calls used."""
    prepared = prepare_compare(client, rows, variants)
    specs, _, _, _, _, jobs = prepared
    if any(v["model"] is None for v in specs):
        raise WorkbenchError("Retry needs the original Compare model for each variant")
    versions = _compare_retry_versions(receipt, rows, prepared, field)
    seen = defaultdict(set)
    missing = []
    for position, (job, version) in enumerate(zip(jobs, versions)):
        if version is None:
            missing.append(position)
        else:
            seen[job[3]].add(version)
    if positions is not ALL_COMPARE_RETRY_POSITIONS:
        if (
            not isinstance(positions, list)
            or not positions
            or any(type(p) is not int or not 0 <= p < len(jobs) for p in positions)
        ):
            raise WorkbenchError("positions must be a non-empty list of Compare call positions (starting at 0)")
        if len(set(positions)) != len(positions):
            raise WorkbenchError("positions must not repeat a Compare call position")
        if any(versions[p] is not None for p in positions):
            raise WorkbenchError("Retry positions must identify unanswered Compare calls")
        missing = sorted(positions)
    if not missing:
        raise WorkbenchError("Every Compare call already answered")

    pins = {}
    for requested in dict.fromkeys(jobs[p][3] for p in missing):
        # One original model shared by A and B is one group, even if only one side answered.
        pinned = _compare_retry_model(requested, seen[requested])
        if pinned is None:
            raise WorkbenchError(
                "Successful Compare calls for %s do not identify one compatible model version. "
                "Run the full comparison again." % requested
            )
        pins[requested] = pinned
    attempts = {}
    for p in missing:
        i, variant, questions, requested, kind = jobs[p]
        attempts[p] = (i, variant, questions, pins[requested], kind)
    return prepared, attempts, versions


def retry_compare(
    client: JevClient,
    rows: List[Any],
    variants: Any,
    receipt: Any,
    field: str = "text",
    check_model: Optional[Callable[[str], None]] = None,
    *,
    positions: Any = ALL_COMPARE_RETRY_POSITIONS,
) -> dict:
    """Run selected pending calls and return their updates and a receipt for any that remain pending."""
    prepared, attempts, prior_versions = prepare_compare_retry(client, rows, variants, receipt, field, positions)
    _, _, _, split, _, _ = prepared
    if check_model is not None:
        for model in dict.fromkeys(job[3] for job in attempts.values()):
            check_model(model)

    started = time.perf_counter()
    outcomes, stops = _run_compare_jobs(client, split, list(attempts.values()), field)
    wall_ms = (time.perf_counter() - started) * 1000
    seen = defaultdict(set)
    for job, call in zip(attempts.values(), outcomes):
        asked = job[3]
        if "answers" in call and not is_versioned(asked):
            seen[asked].add(_compare_answer_model(call))
    resolved = {asked: _compare_retry_model(asked, versions) for asked, versions in seen.items()}
    updates = []
    versions = list(prior_versions)
    refused = set()
    for position, call in zip(attempts, outcomes):
        if call.get("skipped"):
            continue  # keep the outcome of any earlier attempt at this position
        if "answers" in call:
            asked = attempts[position][3]
            expected = asked if is_versioned(asked) else resolved[asked]
            observed = _compare_answer_model(call)
            if observed == expected:
                versions[position] = observed
            else:
                refused.add(asked)
                meta = call.pop("meta")
                call.pop("answers")
                call["error"] = "The retry returned an incompatible model version."
                call["discarded"] = {key: meta[key] for key in ("cost_usd", "input_tokens")}
        updates.append((position, _compare_call(call)))
    error = (
        "Retry returned incompatible model versions for %s. Its spend is counted and those calls remain unanswered."
        % ", ".join(sorted(refused))
        if refused
        else None
    )
    return {
        "updates": updates,
        "retry": _compare_receipt(rows, prepared, field, versions),
        "stopped": stops[0] if stops else None,
        "wall_ms": wall_ms,
        "retry_error": error,
    }


def map_until_stopped(
    fn: Callable,
    items: list,
    max_workers: int,
    stop: threading.Event,
    skipped: Callable,
    first: int = STEADY_CONCURRENCY,
) -> list:
    """Run fn(item), one model call each, as one client.Batch: `first` at once to begin with, then as many as TypeSafe
    keeps up with, at most max_workers. Once stop is set, remaining items are not started, and an item whose call is
    still waiting to be sent is skipped too."""
    if not items:
        return []
    results: list = [None] * len(items)
    workers = max(1, min(max_workers, len(items)))

    def start(item: Any) -> Any:
        if stop.is_set():
            raise CallSkipped()
        return fn(item)

    with (
        Batch(stop, len(items), first, workers) as batch,
        ThreadPoolExecutor(max_workers=workers, initializer=batch.join) as pool,
    ):
        pending = {}
        next_i = 0
        try:
            while next_i < len(items) or pending:
                while next_i < len(items) and len(pending) < batch.limit() and not stop.is_set():
                    pending[pool.submit(start, items[next_i])] = next_i
                    next_i += 1
                if stop.is_set():
                    while next_i < len(items):
                        results[next_i] = skipped(items[next_i])
                        next_i += 1
                if not pending:
                    break
                done, _ = wait(set(pending), return_when=FIRST_COMPLETED)
                for fut in done:
                    i = pending.pop(fut)
                    try:
                        results[i] = fut.result()
                    except CallSkipped:
                        results[i] = skipped(items[i])
        except BaseException:
            stop.set()  # Ctrl-C in scripts/check.py: leaving the pool waits for its calls, so send no more of them
            raise
    return results


# --- code export ---------------------------------------------------------------------------


def _py(value: Any, indent: int = 0) -> str:
    """Python literal for JSON-ish data, pretty enough to paste into a file."""
    pad = " " * indent
    if isinstance(value, dict):
        if not value:
            return "{}"
        inner = ",\n".join("%s    %r: %s" % (pad, k, _py(v, indent + 4)) for k, v in value.items())
        return "{\n%s\n%s}" % (inner, pad)
    if isinstance(value, list):
        if not value:
            return "[]"
        inner = ",\n".join("%s    %s" % (pad, _py(v, indent + 4)) for v in value)
        return "[\n%s\n%s]" % (inner, pad)
    return repr(value)


def image_file(ref: str, spec: dict) -> str:
    """The file name an exported snippet loads a picture from."""
    if spec.get("sample"):
        return "%s.png" % spec["sample"]
    return "%s.%s" % (ref, spec.get("format") or "jpg")


def python_questions(questions: Dict[str, dict]) -> List[str]:
    """The lines of a `questions = {...}` block built from the Python SDK's question classes."""
    lines = ["questions = {"]
    for qid, q in questions.items():
        args = ["instructions=%s" % _py(q["instructions"], 8)]
        if q["type"] == "choice":
            lines.append("    %r: Choice(" % qid)
            args.append("criteria=%s" % _py(q["criteria"], 8))
        elif q["type"] == "score":
            lines.append("    %r: Score(" % qid)
            args.append("criteria=%s" % _py(q["criteria"], 8))
        elif q["type"] == "box":
            lines.append("    %r: Box(" % qid)
        else:
            lines.append("    %r: Noul(" % qid)
            if q.get("criteria"):
                c = q["criteria"]
                args.append(
                    "criteria=NoulCriteria(true=%s, false=%s)" % (_py(c.get("true"), 8), _py(c.get("false"), 8))
                )
        lines.append("        " + ",\n        ".join(args) + ",")
        lines.append("    ),")
    return lines + ["}"]


def export_python(state: Any, questions: Dict[str, dict], model: str, refs: Dict[str, dict] = None) -> str:
    refs = refs or {}
    names = ["Choice", "Noul", "NoulCriteria", "Score", "TypeSafeClient"] + (["Box"] if has_box(questions) else [])
    names += ["Image"] if refs else []
    lines = (
        (["from pathlib import Path", ""] if refs else [])
        + [
            "from typesafe_sdk import %s" % ", ".join(sorted(names)),
            "",
            "client = TypeSafeClient(model=%r)  # reads TYPESAFE_API_KEY from the environment" % model,
            "",
            "state = %s" % _py(state),
            "",
        ]
        + python_questions(questions)
    )
    if refs:
        lines += (
            [
                "",
                "# Each reference in the text is replaced by its picture. Save the pictures beside this file.",
                "assets = {",
            ]
            + ["    %r: Image(Path(%r))," % (ref, image_file(ref, spec)) for ref, spec in refs.items()]
            + [
                "}",
                "",
                "# Images and Box questions are early TypeSafe features and need this header. Box needs Jev 1.14+.",
                "result = client.system_one(state, questions, assets=assets,",
                '                           extra_headers={"TypeSafe-Danger-Zone-Images": "true"})',
                "",
            ]
        )
    else:
        lines += ["", "result = client.system_one(state, questions)", ""]
    lines.append("answers = {")
    for qid, q in questions.items():
        if q["type"] == "box":
            lines.append("    %r: result.boxes[%r],     # .box.left/.top/.right/.bottom, .confidence" % (qid, qid))
        elif q["type"] == "choice":
            lines.append("    %r: result.choices[%r],   # .choice, .probabilities, .confidence" % (qid, qid))
        elif q["type"] == "score":
            lines.append("    %r: result.scores[%r],    # .score, .probabilities, .confidence" % (qid, qid))
        else:
            lines.append("    %r: result.nouls[%r],     # .noul is P(yes)" % (qid, qid))
    lines += [
        "}",
        "",
        "# Your code owns the decision. Read answers by question id:",
        "# answer = answers[%r]" % next(iter(questions)),
    ]
    return "\n".join(lines) + "\n"


def export_javascript(state: Any, questions: Dict[str, dict], model: str, refs: Dict[str, dict] = None) -> str:
    body = json.dumps({"state": state, "model": model, "questions": questions}, indent=2, ensure_ascii=False)
    if not refs:
        return (
            'import { TypeSafeClient } from "@typesafe-ai/sdk";\n\n'
            "const client = new TypeSafeClient(); // reads TYPESAFE_API_KEY\n\n"
            "const { state, model, questions } = %s;\n\n"
            "const result = await client.systemOne({ state, model, questions });\n"
            "console.log(result.answers);\n" % body
        )
    assets = "\n".join(
        "  %s: image(await openAsBlob(%s))," % (json.dumps(ref), json.dumps(image_file(ref, spec)))
        for ref, spec in refs.items()
    )
    return (
        'import { openAsBlob } from "node:fs";\n'
        'import { image, TypeSafeClient } from "@typesafe-ai/sdk";\n\n'
        "const client = new TypeSafeClient(); // reads TYPESAFE_API_KEY\n\n"
        "const { state, model, questions } = %s;\n\n"
        "// Each reference in the text is replaced by its picture. Save the pictures beside this file.\n"
        "const assets = {\n%s\n};\n\n"
        "// Images and Box questions are early TypeSafe features and need this header. Box needs Jev 1.14+.\n"
        "const result = await client.systemOne({ state, model, questions, assets },\n"
        '  { headers: { "TypeSafe-Danger-Zone-Images": "true" } });\n'
        "console.log(result.answers);\n" % (body, assets)
    )


def export_curl(state: Any, questions: Dict[str, dict], model: str, refs: Dict[str, dict] = None) -> str:
    request = {"state": state, "model": model, "questions": questions}
    if not refs:
        body = json.dumps(request, indent=2, ensure_ascii=False)
        return (
            "curl -X POST https://api.typesafe.ai/v1/systemone \\\n"
            '  -H "Authorization: Bearer $TYPESAFE_API_KEY" \\\n'
            '  -H "Content-Type: application/json" \\\n'
            "  -d @- <<'EOF'\n%s\nEOF\n" % body
        )
    parts = {ref: "image-%d" % i for i, ref in enumerate(refs)}
    request["assets"] = {ref: {"type": "image", "part": part} for ref, part in parts.items()}
    body = json.dumps(request, indent=2, ensure_ascii=False)
    files = "".join(" \\\n  -F '%s=@%s'" % (part, image_file(ref, refs[ref])) for ref, part in parts.items())
    return (
        "# Multipart: the JSON request first, then one file part per picture.\n"
        "cat > request.json <<'EOF'\n%s\nEOF\n\n"
        "curl https://api.typesafe.ai/v1/systemone \\\n"
        '  -H "Authorization: Bearer $TYPESAFE_API_KEY" \\\n'
        '  -H "TypeSafe-Danger-Zone-Images: true" \\\n'
        "  -F 'request=<request.json;type=application/json'%s\n" % (body, files)
    )


def export(state: Any, questions: Any, model: str, image_specs: Any = None) -> dict:
    """Code for this request. Pictures are loaded from files named in the snippet; no bytes are inlined."""
    questions = validate_questions(questions)
    refs = {}
    if isinstance(image_specs, dict):
        for ref, spec in image_specs.items():
            if not isinstance(spec, dict):
                continue
            # These values become file names inside quoted shell and code strings, so only safe ones pass.
            if not isinstance(ref, str) or not images.REF_RE.fullmatch(ref):
                raise WorkbenchError("Invalid image reference %r" % (ref,))
            if spec.get("sample"):
                if spec["sample"] not in images.SAMPLES:
                    raise WorkbenchError("Unknown sample image %r" % (spec["sample"],))
                refs[ref] = {"sample": spec["sample"]}
            else:
                fmt = spec.get("format") or "jpg"
                if fmt not in ("png", "jpg"):
                    raise WorkbenchError("Image format must be png or jpg, not %r" % (fmt,))
                refs[ref] = {"format": fmt}
    return {
        "python": export_python(state, questions, model, refs),
        "javascript": export_javascript(state, questions, model, refs),
        "curl": export_curl(state, questions, model, refs),
    }
