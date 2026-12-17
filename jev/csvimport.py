"""Import CSV: turn a spreadsheet into Bulk rows, with label columns as `_expect` labels.

Labeled data usually lives in a spreadsheet. This module reads CSV (or tab- or semicolon-separated) text whose
first line names the columns, and gives each column a use:

- "state": a field of the row the model sees. The row is an object of its state columns, so a question can
  name a field. When the only state column is `row`, as in the Workbench's own CSV download, each cell is the
  row itself: a JSON object or array when the cell holds one, its text otherwise.
- "label:<question id>": the cell is that question's label. It goes under `_expect`, which Bulk removes before
  the call, so the model never sees it.
- "skip": left out.

Without a choice, a column named `label:<id>`, `expect:<id>`, or `_expect.<id>` labels that question, and a
column named exactly like a question labels it too, unless a `label:` column for the same question exists (the
Workbench's download names its answer columns by question ID). Every other column is state.

Labels are checked against the questions: a Choice label must name an option (case and surrounding spaces are
forgiven when only one option matches), a Noul label is yes/no, true/false, y/n, or 1/0, and a Score label is a
level number. A value that fits none is left out of the row and counted, so the import can show it. Nothing here
calls the model.
"""

from __future__ import annotations

import csv
import io
import json
from decimal import Decimal, InvalidOperation
from typing import Any, Dict, List, Optional, Tuple

from .workbench import LABEL_KEY, MAX_BULK_ROWS, MAX_DATASET_CHARS, MAX_QUESTIONS, WorkbenchError, validate_questions

MAX_COLUMNS = 1 + 2 * MAX_QUESTIONS  # Bulk's Download CSV: the row, then an answer and a label column per question
SAMPLES = 3  # sample values shown per column
LABEL_PREFIXES = ("label:", "expect:", "_expect.")
ROW_COLUMN = "row"
YES = {"yes", "true", "y", "1"}
NO = {"no", "false", "n", "0"}


def _delimiter(text: str) -> str:
    """Comma, tab, or semicolon: the one the header line holds most of, outside quotes. Comma on a tie."""
    counts = {",": 0, "\t": 0, ";": 0}
    quoted = False
    field_start = True
    for line in io.StringIO(text, newline=""):
        if not quoted and not line.strip():
            continue
        for ch in line:
            if ch == '"' and (quoted or field_start):
                quoted = not quoted
                field_start = not quoted  # a second quote escapes the first
            elif not quoted and ch in counts:
                counts[ch] += 1
                field_start = True
            else:
                field_start = False
        if not quoted:
            break
    candidates = [d for d in counts if counts[d]]
    if len(candidates) > 1:
        # Punctuation in an unquoted heading can outnumber the true separators.
        scores = {}
        for delimiter in candidates:
            reader = csv.reader(io.StringIO(text, newline=""), delimiter=delimiter, strict=True)
            records = (row for row in reader if any(cell.strip() for cell in row))
            try:
                width = len(next(records, []))
                split_rows = total = 0
                for row in records:
                    total += 1
                    split_rows += len(row) > 1
            except csv.Error:
                continue
            if width > 1 and split_rows:
                # A short row still supplies evidence of its delimiter. Use the header
                # preference when both candidates split the same share of records.
                scores[delimiter] = (split_rows / total, counts[delimiter], delimiter == ",")
        if scores:
            return max(scores, key=scores.get)
    best = max(counts, key=lambda d: (counts[d], d == ","))
    return best if counts[best] else ","


class Header(list):
    """Column names as parse() returns them. `repeats` maps each name _header() gave a repeated heading to the
    heading it repeats, so a genuine label:refund_2 column is told apart from a second label:refund."""

    repeats: Dict[str, str]


def _header(names: List[str]) -> Header:
    """Trimmed column names, with a name for blank ones and a suffix for repeats, so every column is addressable."""
    out = Header()
    out.repeats = {}
    seen = set()
    for i, raw in enumerate(names):
        base = raw.strip() or "column_%d" % (i + 1)
        name, n = base, 2
        while name in seen:
            name, n = "%s_%d" % (base, n), n + 1
        if name != base:
            out.repeats[name] = base
        seen.add(name)
        out.append(name)
    return out


def parse(text: Any) -> Tuple[str, List[str], List[List[str]]]:
    """(delimiter, column names, data rows). Rows are padded or cut to the header's width, except that a one-column
    file keeps each row whole; blank lines are dropped."""
    if not isinstance(text, str):
        raise WorkbenchError("text must be the CSV as a string")
    if len(text) > MAX_DATASET_CHARS:
        raise WorkbenchError("The CSV is too large (limit %d characters)" % MAX_DATASET_CHARS)
    text = text.lstrip("﻿")  # a byte-order mark from a spreadsheet's "CSV UTF-8" export
    if not text.strip():
        raise WorkbenchError("The CSV is empty")
    delimiter = _delimiter(text)
    reader = csv.reader(io.StringIO(text, newline=""), delimiter=delimiter, strict=True)
    try:
        lines = [r for r in reader if any(c.strip() for c in r)]
    except csv.Error as e:
        raise WorkbenchError("Could not read the CSV at line %d: %s" % (reader.line_num, e)) from e
    if not lines:
        raise WorkbenchError("The CSV is empty")
    if len(lines[0]) > MAX_COLUMNS:
        raise WorkbenchError("At most %d columns" % MAX_COLUMNS)
    names = _header(lines[0])
    width = len(names)
    if width == 1:  # with no separator in the header, a comma in a row is part of its text: keep the row whole
        return delimiter, names, [[delimiter.join(r)] for r in lines[1:]]
    rows = [(r + [""] * width)[:width] for r in lines[1:]]
    return delimiter, names, rows


def _label_target(name: str) -> Optional[str]:
    low = name.lower()
    for prefix in LABEL_PREFIXES:
        if low.startswith(prefix) and len(name) > len(prefix):
            return name[len(prefix) :].strip()
    return None


def _question(name: Optional[str], questions: Dict[str, dict]) -> Optional[str]:
    """The question a column name names: exactly, or ignoring case and spaces when only one question matches."""
    if name is None or name in questions:
        return name
    folded = [q for q in questions if q.casefold() == name.strip().casefold()]
    return folded[0] if len(folded) == 1 else None


def _base(name: str, earlier: List[str]) -> str:
    """The header a repeated column had before _header() added its suffix, guessed when the names do not say."""
    head, _, n = name.rpartition("_")
    return head if n.isdigit() and head in earlier else name


def suggest(names: List[str], questions: Dict[str, dict]) -> Dict[str, str]:
    """A use for every column, from its name alone. A repeated header is read as the header it repeats, so a second
    label column for a question is skipped rather than shown to the model."""
    repeats = getattr(names, "repeats", None)
    if repeats is None:
        bases = [_base(n, names[:i]) for i, n in enumerate(names)]
    else:
        bases = [repeats.get(n, n) for n in names]
    prefixed = {_question(_label_target(n), questions) for n in bases} - {None}
    roles = {}
    for name, base in zip(names, bases):
        target = _question(_label_target(base), questions)
        plain = _question(base, questions)
        if target:
            role = "label:" + target
        elif plain and plain not in prefixed:
            role = "label:" + plain
        elif plain:
            role = "skip"  # the download's answer column; its label column is beside it
        else:
            role = "state"
        # A second column naming the same question is skipped: it names a question, so it is not for the model.
        roles[name] = "skip" if role.startswith("label:") and role in roles.values() else role
    return roles


def _roles(names: List[str], questions: Dict[str, dict], chosen: Any) -> Dict[str, str]:
    if chosen is None:
        chosen = {}
    if not isinstance(chosen, dict):
        raise WorkbenchError("columns must map column names to a use")
    roles = suggest(names, questions)
    selected = {}
    for name, role in chosen.items():
        if name not in roles:
            continue  # a column from an earlier file; the new one does not have it
        if isinstance(role, str) and role.startswith("label:"):
            if role[len("label:") :] not in questions:
                continue  # a label for a question no longer being run: keep the suggestion
        elif role not in ("state", "skip"):
            raise WorkbenchError("Column %r: use must be state, skip, or label:<question id>" % name)
        selected[name] = role
    roles.update(selected)
    for name, role in list(roles.items()):
        # A column chosen as a question's label takes it over from a column only suggested for it.
        if name not in selected and role.startswith("label:") and role in selected.values():
            roles[name] = "skip"
    targets = [r for r in roles.values() if r.startswith("label:")]
    for target in targets:
        if targets.count(target) > 1:
            raise WorkbenchError("Two columns label %r; choose one" % target[len("label:") :])
    return roles


def label_value(question: dict, cell: str) -> Tuple[bool, Any]:
    """(ok, label) for one cell. An empty cell is (True, None): no label. A value that does not fit is (False, None)."""
    value = cell.strip()
    if not value:
        return True, None
    qtype = question.get("type")
    if qtype == "noul":
        low = value.lower()
        return (True, True) if low in YES else (True, False) if low in NO else (False, None)
    if qtype == "score":
        try:
            if "_" in value:
                float(value)  # Decimal discards underscores even in syntactically invalid positions.
            level = Decimal(value)
        except (InvalidOperation, ValueError):
            return False, None
        ok = (
            level.is_finite()
            and 0 <= level < len(question.get("criteria") or [])
            and level == level.to_integral_value()
        )
        return (True, int(level)) if ok else (False, None)
    if qtype == "choice":
        options = list(question.get("criteria") or {})
        if value in options:
            return True, value
        folded = [o for o in options if o.strip().casefold() == value.casefold()]
        return (True, folded[0]) if len(folded) == 1 else (False, None)
    return False, None  # Box answers are edges, which a CSV cell does not label


def _row_cell(cell: str) -> Any:
    """A cell from the download's `row` column: the row it was, a JSON object or array, or its text."""
    t = cell.strip()
    if t[:1] in ("{", "["):
        try:
            value = json.loads(t)
        except ValueError:
            return cell
        if isinstance(value, (dict, list)):
            return value
    return cell


def convert(text: Any, questions: Any = None, columns: Any = None) -> dict:
    """Read the CSV and build Bulk rows. Returns the columns with their uses and sample values, the rows (the first
    MAX_BULK_ROWS that have state), and counts of rows left out and labeled, and of label values that did not fit.
    Only kept rows are checked and counted."""
    qs = validate_questions(questions) if questions else {}
    gateable = {q: v for q, v in qs.items() if v.get("type") in ("choice", "noul", "score")}
    delimiter, names, data = parse(text)
    roles = _roles(names, gateable, columns)
    state_cols = [i for i, n in enumerate(names) if roles[n] == "state"]
    label_cols = [(i, roles[n][len("label:") :]) for i, n in enumerate(names) if roles[n].startswith("label:")]
    whole_row = len(state_cols) == 1 and names[state_cols[0]] == ROW_COLUMN

    rows: List[Any] = []
    empty = dropped = 0
    labels = {q: 0 for _, q in label_cols}
    bad: Dict[Tuple[str, str], int] = {}
    for cells in data:
        if whole_row:
            cell = cells[state_cols[0]]
            row: Any = _row_cell(cell) if cell.strip() else None
        else:
            row = {names[i]: cells[i] for i in state_cols if cells[i].strip()} or None
        if row is None:
            empty += 1
            continue
        if len(rows) >= MAX_BULK_ROWS:
            dropped += 1
            continue
        expect = {}
        for i, qid in label_cols:
            ok, value = label_value(gateable[qid], cells[i])
            if not ok:
                key = (names[i], cells[i].strip())
                bad[key] = bad.get(key, 0) + 1
            elif value is not None:
                expect[qid] = value
                labels[qid] += 1
        if expect:
            if isinstance(row, list):
                raise WorkbenchError("Rows that are JSON arrays cannot carry labels. Wrap each one in an object first.")
            if isinstance(row, str):
                row = {"text": row}
            prior = row.get(LABEL_KEY)
            row = {**row, LABEL_KEY: {**(prior if isinstance(prior, dict) else {}), **expect}}
        rows.append(row)

    problems = [
        {"column": c, "question": roles[c][len("label:") :], "value": v, "rows": n}
        for (c, v), n in sorted(bad.items(), key=lambda kv: (-kv[1], kv[0]))
    ]
    return {
        "delimiter": {",": "comma", "\t": "tab", ";": "semicolon"}[delimiter],
        "columns": [
            {"name": n, "use": roles[n], "samples": [r[i] for r in data if r[i].strip()][:SAMPLES]}
            for i, n in enumerate(names)
        ],
        "rows": rows,
        "dropped": dropped,
        "empty": empty,
        "labeled": sum(1 for r in rows if isinstance(r, dict) and r.get(LABEL_KEY)),
        "labels": labels,
        "problems": problems,
    }


def label_rows(text: Any, limit: int) -> List[List[str]]:
    """The nonblank rows of a filled-in labels CSV that Jev Lab wrote, header first."""
    if not isinstance(text, str) or not text.strip() or len(text) > limit:
        raise WorkbenchError("Supply a nonempty labels CSV of at most %d characters" % limit)
    try:
        reader = csv.reader(io.StringIO(text.lstrip("\ufeff"), newline=""), delimiter=_delimiter(text), strict=True)
        return [r for r in reader if any(c.strip() for c in r)]
    except csv.Error as err:
        raise WorkbenchError("Could not read the labels CSV: %s" % err) from err
