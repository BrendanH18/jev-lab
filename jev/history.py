"""Dataset revision history: local undo for every write that replaces or deletes a saved dataset.

Before data/workbench/datasets/<id>.json is replaced or deleted, the file as it stands is copied byte for byte to
data/workbench/datasets/.history/<id>/<UTC timestamp>-<short sha256>.json. A dataset file holds inputs, human labels
and configuration only, never model answers or measured results, so a revision holds the same and nothing more.
The newest KEEP revisions of each dataset are kept. Deleting a dataset keeps its history, so a delete can be undone.

A restore goes through the same candidate validation and change summary as a dataset replacement
(jev/dataset_changes.py): preview it, then restore with the preview's file revision token. A restore writes through
workbench.write_dataset, which snapshots the current file first, so a restore can be undone as well.
"""

from __future__ import annotations

import datetime
import hashlib
import json
import re
import threading
from pathlib import Path
from typing import Any, List, Optional

from . import checks, dataset_changes, guidelines, testsplit, workbench
from .workbench import WorkbenchError

HISTORY_DIR = ".history"
KEEP = 20
HASH_CHARS = 12
REVISION = re.compile(r"(\d{8}T\d{12}Z)-([0-9a-f]{%d})" % HASH_CHARS)
_STAMP = "%Y%m%dT%H%M%S%fZ"


def history_dir() -> Path:
    return workbench.datasets_dir() / HISTORY_DIR


def _dir(dataset_id: str) -> Path:
    workbench._dataset_path(dataset_id)  # validates the id exactly as dataset files do
    return history_dir() / dataset_id


def _revision_path(dataset_id: str, revision: Any) -> Path:
    if not isinstance(revision, str) or not REVISION.fullmatch(revision):
        raise WorkbenchError("Invalid revision id")
    return _dir(dataset_id) / (revision + ".json")


def _revisions(dataset_id: str) -> List[Path]:
    """Revision files, oldest first. Names sort in time order."""
    folder = _dir(dataset_id)
    if not folder.is_dir():
        return []
    return sorted(p for p in folder.glob("*.json") if p.is_file() and REVISION.fullmatch(p.stem))


def _stamp(previous: Optional[Path]) -> str:
    now = datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)
    if previous is not None:
        last = datetime.datetime.strptime(REVISION.fullmatch(previous.stem).group(1), _STAMP)
        if now <= last:  # a clock step back or two writes in one microsecond: keep names in write order
            now = last + datetime.timedelta(microseconds=1)
    return now.strftime(_STAMP)


@workbench.dataset_update()
def snapshot(dataset_id: str, replacing: Optional[str] = None) -> Optional[str]:
    """Copy the current dataset file into its history before it is replaced or deleted; return the revision id.

    None when there is no file, or when `replacing` (the text about to be written) is the same content. A revision
    identical to the newest one is not written again; its id is returned."""
    try:
        data = workbench._dataset_path(dataset_id).read_bytes()
    except FileNotFoundError:
        return None
    if replacing is not None and data == replacing.encode("utf-8"):
        return None
    existing = _revisions(dataset_id)
    if existing and existing[-1].read_bytes() == data:
        return existing[-1].stem
    revision = "%s-%s" % (_stamp(existing[-1] if existing else None), hashlib.sha256(data).hexdigest()[:HASH_CHARS])
    folder = _dir(dataset_id)
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / (revision + ".json")
    partial = folder / ("%s.%d.partial" % (revision, threading.get_ident()))
    partial.write_bytes(data)
    partial.replace(path)
    for old in _revisions(dataset_id)[:-KEEP]:
        old.unlink()
    return revision


def _read(dataset_id: str, revision: Any) -> dict:
    path = _revision_path(dataset_id, revision)
    try:
        dataset = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise WorkbenchError("Revision %s of %r is no longer kept. Refresh the history." % (revision, dataset_id))
    except (ValueError, RecursionError):
        raise WorkbenchError("Revision %s of %r is not valid JSON" % (revision, dataset_id))
    except OSError as err:
        raise WorkbenchError("Revision %s of %r could not be read" % (revision, dataset_id)) from err
    if not isinstance(dataset, dict) or not isinstance(dataset.get("rows"), list):
        raise WorkbenchError("Revision %s of %r has no rows list" % (revision, dataset_id))
    return dataset


def _entry(dataset_id: str, path: Path, current: Optional[bytes], *, report_read_error: bool = False) -> dict:
    """What the history list shows for one revision: counts and question ids, never label values or rows."""
    stamp = REVISION.fullmatch(path.stem).group(1)
    at = datetime.datetime.strptime(stamp, _STAMP).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    out = {"revision": path.stem, "at": at, "current": False}
    try:
        data = path.read_bytes()
        out["current"] = data == current
        dataset = workbench._decode_dataset(data, dataset_id)
        rows = dataset["rows"]
        summary = workbench.dataset_summary(dataset, revised=False)
        questions = dataset.get("questions")
        out.update(
            name=dataset.get("name"),
            saved_at=dataset.get("saved_at"),
            rows=len(rows),
            labeled=summary["labeled"],
            test_rows=summary["test"]["rows"] if summary["test"] else 0,
            questions=list(questions) if isinstance(questions, dict) else [],
            checks=1 if isinstance(dataset.get("check"), dict) else 0,
        )
        return out
    except OSError:
        if not report_read_error:
            raise
    except (ValueError, KeyError, TypeError, AttributeError):
        pass
    out["error"] = "Not a readable dataset file"
    return out


@workbench.dataset_update()
def revisions(dataset_id: str) -> dict:
    """A dataset's kept revisions, newest first, and whether the dataset file exists now."""
    try:
        current = workbench._dataset_path(dataset_id).read_bytes()
    except FileNotFoundError:
        current = None
    return {
        "id": dataset_id,
        "exists": current is not None,
        "keep": KEEP,
        "revisions": [
            _entry(dataset_id, path, current, report_read_error=True) for path in reversed(_revisions(dataset_id))
        ],
    }


def _current(dataset_id: str) -> tuple[dict, str]:
    """Read the file and its token from the same bytes. An unreadable dataset still has a token."""
    try:
        data = workbench._dataset_path(dataset_id).read_bytes()
    except FileNotFoundError:
        return {}, "missing"
    token = hashlib.sha256(data).hexdigest()
    try:
        return workbench._decode_dataset(data, dataset_id), token
    except WorkbenchError:
        return {}, token


@workbench.dataset_update()
def recovery_list() -> dict[str, List[dict]]:
    """List deleted and damaged datasets with kept revisions."""
    out: dict[str, List[dict]] = {"datasets": [], "damaged": []}
    if not history_dir().is_dir():
        return out
    for folder in sorted(history_dir().iterdir()):
        if not folder.is_dir() or not re.fullmatch(r"[a-z0-9-]{1,60}", folder.name):
            continue
        kept = _revisions(folder.name)
        if not kept:
            continue
        try:
            current, token = _current(folder.name)
            if current:
                continue
            newest = _entry(folder.name, kept[-1], None)
        except OSError:
            continue
        entries = out["datasets" if token == "missing" else "damaged"]
        entries.append({"id": folder.name, "name": newest.get("name"), "revisions": len(kept), "latest": newest["at"]})
    return out


NOTES = ("check_dropped", "guidelines_dropped", "history_warning")  # returned, never written to the file


def _recover_test(
    dataset_id: str, revision: str, raw: dict, prior: dict, candidate: dict, *, current_damaged: bool
) -> None:
    """Recover the latest retained look window from the same split. Each score writes the complete window."""
    original = raw.get("test") if isinstance(raw.get("test"), dict) else {}
    split_id = workbench.test_split_id(original)
    locked_at = original.get("locked_at")
    legacy = split_id is None
    members = workbench.test_split_members(raw["rows"]) if legacy else []
    revisions = _revisions(dataset_id)
    latest = []
    unreadable = current_damaged or not isinstance(raw.get("test"), dict)

    def read(path: Path) -> dict:
        nonlocal unreadable
        try:
            return _read(dataset_id, path.stem)
        except WorkbenchError:
            unreadable = True
            return {}

    def matching_legacy(dataset: dict) -> bool:
        nonlocal unreadable
        record = dataset.get("test")
        if not isinstance(record, dict) or record.get("split_id") or record.get("locked_at") != locked_at:
            return False
        try:
            return workbench.test_split_members(dataset["rows"]) == members
        except WorkbenchError:
            unreadable = True
            return False

    def restored_id(name: str) -> str:
        return hashlib.sha256((dataset_id + "/" + name).encode()).hexdigest()[:32]

    identities = {split_id}
    if legacy:
        # Every revision in the uninterrupted legacy split can have been the
        # source of an earlier restore. Accept only IDs derived from that group.
        split_id = restored_id(revision)
        identities = {split_id}
        for path in reversed(revisions):
            if path.stem >= revision:
                continue
            if not matching_legacy(read(path)):
                break
            identities.add(restored_id(path.stem))

    def consider(dataset: dict, name: str | None = None) -> None:
        nonlocal latest, unreadable, legacy, split_id
        record = dataset.get("test")
        if not isinstance(record, dict):
            legacy = False
            return
        record_id = workbench.test_split_id(record)
        if record_id in identities:
            split_id = record_id
            legacy = False
        elif not legacy:
            return
        elif not matching_legacy(dataset):
            legacy = False
            return
        elif name is not None:
            # Anchor a new identity to the newest revision, so retention
            # cannot remove its anchor before removing an older target.
            split_id = restored_id(name)
            identities.add(split_id)
        looks = record.get("looks")
        if not isinstance(looks, list) or not all(isinstance(look, dict) for look in looks):
            unreadable = True
        elif len(looks) >= len(latest):
            # At the cap, even an identical look appended to the end is a new observation.
            latest = looks[-testsplit.MAX_LOOKS_KEPT :]

    consider(raw)
    for path in revisions:
        if path.stem > revision:
            consider(read(path), path.stem)
    if prior:
        consider(prior)
    candidate["test"] = {"split_id": split_id, "locked_at": locked_at or raw.get("saved_at"), "looks": latest}
    if unreadable:
        candidate["history_warning"] = (
            "Some scoring history could not be verified because a saved record was unreadable."
        )


def _candidate(dataset_id: str, revision: Any) -> tuple:
    """(prior dataset or {}, file token, the dataset a restore would write) after the replacement's validation."""
    raw = _read(dataset_id, revision)
    spec = {k: raw.get(k) for k in ("name", "notes", "questions", "rules", "rows")}
    try:
        same = isinstance(spec["name"], str) and workbench.slugify(spec["name"].strip()[:120]) == dataset_id
    except WorkbenchError:
        same = False
    if not same:
        raise WorkbenchError("Revision %s is named for a different dataset than %r" % (revision, dataset_id))
    candidate = workbench.prepare_dataset(spec, inherit_current=False)
    prior, token = _current(dataset_id)
    # The revision's own check comes back, not the current file's, when it still fits the revision's questions.
    if raw.get("check") is not None:
        try:
            candidate["check"] = checks.validate_check(raw["check"], candidate.get("questions"))
            if raw["check"].get("saved_at") is not None:
                candidate["check"]["saved_at"] = raw["check"]["saved_at"]
        except WorkbenchError as err:
            candidate["check_dropped"] = str(err)
    # Likewise the revision's own labeling guidelines, kept where they still fit the revision's questions.
    guides, guides_dropped = guidelines.reconcile(raw.get("guidelines"), candidate.get("questions"))
    if guides:
        candidate["guidelines"] = guides
    if guides_dropped:
        candidate["guidelines_dropped"] = guides_dropped
    if "test" in candidate:
        _recover_test(dataset_id, revision, raw, prior, candidate, current_damaged=token != "missing" and not prior)
    if (
        len(workbench._dataset_text({k: v for k, v in candidate.items() if k not in NOTES}))
        > workbench.MAX_DATASET_CHARS
    ):
        raise WorkbenchError(
            "The dataset is too large to save (limit %d characters as JSON)" % workbench.MAX_DATASET_CHARS
        )
    return prior, token, candidate


@workbench.dataset_update()
def preview(dataset_id: str, revision: Any) -> dict:
    """What restoring `revision` would change, as a replacement preview reports it. Makes no writes."""
    prior, token, candidate = _candidate(dataset_id, revision)
    if token != "missing" and not prior:
        report = {
            "id": dataset_id,
            "exists": True,
            "revision": token,
            "current_warning": "The current dataset file is damaged. Its contents are unavailable for comparison.",
            "rows": {"after": len(candidate["rows"])},
            "test": {"after": sum(workbench.row_test(row) for row in candidate["rows"])},
        }
    else:
        report = dataset_changes.summarize(prior, candidate, token)
    report["restoring"] = revision
    if "history_warning" in candidate:
        report["history_warning"] = candidate["history_warning"]
    return report


@workbench.dataset_update()
def restore(dataset_id: str, revision: Any, preview_revision: Any) -> dict:
    """Restore `revision` when the dataset file still matches the preview; the replaced file is kept as a revision."""
    if not isinstance(preview_revision, str) or preview_revision != dataset_changes._revision(dataset_id):
        raise WorkbenchError("The saved dataset changed after preview. Preview the restore again.")
    _prior, token, candidate = _candidate(dataset_id, revision)
    if token != preview_revision:
        raise WorkbenchError("The saved dataset changed after preview. Preview the restore again.")
    notes = {k: candidate.pop(k) for k in NOTES if k in candidate}
    workbench.write_dataset(candidate)
    return dict(candidate, **notes)
