"""Prune: do the questions a Policy gate reads, and the questions a request asks, earn their place?

Policy gates several questions at once, and every question in a request lengthens it. This module asks, over answers
Bulk already returned, what each gated question buys at one target accuracy, so it makes no model calls:

  * off: the gate retuned with that question's threshold at 0. Its answer is still acted on and still scored, so a row
    whose answer to it is wrong still counts as wrong. When the gate automates as many rows this way, the question's
    threshold holds nothing back at the target and the application need not wait on it.
  * dropped: the gate retuned without the question at all, neither acted on nor scored. This is what the gate would do
    if the application stopped using that answer; rows that lacked only its label are now scored too.

It also lists the questions in the request that no gate and no rule reads, with each question's share of the
request's question text. If the application does not read those answers either, a request without them is shorter.

The baseline and every variant are tuned on the same rows by Policy's search (jev/policy.py), so each number is fit to
those rows: confirm a smaller gate on unseen rows, and a smaller request with a live Compare, since removing one
question from a request can shift the answers to the others.
"""

from __future__ import annotations

import json
from typing import Any, Dict, List, Optional

from . import calibrate, policy, rules as rulebook, workbench
from .calibrate import STEPS, TARGETS, CalibrationError


def _target(target: Any) -> float:
    # The bounds also keep float() below from overflowing on a JSON integer too large for a float.
    if isinstance(target, bool) or not isinstance(target, (int, float)) or not 0 <= target <= 1:
        raise CalibrationError("target must be one of %s" % ", ".join("%g" % t for t in TARGETS))
    for t in TARGETS:
        if abs(float(target) - t) < 1e-9:
            return t
    raise CalibrationError("target must be one of %s" % ", ".join("%g" % t for t in TARGETS))


def _outcome(
    grid: policy.Grid,
    right: int,
    labeled: int,
    qids: List[str],
    target: float,
    bound: str,
    fixed: Optional[Dict[str, float]] = None,
) -> dict:
    """The thresholds on `qids` (the grid's columns) that automate the most rows at the target, as Policy's Tune
    finds them, with `fixed` thresholds added. `labeled` counts the rows a rule holds too."""
    steps = policy.tuned(grid, right, bound, (target,))[0]
    if steps is None:
        return {
            "gates": None,
            "labeled": labeled,
            "automated": 0,
            "coverage": 0.0,
            "accuracy": None,
            "low": None,
            "high": None,
        }
    rows = grid.admits(steps)
    auto, good = rows.bit_count(), (rows & right).bit_count()
    low, high = calibrate.wilson(good, auto)
    gates = {q: steps[j] / STEPS for j, q in enumerate(qids)}
    gates.update(fixed or {})
    return {
        "gates": gates,
        "labeled": labeled,
        "automated": auto,
        "coverage": auto / labeled if labeled else 0.0,
        "accuracy": good / auto if auto else None,
        "low": low,
        "high": high,
    }


def _chars(questions: Dict[str, dict]) -> Dict[str, int]:
    """Each question's length as JSON, with its id: its part of the request's question text."""
    return {q: len(json.dumps({q: questions[q]}, ensure_ascii=False)) for q in questions}


def prune(
    rows: Any,
    qids: Any,
    signal: str = "confidence",
    bound: str = "estimate",
    target: Any = 0.95,
    rules: Any = None,
    request: Any = None,
) -> dict:
    """rows and qids as policy.tune takes them; target: one of TARGETS; request: optional {qid: question}, the
    question set the rows were run with, for the unused questions and each question's share of the text."""
    calibrate.check_bound(bound)
    target = _target(target)
    rows = policy._rows(rows)
    qids, data, _, _ = policy.prepared(rows, qids, signal, rules)
    types = data["types"]
    reads: Dict[str, List[str]] = {}
    parsed = rulebook.parse(rules)  # prepared() has already checked the rules against the answers
    for rule in parsed:
        for q in rulebook.questions(rule):
            reads.setdefault(q, []).append(rule["text"])
    asked = workbench.validate_questions(request) if request is not None else {}
    chars = _chars(asked)
    total = sum(chars.values()) if chars else 0

    def share(q: str) -> Optional[float]:
        return chars[q] / total if chars and q in chars else None

    # Every variant is a search over one grid of the rows graded for all its questions. Rows the baseline scored are
    # read already; the others may be graded for a gate without the question they lack.
    baseline = {item["at"]: item for item in data["scored"]}
    graded = [
        {q: (policy._level(baseline[at]["signals"][q]), baseline[at]["right"][q]) for q in qids}
        if at in baseline
        else policy.grades(row, types, signal)
        for at, row in enumerate(rows)
    ]
    grid = policy.gridded([[row[q][0] if q in row else None for q in qids] for row in graded])
    columns = dict(zip(qids, grid.columns))
    right = {q: policy.bits(q in row and row[q][1] for row in graded) for q in qids}
    held = policy.bits(parsed and rulebook.holding(parsed, row["answers"]) for row in rows)

    def outcome(
        gate: List[str], scored: List[str], rows_scored: int, labeled: int, fixed: Optional[Dict[str, float]] = None
    ) -> dict:
        """The gate on some of the questions, over rows whose answers to all of `scored` must be right."""
        hits = grid.every
        for q in scored:
            hits &= right[q]
        part = policy.Grid([columns[q] for q in gate], rows_scored, grid.size)
        return _outcome(part, hits, labeled, gate, target, bound, fixed)

    free = policy.bits(at in baseline for at in range(len(rows)))
    labeled = len(baseline) + len(data["held"])
    gated = []
    for q in qids:
        others = [o for o in qids if o != q]
        off = outcome(others, qids, free, labeled, {q: 0.0})
        if off["gates"]:
            off["gates"] = {o: off["gates"][o] for o in qids}  # in the gate's order, with this one at 0
        dropped = None
        if others:
            complete = grid.every
            for o in others:
                complete &= columns[o].at[0]
            dropped = outcome(others, others, complete & ~held, complete.bit_count())
        gated.append(
            {"qid": q, "type": types[q], "share": share(q), "rules": reads.get(q, []), "off": off, "dropped": dropped}
        )
    unused = [
        {"qid": q, "type": asked[q]["type"], "share": share(q)} for q in asked if q not in qids and q not in reads
    ]
    return {
        "signal": signal,
        "bound": bound,
        "target": target,
        "labeled": labeled,
        "baseline": outcome(qids, qids, free, labeled),
        "gated": gated,
        "unused": unused,
        "chars": total if asked else None,
    }
