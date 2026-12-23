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

from bisect import bisect_left, bisect_right
from functools import lru_cache
from itertools import accumulate
from math import inf
from operator import or_, truediv
from typing import Any, Dict, Iterable, Iterator, List, Optional, Tuple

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
    asked = [(qid, types[qid], ("no", "yes").__getitem__ if types[qid] == "noul" else str) for qid in qids]
    routed, scored, invalid = [], [], []
    unlabeled = skipped = 0
    for at, row in enumerate(rows):
        index = row.get("index")
        labels = row.get("labels") if isinstance(row.get("labels"), dict) else {}
        signals: Dict[str, float] = {}
        right: Dict[str, bool] = {}
        shown: Dict[str, Tuple[str, Optional[str]]] = {}
        reason = None
        for qid, qtype, show in asked:  # show: calibrate._show for this type
            answer = row["answers"].get(qid)
            try:
                predicted, gate, _, probs = calibrate._reading(qtype, answer, signal)
            except (KeyError, TypeError, ValueError, AttributeError):
                break  # no readable answer: this row cannot be routed
            signals[qid] = gate
            raw = labels.get(qid)
            if raw in (None, "") or reason:
                shown[qid] = (show(predicted), None)
                continue
            try:
                label = calibrate._label(qtype, raw, answer, probs)
            except (KeyError, TypeError, ValueError, AttributeError) as err:
                reason = "%s: %s" % (qid, str(err).strip("'\""))
                shown[qid] = (show(predicted), None)
                continue
            right[qid] = label == predicted
            shown[qid] = (show(predicted), show(label))
        if len(signals) < len(qids):
            skipped += 1
            continue
        item = {
            "index": index,
            "at": at,
            "signals": signals,
            "shown": shown,
            "row": row.get("row"),  # the row's input, or a key naming it, for Holdout's folds
            "key": row.get("key"),
            "rules": rulebook.holding(parsed, row["answers"]) if parsed else [],
        }
        routed.append(item)
        if reason:
            invalid.append({"index": index, "reason": reason})
        elif len(right) < len(qids):
            unlabeled += 1
        else:
            item["right"] = right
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
            predicted, gate, _, probs = calibrate._reading(qtype, answer, signal)
            out[qid] = (_level(gate), calibrate._label(qtype, raw, answer, probs) == predicted)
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
    return report(read(rows, gates, signal, rules), gates, signal)


def read(rows: Any, gates: Dict[str, float], signal: str, rules: Any = None) -> dict:
    """What evaluate() reads from the rows, which report() scores at any thresholds on the same questions."""
    return _prepare(_rows(rows), list(_gates(gates)), signal, rules)


def report(data: dict, gates: Dict[str, float], signal: str) -> dict:
    """evaluate() on what read() gave."""
    qids = list(gates)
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


def bits(flags: Iterable[Any]) -> int:
    """The true flags as the set bits of one whole number, so rows can be combined with & and counted with bit_count."""
    out = 0
    for i, flag in enumerate(flags):
        if flag:
            out |= 1 << i
    return out


def members(rows: int) -> Iterator[int]:
    """The index of each row in a set held as bits, lowest first."""
    while rows:
        low = rows & -rows
        yield low.bit_length() - 1
        rows ^= low


class Column:
    """One question's grid level on every row, with sets of rows held as bits. A row whose level is None is in no set.

    Only some steps are worth trying: 0, and each step just above a row's level (`cuts`, lowest first). Any other step
    admits the same rows as the next cut below it, which a search prefers. admits[j] holds the rows cuts[j] admits and
    tops[j] the highest step that admits the same ones. An empty set ends `admits`, so a scan for fewer rows ends too."""

    def __init__(self, levels: List[Optional[int]]):
        here = [0] * (STEPS + 1)  # the rows at each level
        bit = 1
        for level in levels:
            if level is not None:
                here[level] |= bit
            bit <<= 1
        self.at = list(accumulate(reversed(here), or_))[::-1]  # the rows each step admits
        dropped = [level for level in range(STEPS) if here[level]]  # no step drops the rows at the top level
        self.cuts = [0] + [level + 1 for level in dropped]
        self.tops = dropped + [STEPS]
        self.seats = [here[level] for level in self.tops]
        self.admits = [self.at[step] for step in self.cuts]
        self.under = [self.at[0] ^ rows for rows in self.admits]  # the rows below each of tops
        self.admits.append(0)
        seat = {level: j for j, level in enumerate(self.tops)}
        self.place = [seat.get(level, 0) for level in levels]  # each row's position in tops


class Grid:
    """The rows a search scores, as bits, and a column per question.

    Searches over parts of the same rows (a fold's complement, a gate without one of its questions) share columns. A
    cut just above a level that none of a part's rows has admits the same ones as the cut before it, which is tried
    first, so each search finds what it would on columns of its own."""

    def __init__(self, columns: List[Column], every: int, size: int, paths: Optional[dict] = None):
        self.columns, self.every, self.size = columns, every, size
        self.paths = {} if paths is None else paths  # greedy()'s for these questions, by its rows and right ones

    def part(self, rows: int) -> Grid:
        """The same questions on only these of the rows."""
        return Grid(self.columns, self.every & rows, self.size, self.paths)

    def admits(self, steps: List[int]) -> int:
        """The rows that clear every threshold."""
        rows = self.every
        for column, step in zip(self.columns, steps):
            rows &= column.at[step]
        return rows

    def after(self, steps: List[int]) -> List[int]:
        """For each question, the rows that it and every later question admit; then all the rows."""
        out = [self.every]
        for column, step in zip(reversed(self.columns), reversed(steps)):
            out.append(out[-1] & column.at[step])
        return out[::-1]


def gridded(levels: List[List[Optional[int]]]) -> Grid:
    """levels[i][q]: row i's level on question q, as _level() gives it."""
    return Grid([Column(list(column)) for column in zip(*levels)], (1 << len(levels)) - 1, len(levels))


def greedy(grid: Grid, right: int) -> List[Tuple[List[int], int, int]]:
    """Raise thresholds one move at a time. Each move picks, over every question and every higher step, the one that
    drops the largest share of wrong rows per row dropped; then the most wrong rows, the lowest step and the first
    question. Returns each state: (steps, automated, correct)."""
    key = grid.every, grid.every & right
    if key not in grid.paths:
        grid.paths[key] = _greedy(grid, right)
    return grid.paths[key]


def _greedy(grid: Grid, right: int) -> List[Tuple[List[int], int, int]]:
    columns, places = grid.columns, [column.place for column in grid.columns]
    k = len(columns)
    steps = [0] * k
    good, bad = grid.every & right, grid.every & ~right
    path = [(steps[:], grid.every.bit_count(), good.bit_count())]
    # How many of the right rows left, and of the wrong ones, sit at each level of each question.
    rights = [[(seat & good).bit_count() for seat in column.seats] for column in columns]
    wrongs = [[(seat & bad).bit_count() for seat in column.seats] for column in columns]
    first = [0] * k  # where each question's lowest level that still holds a right row is
    most = [inf] * k  # no move on this question drops more than this many wrong rows per right one
    while good or bad:
        best = None  # (wrong per right row dropped, wrong dropped, -step, -question) -> larger is better
        for q, column in enumerate(columns):
            top = len(column.tops) - 1
            while first[q] < top and not rights[q][first[q]]:
                first[q] += 1
            # Every row below the first right one is wrong: the best a move can do is to drop all of those.
            dropped = (bad & column.under[first[q]]).bit_count()
            if dropped and (best is None or dropped >= best[1]):
                j = first[q] - 1
                while not wrongs[q][j]:
                    j -= 1
                best = max(best or (0,), (inf, dropped, -column.cuts[j + 1], -q))
        if best is None:
            # Largest bound first: once a move beats the next bound, no other question has a better one.
            for q in sorted(range(k), key=most.__getitem__, reverse=True):
                if best and most[q] * (1 + 1e-9) < best[0]:
                    break
                start, top = first[q], len(columns[q].tops) - 1
                if start == top:
                    continue  # its rows all sit at the top step
                dropped = list(accumulate(wrongs[q][start:top]))
                shares = list(map(truediv, dropped, accumulate(rights[q][start:top])))
                most[q] = share = max(shares)
                # The last step with this share drops the most wrong rows, and the first to drop that many is lowest.
                count = dropped[top - start - 1 - shares[::-1].index(share)]
                move = (share, count, -columns[q].cuts[start + dropped.index(count) + 1], -q)
                best = max(best or move, move)
        if best is None:
            break  # every remaining row sits at the top step of every question; nothing more can be dropped
        q, step = -best[3], -best[2]
        steps[q] = step
        gone = ~columns[q].at[step]
        for i in members(bad & gone):
            for counts, place in zip(wrongs, places):
                counts[place[i]] -= 1
        bad &= ~gone
        for i in members(good & gone):
            for o, place in enumerate(places):
                j = place[i]
                rights[o][j] -= 1
                if j < len(rights[o]) - 1:
                    # Each move that drops this row drops at least `rank` right ones, and now one fewer.
                    rank = (good & columns[o].under[j + 1]).bit_count()
                    most[o] = most[o] * rank / (rank - 1) if rank > 1 else inf
            good ^= 1 << i
        path.append((steps[:], (good | bad).bit_count(), good.bit_count()))
    return path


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


@lru_cache(maxsize=64)  # every fold, variant and slider move asks for the same few
def _limits(n: int, target: float, bound: str) -> Optional[Tuple[List[int], int, int]]:
    """_reach() the other way round, for a search over up to n rows: (for each count of right rows, the most
    automated rows that still reach the target with them; the fewest automated rows that can reach it; how many of
    those must be right). None when not even n rows, all right, would reach it."""
    need = _reach(n, target, bound)
    floor = next((auto for auto, good in enumerate(need) if good <= auto), None)
    if floor is None:
        return None
    most = [bisect_right(need, good, 1) - 1 for good in range(n + 1)]
    return most, floor, need[floor]


def lowest(rows: int, admits: List[int], right: int, most: List[int], least: int) -> Optional[Tuple[int, int]]:
    """(rows automated, position of the cut) at a question's lowest cut that automates at most as many of these rows as
    its right ones allow. None when a cut that does so cannot automate `least` rows, whatever wrong rows are added.

    Raising a threshold only loses right rows, so no cut that automates over most[good] of them can reach the target:
    the next to look at is the first that does not, and it does reach it unless it lost right rows on the way."""
    good = (rows & right).bit_count()
    j = 0
    while (limit := most[good]) >= least:
        while (count := (rows & admits[j]).bit_count()) > limit:
            j += 1
        kept = (rows & admits[j] & right).bit_count()
        if kept == good:
            return count, j
        good = kept
    return None


def highest(rows: int, admits: List[int], enough: int) -> int:
    """The position of the highest cut that keeps at least `enough` of these rows, when all of them are that many."""
    return bisect_right(admits, -enough, 0, len(admits) - 1, key=lambda seat: -(rows & seat).bit_count()) - 1


def fitting(
    held: int, one: List[int], two: List[int], right: int, most: List[int], least: int
) -> Iterator[Tuple[int, int, int]]:
    """Each cut on one question that a cut on another can bring to the target with at least `least` of the rows held:
    (its position, rows automated, position of the lowest such cut on the other), the highest first. one, two: the
    rows each question's cuts admit, as Column.admits.

    Counts rule most of them out. With fewer right rows than `enough`, `least` rows cannot reach the target. Up to
    the highest cut that keeps enough, a lower one only adds wrong rows, and losing right rows never allows more of
    them. So when that cut leaves more than all the right rows would allow, no cut will do."""
    hits = held & right
    good, enough = hits.bit_count(), bisect_left(most, least)
    if good < enough:
        return
    first, second = highest(hits, one, enough), highest(hits, two, enough)
    if ((held ^ hits) & one[first] & two[second]).bit_count() > most[good] - good:
        return
    top, spent, last = 0, -1, None
    for j in range(first, -1, -1):
        rows = held & one[j]
        if rows != last:
            last, found = rows, None
            hits = rows & right
            good = hits.bit_count()
            if good == spent:
                continue  # a cut that failed, and more wrong rows
            while top < second and (hits & two[top + 1]).bit_count() >= enough:
                top += 1  # with more rows, never back down
            if ((rows ^ hits) & two[top]).bit_count() <= most[good] - good:
                found = lowest(rows, two, right, most, least)
            if found is None or found[1] == len(two) - 1:  # past the last cut, which automates no rows
                spent, found = good, None
        if found and found[0] >= least:
            yield j, *found


def _relax(grid: Grid, right: int, most: List[int], steps: List[int], seen: set) -> Optional[Tuple[List[int], int]]:
    """Lower each threshold as far as the target allows, given the others, until no threshold moves. Returns the
    thresholds and how many rows they automate, or None when an earlier call has been at the same ones, in `seen`,
    and so ended at the same place."""
    steps = steps[:]
    while tuple(steps) not in seen:
        seen.add(tuple(steps))
        before, after = grid.every, grid.after(steps)
        moved = False
        for q, column in enumerate(grid.columns):
            found = lowest(before & after[q + 1], column.admits, right, most, 1)
            if found and column.cuts[found[1]] < steps[q]:
                steps[q] = column.cuts[found[1]]
                moved = True
            before &= column.at[steps[q]]
        if not moved:
            return steps, before.bit_count()
    return None


def _pair(
    held: int, one: Column, two: Column, right: int, most: List[int], least: int
) -> Optional[Tuple[int, int, int]]:
    """The most of these rows that thresholds on two questions automate at the target, when that is at least `least`:
    (rows, step on the first, step on the second). Of equals, the highest step on the first."""
    best = None
    for j, count, at in fitting(held, one.admits, two.admits, right, most, least):
        if best is None or count > best[0]:
            best = count, one.tops[j], two.cuts[at]
    return best


def _pairs(grid: Grid, right: int, most: List[int], floor: int, steps: List[int], best_n: int) -> Optional[List[int]]:
    """Re-choose two thresholds at a time, exactly, with the others held, and keep any change that automates more
    rows at the target than `best_n`, the rows `steps` automates (0 when it misses the target). Repeat until no pair
    improves; None if nothing reaches the target.

    Relaxing lowers one threshold at a time, so it cannot reach a better state that needs one threshold higher
    and another lower. For one or two questions this search is exhaustive over the 0.01 grid."""
    current = steps[:]
    tried: Dict[Tuple[int, int], int] = {}  # the rows held when a pair was last re-chosen: it did its best with them
    improved = True
    while improved:
        improved = False
        before, after = grid.every, grid.after(current)
        for q, column in enumerate(grid.columns):
            found = lowest(before & after[q + 1], column.admits, right, most, max(best_n + 1, floor))
            if found and found[0] > best_n:
                best_n, current[q] = found[0], column.cuts[found[1]]
                improved = True
            between = before
            for r in range(q + 1, len(current)):
                held = between & after[r + 1]
                if tried.get((q, r)) != held:
                    tried[q, r] = held
                    pair = _pair(held, column, grid.columns[r], right, most, max(best_n + 1, floor))
                    if pair:
                        best_n, current[q], current[r] = pair
                        improved = True
                between &= grid.columns[r].at[current[r]]
            if improved:
                break
            before &= column.at[current[q]]
    return current if best_n else None


def tuned(grid: Grid, right: int, bound: str, targets: Tuple[float, ...]) -> List[Optional[List[int]]]:
    """search() over a grid's rows. right: the rows whose every gated answer is right, as bits."""
    limits = [_limits(grid.size, target, bound) for target in targets]
    hits = (grid.every & right).bit_count()
    out: List[Optional[List[int]]] = []
    for limit in limits:
        if limit is None or hits < limit[2] or not grid.every:
            out.append(None)
            continue
        most, floor, _ = limit
        # Relax every state on the path that reaches the target, not only the first: a later move can drop the
        # rows an earlier one was raised for, and relaxing then gives the earlier threshold back.
        best: Tuple[List[int], int] = ([0] * len(grid.columns), 0)
        seen: set = set()
        for steps, auto, good in greedy(grid, right):
            if 0 < auto <= most[good]:
                relaxed = _relax(grid, right, most, steps, seen)
                if relaxed and relaxed[1] > best[1]:
                    best = relaxed
        # The greedy path can jump past the region a target needs, especially a lower-bound target, which needs
        # many rows. Re-choosing pairs of thresholds exactly recovers it, starting from the best found.
        out.append(_pairs(grid, right, most, floor, *best))
    return out


def search(
    levels: List[List[int]], right: List[bool], bound: str = "estimate", targets: Tuple[float, ...] = TARGETS
) -> List[Optional[List[int]]]:
    """For each target accuracy (TARGETS unless given), the grid steps (threshold * STEPS per question) that automate
    the most rows the search finds, or None when no thresholds reach the target. levels[i][q] is _level() of row i's signal on
    question q; right[i] says whether every gated answer on row i is right."""
    return tuned(gridded(levels), bits(right), bound, targets) if levels else [None] * len(targets)


def prepared(
    rows: Any, qids: Any, signal: str, rules: Any = None
) -> Tuple[List[str], dict, List[List[int]], List[bool]]:
    """(question ids, _prepare's result, grid levels per scored row, whether every gated answer is right).

    With rules, scored rows a rule holds are moved from data["scored"] to data["held"]: no threshold can automate
    them, so the searches leave them out, but every share and cost still counts them among the labeled rows."""
    qids = _qids(qids)
    return (qids, *searchable(_prepare(_rows(rows), qids, signal, rules)))


def searchable(data: dict) -> Tuple[dict, List[List[int]], List[bool]]:
    """What prepared() gives for rows already read (_prepare's result), which it leaves as they are."""
    free = [item for item in data["scored"] if not item["rules"]]
    levels = [[_level(signal) for signal in item["signals"].values()] for item in free]
    right = [all(item["right"].values()) for item in free]
    return dict(data, scored=free, held=[item for item in data["scored"] if item["rules"]]), levels, right


def tune(rows: Any, qids: Any, signal: str = "confidence", bound: str = "estimate", rules: Any = None) -> dict:
    """For each target accuracy, thresholds on `qids` that automate the most labeled rows the search finds.
    bound: what must reach the target, the automated rows' measured accuracy or its 95% lower bound."""
    calibrate.check_bound(bound)
    qids, data, levels, right = prepared(rows, qids, signal, rules)
    n = len(levels) + len(data["held"])  # rows a rule holds count, though no threshold automates them
    grid, hits = gridded(levels), bits(right)
    out = []
    for target, steps in zip(TARGETS, tuned(grid, hits, bound, TARGETS)):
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
                path = greedy(grid, hits)
                found = calibrate.plan([(auto, good) for _, auto, good in path], n, target)
                if found:
                    found["gates"] = {q: path[found["index"]][0][j] / STEPS for j, q in enumerate(qids)}
                    del found["index"]
                    entry["plan"] = found
            out.append(entry)
            continue
        rows_admitted = grid.admits(steps)
        auto, good = rows_admitted.bit_count(), (rows_admitted & hits).bit_count()
        low, high = calibrate.wilson(good, auto)
        out.append(
            {
                "target": target,
                "gates": {q: steps[j] / STEPS for j, q in enumerate(qids)},
                "automated": auto,
                "coverage": auto / n,
                "accuracy": good / auto,
                "low": low,
                "high": high,
                "needed": calibrate.rows_needed(target),
                "plan": None,
            }
        )
    return {"signal": signal, "bound": bound, "labeled": n, "targets": out}
