"""Policy: gate several questions at once, the way an application acts on one item.

Calibrate chooses a threshold for one question. An application usually acts on an item only when
every answer it depends on is confident: route a ticket automatically when the department is clear
AND the refund intent is clear, otherwise send it to a person. This module scores such a policy over
answers Bulk already returned, so it makes no model calls.

A row is automated when each gated question's signal clears its threshold, and it is right when
every gated answer matches its label, scored per type as Calibrate scores it. Only rows labeled for
every gated question are scored; the rest are still routed and counted.

tune() searches for thresholds that automate the most labeled rows at a target accuracy. It raises
whichever threshold removes the largest share of wrong rows per row removed until the target holds,
then lowers each threshold again as far as the target allows. Finally it re-chooses two thresholds at a
time, exactly, while that automates more rows. For one or two questions the result is the best on the 0.01
grid; for more it is a local search, not a proof that no better combination exists. With bound="lower" a
target counts as met only when the automated rows' 95% Wilson lower bound reaches it, so a few automated
rows cannot claim a high accuracy.

With `rules` (text, see jev/rules.py), a row whose answers break a rule, or cannot be checked against one, goes
to review whatever its signals: it still counts among the rows, but no threshold automates it.
"""

from __future__ import annotations

from typing import Any, Dict, Iterable, List, Optional, Tuple

from . import calibrate, rules as rulebook
from .calibrate import STEPS, TARGETS, CalibrationError

MAX_GATES = 10
EPS = calibrate._EPS  # the same tie rule as Calibrate: a signal equal to the threshold clears it
TYPES = ("choice", "noul", "score")


def _rows(rows: Any) -> List[dict]:
    if not isinstance(rows, list):
        raise CalibrationError("rows must be a list")
    if len(rows) > calibrate.MAX_ROWS:
        raise CalibrationError("At most %d rows" % calibrate.MAX_ROWS)
    return [r for r in rows if isinstance(r, dict) and isinstance(r.get("answers"), dict)]


def _qids(qids: Any) -> List[str]:
    if not isinstance(qids, list) or not qids or not all(isinstance(q, str) and q for q in qids):
        raise CalibrationError("Choose at least one question to gate")
    if len(set(qids)) != len(qids):
        raise CalibrationError("Each question can be gated once")
    if len(qids) > MAX_GATES:
        raise CalibrationError("At most %d gated questions" % MAX_GATES)
    return qids


def _gates(gates: Any) -> Dict[str, float]:
    if not isinstance(gates, dict):
        raise CalibrationError("gates must be an object of question id to threshold")
    _qids(list(gates))
    out = {}
    for qid, t in gates.items():
        # The bounds alone reject NaN and infinities, and a JSON integer too large for a float cannot overflow them.
        if isinstance(t, bool) or not isinstance(t, (int, float)) or not 0 <= t <= 1:
            raise CalibrationError("Threshold for %r must be a number from 0 to 1" % qid)
        out[qid] = float(t)
    return out


def _types(rows: List[dict], qids: List[str]) -> Dict[str, str]:
    """Each gated question's answer type, from the rows that answered it."""
    types: Dict[str, str] = {}
    for row in rows:
        for qid in qids:
            answer = row["answers"].get(qid)
            if not isinstance(answer, dict):
                continue
            qtype = answer.get("type")
            if qtype not in TYPES:
                raise CalibrationError("Policy gates Choice, Noul, and Score answers; %r is not one" % qid)
            if types.setdefault(qid, qtype) != qtype:
                raise CalibrationError("Answers to %r come from different question types" % qid)
    missing = [q for q in qids if q not in types]
    if missing:
        raise CalibrationError("No answers for %s. Run Bulk with these questions first." % ", ".join(missing))
    return types


def _rules(text: Any, rows: List[dict]) -> List[dict]:
    """Parsed rules, checked against the answers' own options and levels."""
    parsed = rulebook.parse(text)
    if parsed:
        rulebook.check(parsed, rulebook.kinds_from_answers(rows))
    return parsed


def _prepare(rows: List[dict], qids: List[str], signal: str, rules: Any = None) -> dict:
    """Read every row once: its gating signals, the rules it breaks, and for rows labeled on every gated question,
    which answers are right."""
    if signal not in calibrate.SIGNALS:
        raise CalibrationError("signal must be one of %s" % ", ".join(calibrate.SIGNALS))
    types = _types(rows, qids)
    parsed = _rules(rules, rows)
    routed, scored, invalid = [], [], []
    unlabeled = skipped = 0
    for row in rows:
        index = row.get("index")
        labels = row.get("labels") if isinstance(row.get("labels"), dict) else {}
        signals: Dict[str, float] = {}
        right: Dict[str, bool] = {}
        shown: Dict[str, Tuple[str, Optional[str]]] = {}
        reason = None
        for qid in qids:
            answer = row["answers"].get(qid)
            try:
                predicted, gate, _ = calibrate._read(types[qid], answer, signal)
            except (KeyError, TypeError, ValueError, AttributeError):
                break  # no readable answer: this row cannot be routed
            signals[qid] = gate
            raw = labels.get(qid)
            if raw in (None, "") or reason:
                shown[qid] = (calibrate._show(types[qid], predicted), None)
                continue
            try:
                label = calibrate._label(types[qid], raw, answer)
            except (KeyError, TypeError, ValueError, AttributeError) as err:
                reason = "%s: %s" % (qid, str(err).strip("'\""))
                continue
            right[qid] = label == predicted
            shown[qid] = (calibrate._show(types[qid], predicted), calibrate._show(types[qid], label))
        if len(signals) < len(qids):
            skipped += 1
            continue
        item = {
            "index": index,
            "signals": signals,
            "key": row.get("key"),  # key: the row's input, for Holdout's folds
            "rules": rulebook.holding(parsed, row["answers"]) if parsed else [],
        }
        routed.append(item)
        if reason:
            invalid.append({"index": index, "reason": reason})
        elif len(right) < len(qids):
            unlabeled += 1
        else:
            item.update(right=right, shown=shown)
            scored.append(item)
    return {
        "types": types,
        "rules": [r["text"] for r in parsed],
        "routed": routed,
        "scored": scored,
        "invalid": invalid,
        "unlabeled": unlabeled,
        "skipped": skipped,
    }


def grades(row: dict, types: Dict[str, str], signal: str) -> Dict[str, Tuple[int, bool]]:
    """(grid level, whether the answer is right) for each question whose answer on this row is readable and whose
    label is valid. A row is scored for any set of questions that are all here, as _prepare scores it."""
    labels = row.get("labels") if isinstance(row.get("labels"), dict) else {}
    out = {}
    for qid, qtype in types.items():
        answer, raw = row["answers"].get(qid), labels.get(qid)
        if raw in (None, ""):
            continue
        try:
            predicted, gate, _ = calibrate._read(qtype, answer, signal)
            out[qid] = (_level(gate), calibrate._label(qtype, raw, answer) == predicted)
        except (KeyError, TypeError, ValueError, AttributeError):
            continue
    return out


def _clears(item: dict, gates: Dict[str, float]) -> bool:
    """Whether the gate automates this row: every signal clears its threshold and no rule holds it."""
    return not item["rules"] and all(item["signals"][q] + EPS >= t for q, t in gates.items())


def evaluate(rows: Any, gates: Any, signal: str = "confidence", rules: Any = None) -> dict:
    """rows: [{"index": int, "answers": {qid: answer}, "labels": {qid: label}}]. gates: {qid: threshold}.
    rules: text (jev/rules.py); rows whose answers break one go to review. Their answers to the rules' questions
    must be in `answers` too."""
    gates = _gates(gates)
    qids = list(gates)
    data = _prepare(_rows(rows), qids, signal, rules)
    scored = data["scored"]
    per = {
        q: {
            "qid": q,
            "type": data["types"][q],
            "threshold": gates[q],
            "correct": 0,
            "holds": 0,
            "only": 0,
            "wrong_automated": 0,
        }
        for q in qids
    }
    out_rows = []
    automated = correct = all_right = by_rules = 0
    for item in scored:
        held = [q for q in qids if item["signals"][q] + EPS < gates[q]]
        wrong = [q for q in qids if not item["right"][q]]
        auto = not held and not item["rules"]
        ok = not wrong
        by_rules += bool(item["rules"])
        all_right += ok
        for q in qids:
            per[q]["correct"] += item["right"][q]
        for q in held:
            per[q]["holds"] += 1
        if len(held) == 1 and not item["rules"]:
            per[held[0]]["only"] += 1
        if auto:
            automated += 1
            correct += ok
            for q in wrong:
                per[q]["wrong_automated"] += 1
        out_rows.append(
            {
                "index": item["index"],
                "automated": auto,
                "correct": ok,
                "held": held,
                "wrong": wrong,
                "rules": item["rules"],
                "answers": {
                    q: {"answer": item["shown"][q][0], "label": item["shown"][q][1], "signal": item["signals"][q]}
                    for q in qids
                },
            }
        )
    n = len(scored)
    low, high = calibrate.wilson(correct, automated)
    all_low, all_high = calibrate.wilson(all_right, n)
    for p in per.values():
        p["accuracy"] = p["correct"] / n if n else None
        p["accuracy_low"], p["accuracy_high"] = calibrate.wilson(p["correct"], n)
    routed_auto = sum(1 for item in data["routed"] if _clears(item, gates))
    return {
        "signal": signal,
        "gates": gates,
        "questions": [per[q] for q in qids],
        "labeled": n,
        "unlabeled": data["unlabeled"],
        "invalid": data["invalid"],
        "skipped": data["skipped"],
        "accuracy_all": all_right / n if n else None,
        "accuracy_all_low": all_low,
        "accuracy_all_high": all_high,
        "automated": automated,
        "correct": correct,
        "review": n - automated,
        "coverage": automated / n if n else 0.0,
        "accuracy": correct / automated if automated else None,
        "accuracy_low": low,
        "accuracy_high": high,
        "routed": len(data["routed"]),
        "routed_automated": routed_auto,
        "rules": data["rules"],
        "held_by_rules": by_rules,
        "routed_held_by_rules": sum(1 for item in data["routed"] if item["rules"]),
        "rows": out_rows,
    }


def _level(signal: float) -> int:
    """The highest grid step this signal clears: threshold i / STEPS admits it when signal + EPS >= i / STEPS."""
    return min(STEPS, int((signal + EPS) * STEPS))


def _greedy(levels: List[List[int]], right: List[bool], k: int) -> List[Tuple[List[int], int, int]]:
    """Raise thresholds one move at a time. Each move picks, over every question and every higher step, the
    one that drops the largest share of wrong rows per row dropped. Returns each state: (steps, automated, correct)."""
    steps = [0] * k
    alive = list(range(len(levels)))
    correct = sum(right)
    # How many of the rows still automated, and how many of their wrong ones, sit at each level of each question.
    total = [[0] * (STEPS + 1) for _ in range(k)]
    wrong = [[0] * (STEPS + 1) for _ in range(k)]
    for row, ok in zip(levels, right):
        for q, lv in enumerate(row):
            total[q][lv] += 1
            wrong[q][lv] += not ok
    path = [(steps[:], len(alive), correct)]
    while alive:
        best = None  # (share wrong, wrong dropped, -step, -question) -> larger is better
        for q in range(k):
            dropped = dropped_wrong = 0
            for s in range(steps[q] + 1, STEPS + 1):
                if not total[q][s - 1]:
                    continue
                dropped += total[q][s - 1]
                dropped_wrong += wrong[q][s - 1]
                key = (dropped_wrong / dropped, dropped_wrong, -s, -q)
                if best is None or key > best[0]:
                    best = (key, q, s)
        if best is None:
            break  # every remaining row sits at the top step of every question; nothing more can be dropped
        _, q, s = best
        steps[q] = s
        kept = []
        for i in alive:
            if levels[i][q] >= s:
                kept.append(i)
                continue
            correct -= right[i]
            for o, lv in enumerate(levels[i]):
                total[o][lv] -= 1
                wrong[o][lv] -= not right[i]
        alive = kept
        path.append((steps[:], len(alive), correct))
    return path


def _bits(flags: Iterable[Any]) -> int:
    """The true flags as the set bits of one whole number, so rows can be combined with & and counted with bit_count."""
    out = 0
    for i, flag in enumerate(flags):
        if flag:
            out |= 1 << i
    return out


def cuts(column: List[int]) -> List[int]:
    """The grid steps worth trying for one question, lowest first: 0, and each step just above a row's level. Any
    other step admits the same rows as the next one below it, which a search prefers."""
    return sorted({0} | {lv + 1 for lv in column if lv < STEPS})


class Grid:
    """Scored rows as bits: at[q][s] holds the rows question q admits at step s, and cuts[q] the steps worth trying."""

    def __init__(self, levels: List[List[int]]):
        self.every = (1 << len(levels)) - 1
        self.columns = [list(column) for column in zip(*levels)]
        self.cuts = [cuts(column) for column in self.columns]
        self.at = []
        for column in self.columns:
            rows = [0] * (STEPS + 1)
            for i, lv in enumerate(column):
                rows[lv] |= 1 << i
            for s in range(STEPS - 1, -1, -1):
                rows[s] |= rows[s + 1]
            self.at.append(rows)

    def admits(self, steps: List[int], skip: Tuple[int, ...] = ()) -> int:
        """The rows that clear every threshold, those of the questions in `skip` aside."""
        rows = self.every
        for q, s in enumerate(steps):
            if q not in skip:
                rows &= self.at[q][s]
        return rows


def _reach(n: int, target: float, bound: str) -> List[int]:
    """For 0 to n automated rows, how many must be right to reach the target: calibrate.meets(good, auto) holds
    exactly when good >= need[auto]. When even all of them right would not do, it is one more than there are.
    One more automated row never needs fewer right, so each count starts from the one before."""
    need = [1]
    good = 0
    for auto in range(1, n + 1):
        while good <= auto and not calibrate.meets(good, auto, target, bound):
            good += 1
        need.append(good)
    return need


def _relax(grid: Grid, right: int, need: List[int], steps: List[int]) -> List[int]:
    """Lower each threshold as far as the target allows, given the others, until no threshold moves."""
    steps = steps[:]
    moved = True
    while moved:
        moved = False
        for q, s in enumerate(steps):
            others = grid.admits(steps, (q,))
            for lower in grid.cuts[q]:
                if lower >= s:
                    break
                rows = others & grid.at[q][lower]
                if (rows & right).bit_count() >= need[rows.bit_count()]:
                    steps[q] = lower
                    moved = True
                    break
    return steps


def _pairs(grid: Grid, right: int, need: List[int], steps: List[int]) -> Optional[List[int]]:
    """Re-choose two thresholds at a time, exactly, with the others held, and keep any change that automates more
    rows at the target. Repeat until no pair improves. `steps` need not reach the target; None if nothing does.

    Relaxing lowers one threshold at a time, so it cannot reach a better state that needs one threshold higher
    and another lower. For one or two questions this search is exhaustive over the 0.01 grid."""
    floor = next((auto for auto, good in enumerate(need) if good <= auto), None)
    if floor is None:
        return None  # not even every row, all right, would reach the target

    def lowest(rows: int, q: int, least: int) -> Optional[Tuple[int, int]]:
        """(rows automated, step) at question q's lowest step that reaches the target, if that automates at least
        `least` of these rows."""
        for s in grid.cuts[q]:
            auto = rows & grid.at[q][s]
            count, good = auto.bit_count(), (auto & right).bit_count()
            if count < least or good < need[least]:
                return None  # higher steps automate fewer rows and fewer right ones, and more rows never need fewer
            if good >= need[count]:
                return count, s
        return None

    k = len(steps)
    current = steps[:]
    alive = grid.admits(current)
    best_n = alive.bit_count()
    if (alive & right).bit_count() < need[best_n]:
        best_n = 0
    # Only a step at some row's level adds rows as a threshold comes down.
    tops = [sorted(set(column), reverse=True) for column in grid.columns]
    improved = True
    while improved:
        improved = False
        for q in range(k):
            for r in range(q, k):
                held = grid.admits(current, (q, r))
                found = None
                if r == q:  # one question: every threshold, the others held
                    hit = lowest(held, q, max(best_n + 1, floor))
                    if hit:
                        best_n, s = hit
                        found = (s, s)
                else:  # two questions: lower q's threshold one step at a time, and take r's best for each
                    for sq in tops[q]:
                        hit = lowest(held & grid.at[q][sq], r, max(best_n + 1, floor))
                        if hit:
                            best_n, sr = hit
                            found = (sq, sr)
                if found:
                    current[q], current[r] = found
                    improved = True
            if improved:
                break
    return current if best_n else None


def search(
    levels: List[List[int]], right: List[bool], bound: str = "estimate", targets: Tuple[float, ...] = TARGETS
) -> List[Optional[List[int]]]:
    """For each target accuracy (TARGETS unless given), the grid steps (threshold * STEPS per question) that automate the most rows the
    search finds, or None when no thresholds reach the target. levels[i][q] is _level() of row i's signal on
    question q; right[i] says whether every gated answer on row i is right."""
    if not levels:
        return [None] * len(targets)
    k = len(levels[0])
    path = _greedy(levels, right, k)
    grid, hits = Grid(levels), _bits(right)
    out: List[Optional[List[int]]] = []
    for target in targets:
        need = _reach(len(levels), target, bound)
        # Relax every state on the path that reaches the target, not only the first: a later move can drop the
        # rows an earlier one was raised for, and relaxing then gives the earlier threshold back.
        best = None
        for steps, auto, good in path:
            if good < need[auto]:
                continue
            steps = _relax(grid, hits, need, steps)
            auto = grid.admits(steps).bit_count()
            if best is None or auto > best[1]:
                best = (steps, auto)
        # The greedy path can jump past the region a target needs, especially a lower-bound target, which needs
        # many rows. Re-choosing pairs of thresholds exactly recovers it, starting from the best found.
        out.append(_pairs(grid, hits, need, best[0] if best else [0] * k))
    return out


def admitted(levels: List[List[int]], steps: List[int]) -> List[int]:
    """Indices of the rows that clear every threshold."""
    return [i for i, lv in enumerate(levels) if all(v >= s for v, s in zip(lv, steps))]


def prepared(
    rows: Any, qids: Any, signal: str, rules: Any = None
) -> Tuple[List[str], dict, List[List[int]], List[bool]]:
    """(question ids, _prepare's result, grid levels per scored row, whether every gated answer is right).

    With rules, scored rows a rule holds are moved from data["scored"] to data["held"]: no threshold can automate
    them, so the searches leave them out, but every share and cost still counts them among the labeled rows."""
    qids = _qids(qids)
    data = _prepare(_rows(rows), qids, signal, rules)
    data["held"] = [item for item in data["scored"] if item["rules"]]
    data["scored"] = [item for item in data["scored"] if not item["rules"]]
    levels = [[_level(item["signals"][q]) for q in qids] for item in data["scored"]]
    right = [all(item["right"].values()) for item in data["scored"]]
    return qids, data, levels, right


def tune(rows: Any, qids: Any, signal: str = "confidence", bound: str = "estimate", rules: Any = None) -> dict:
    """For each target accuracy, thresholds on `qids` that automate the most labeled rows the search finds.
    bound: what must reach the target, the automated rows' measured accuracy or its 95% lower bound."""
    calibrate.check_bound(bound)
    qids, data, levels, right = prepared(rows, qids, signal, rules)
    n = len(levels) + len(data["held"])  # rows a rule holds count, though no threshold automates them
    out = []
    path = None
    for target, steps in zip(TARGETS, search(levels, right, bound)):
        if steps is None:
            entry = {
                "target": target,
                "gates": None,
                "automated": 0,
                "coverage": 0.0,
                "accuracy": None,
                "low": None,
                "high": None,
                "needed": calibrate.rows_needed(target),
                "plan": None,
            }
            if bound == "lower" and levels:
                # How many more labeled rows would show it, for the thresholds along the greedy search's path.
                path = path or _greedy(levels, right, len(qids))
                found = calibrate.plan([(auto, good) for _, auto, good in path], n, target)
                if found:
                    found["gates"] = {q: path[found["index"]][0][j] / STEPS for j, q in enumerate(qids)}
                    del found["index"]
                    entry["plan"] = found
            out.append(entry)
            continue
        auto = admitted(levels, steps)
        good = sum(right[i] for i in auto)
        low, high = calibrate.wilson(good, len(auto))
        out.append(
            {
                "target": target,
                "gates": {q: steps[j] / STEPS for j, q in enumerate(qids)},
                "automated": len(auto),
                "coverage": len(auto) / n,
                "accuracy": good / len(auto),
                "low": low,
                "high": high,
                "needed": calibrate.rows_needed(target),
                "plan": None,
            }
        )
    return {"signal": signal, "bound": bound, "labeled": n, "targets": out}
