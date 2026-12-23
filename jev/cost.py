"""Cost: choose thresholds by what a mistake costs, not by an accuracy target.

Calibrate's shortcuts and Policy's Tune choose thresholds that reach 90%, 95%, or 99% accuracy. An application
usually weighs two prices instead: a person reviewing an item, and the code acting on a wrong answer. A gate that
automates more rows saves reviews and risks mistakes; the threshold worth using is the one with the lowest total.
This module prices each labeled row over answers Bulk already returned, so it makes no model calls.

Every labeled row costs `review` when the gate sends it to a person. An automated row costs nothing when every gated
answer is right, and its mistake's price when one is wrong: `error` by default, or the price set for that question,
label, and answer in `mistakes` (billing mislabeled as shipping may cost more than the reverse). A row with several
wrong answers costs its most expensive mistake. Automating a row pays when it is right more often than
1 - review / error, the break-even accuracy.

The search maximizes the reviews saved minus the mistakes made over the automated rows, on Calibrate's 0.01 grid. It
re-chooses one or two thresholds at a time, exactly, while that lowers the cost, so for one or two gated questions
it finds the cheapest thresholds; for more it is a local search. Ties go to automating more rows, then to lower
thresholds. When every threshold costs more than reviewing every row, the result is to review every row.
"""

from __future__ import annotations

from itertools import accumulate
from typing import Any, Iterable, List, Optional, Tuple

from . import calibrate, policy
from .calibrate import STEPS, CalibrationError

MAX_COST = 1_000_000
MAX_MISTAKES = 100
PER = 1000  # costs are reported per this many rows
_ROUND = 9  # float sums of prices compare equal after rounding to this many places


def _price(value: Any, what: str) -> float:
    # The bounds alone reject NaN and infinities, and a JSON integer too large for a float cannot overflow them.
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 <= value <= MAX_COST:
        raise CalibrationError("%s must be a number from 0 to %s" % (what, "{:,}".format(MAX_COST)))
    return float(value)


def _text(value: Any, what: str) -> str:
    if not isinstance(value, str) or not value:
        raise CalibrationError("Each mistake needs a %s" % what)
    return value


def parse(costs: Any) -> dict:
    """{"review": float, "error": float, "mistakes": {(question, label, answer): float}} from the request's costs."""
    if not isinstance(costs, dict):
        raise CalibrationError("costs must be an object with review and error prices")
    out = {
        "review": _price(costs.get("review"), "The review cost"),
        "error": _price(costs.get("error"), "The cost of a wrong automated answer"),
        "mistakes": {},
    }
    raw = costs.get("mistakes") or []
    if not isinstance(raw, list):
        raise CalibrationError("mistakes must be a list")
    if len(raw) > MAX_MISTAKES:
        raise CalibrationError("At most %d priced mistakes" % MAX_MISTAKES)
    for m in raw:
        if not isinstance(m, dict):
            raise CalibrationError("Each mistake must be an object with question, label, answer, and cost")
        key = (_text(m.get("question"), "question"), _text(m.get("label"), "label"), _text(m.get("answer"), "answer"))
        if key[1] == key[2]:
            raise CalibrationError("A mistake's answer must differ from its label")
        if key in out["mistakes"]:
            raise CalibrationError("%s: label %s answered %s is priced twice" % key)
        out["mistakes"][key] = _price(m.get("cost"), "A mistake's cost")
    return out


def break_even(review: float, error: float) -> Optional[float]:
    """The accuracy above which automating a row costs less than reviewing it, or None when mistakes are free."""
    return max(0.0, 1 - review / error) if error else None


def row_costs(scored: List[dict], qids: List[str], prices: dict) -> List[float]:
    """What automating each scored row costs: nothing when every gated answer is right, else its priciest mistake."""
    out = []
    for item in scored:
        wrong = [q for q in qids if not item["right"][q]]
        # shown[q] is (answer, label), both as Calibrate shows them: an option key, "yes"/"no", or a level number.
        out.append(
            max(
                (prices["mistakes"].get((q, item["shown"][q][1], item["shown"][q][0]), prices["error"]) for q in wrong),
                default=0.0,
            )
        )
    return out


def _whole(value: List[float]) -> Tuple[List[int], int]:
    """Prices as whole numbers of 1 / unit, so that sums are exact whatever order they are added in. Floats divide
    by powers of two, so the largest divisor is a multiple of the others."""
    ratios = [v.as_integer_ratio() for v in value]
    unit = max((d for _, d in ratios), default=1)
    return [v * (unit // d) for v, d in ratios], unit


def cheapest(grid: policy.Grid, worth: List[int], unit: int) -> Optional[List[int]]:
    """Grid steps that maximize the summed worth of the rows they admit, or None when no rows are worth automating.
    worth[i] / unit is the review cost that row i saves minus what automating it costs."""
    if not grid.every:
        return None
    columns = grid.columns
    paying = policy.bits(w >= 0 for w in worth)

    def price(total: int) -> float:
        return round(total / unit, _ROUND)

    def improve(groups: Iterable[Tuple[int, int]], r: int, rest: int) -> Optional[tuple]:
        """The best (key, exact total, step, r's step) that beats `best`, or None. Each group is another question's
        step and the rows it admits that the groups before it do not; `rest` is the sum of the steps held."""
        found, bar = None, best
        steps, place = columns[r].cuts[::-1], columns[r].place  # highest first: running totals give what each admits
        last = len(steps) - 1
        val, cnt = [0] * len(steps), [0] * len(steps)
        most = 0  # no step's total is higher: the highest there was, plus the rows added since that pay to automate
        for step, rows in groups:
            for i in policy.members(rows):
                val[last - place[i]] += worth[i]
                cnt[last - place[i]] += 1
                most += max(0, worth[i])
            if price(most) < bar[0]:
                continue
            sums = list(accumulate(val))
            most = max(sums)
            top = price(most)
            if top < bar[0]:
                continue
            # Of the steps worth the most, the lowest automates the most rows and is the lowest threshold.
            b = next(b for b in range(last, -1, -1) if price(sums[b]) == top)
            here = (top, sum(cnt[: b + 1]), -(rest + step + steps[b]))
            if here > bar:
                bar = here
                found = (here, sums[b], step, steps[b])
        return found

    # Start from the best state on the greedy path.
    path = policy.greedy(grid, paying)
    rows, total = grid.every, sum(worth[i] for i in policy.members(grid.every))
    states = []
    for steps, auto, _ in path:
        kept = grid.admits(steps)
        total -= sum(worth[i] for i in policy.members(rows ^ kept))
        rows = kept
        states.append(((price(total), auto, -sum(steps)), total))
    best, total = first = max(states, key=lambda state: state[0])
    current = path[states.index(first)][0][:]

    # Few pairs of thresholds can beat the best, and counting rows rules most of them out without adding up what the
    # rows are worth. No row is worth over `gain`, and one that costs anything costs at least `loss`, so n rows of
    # which g pay are worth at most g * gain - (n - g) * loss. For g rows that pay, that caps the n that could match a
    # total, and policy.lowest() finds whether any cut keeps under such caps.
    gain, loss = max(0, *worth), min((-w for w in worth if w < 0), default=0)
    hits = (grid.every & paying).bit_count()

    def caps(least: int) -> List[int]:
        """For each count of rows that pay, the most rows that with them could be worth `least` in all; 0 if none."""
        spare = [good * gain - least for good in range(hits + 1)]
        return [0 if s < 0 else good + s // loss if loss else grid.size for good, s in enumerate(spare)]

    def promising(held: int, one: policy.Column, two: policy.Column, pair: int) -> bool:
        """Whether cuts on two questions might beat `best` on the rows held: by the total, or at the same price by
        automating more rows, or as many with the two steps adding up to less than `pair`."""
        if any(policy.fitting(held, one.admits, two.admits, paying, better, 1)):
            return True
        return any(
            (count, pair - one.cuts[j]) > (best[1], two.cuts[at])
            for j, count, at in policy.fitting(held, one.admits, two.admits, paying, equal, best[1])
        )

    still = policy.Column([STEPS] * grid.size)  # a question with one cut, which admits every row
    changes = 1
    tried = {}  # `changes` when a pair was last re-chosen: until another pair moves, it is at its best
    counted = 0  # `changes` when the caps were
    improved = True
    while improved:
        improved = False
        for q, one in enumerate(columns):
            before, after = grid.every, grid.after(current)
            for column, step in zip(columns[:q], current):
                before &= column.at[step]
            for r in range(q, len(columns)):
                if r > q + 1:
                    before &= columns[r - 1].at[current[r - 1]]
                held = before & after[r + 1]
                if tried.get((q, r)) == changes:
                    continue
                if counted != changes:
                    # A total this close to the best might round to the same price.
                    close = unit // 10 ** (_ROUND - 1) + abs(total) // 10**14 + 1
                    better, equal, counted = caps(total + 1), caps(total - close), changes
                if q == r:  # one question: every step, the others held
                    other, groups, pair = still, [(0, held)], current[q]
                else:  # two questions: lower q's threshold one step at a time, and take r's best for each
                    groups = zip(reversed(one.cuts), (held & seat for seat in reversed(one.seats)))
                    other, pair = one, current[q] + current[r]
                if total < 0 or promising(held, other, columns[r], pair):
                    found = improve(groups, r, sum(current) - pair)
                    if found:
                        best, total, current[q], current[r] = found
                        improved = True
                        changes += 1
                tried[q, r] = changes
    # Reviewing every row saves nothing and costs nothing extra; it wins only when every gate loses money.
    if best[1] == 0 or best[0] < 0:
        return None
    return current


def measure(auto: List[int], right: List[bool], costs: List[float], review: float, n: int) -> dict:
    """What routing the labeled rows costs when `auto` (row indices) are automated and the rest are reviewed."""
    wrong = [i for i in auto if not right[i]]
    total = review * (n - len(auto)) + sum(costs[i] for i in auto)
    good = len(auto) - len(wrong)
    low, high = calibrate.wilson(good, len(auto))
    return {
        "automated": len(auto),
        "wrong": len(wrong),
        "review": n - len(auto),
        "coverage": len(auto) / n if n else 0.0,
        "accuracy": good / len(auto) if auto else None,
        "low": low,
        "high": high,
        "cost": total,
        "per_1000": total / n * PER if n else None,
    }


def _gates(qids: List[str], steps: Optional[List[int]]) -> Optional[dict]:
    return None if steps is None else {q: steps[j] / STEPS for j, q in enumerate(qids)}


def prepared(
    rows: Any, qids: Any, signal: str, costs: Any, rules: Any = None
) -> Tuple[List[str], dict, List[List[int]], List[bool], List[float], dict]:
    """policy.prepared, plus each scored row's price when automated and the parsed prices."""
    prices = parse(costs)
    qids, data, levels, right = policy.prepared(rows, qids, signal, rules)
    return qids, data, levels, right, row_costs(data["scored"], qids, prices), prices


def evaluate(
    rows: Any,
    qids: Any,
    signal: str = "confidence",
    costs: Any = None,
    gates: Any = None,
    tune: bool = True,
    rules: Any = None,
) -> dict:
    """rows: Policy's rows. The cheapest thresholds on `qids` (unless `tune` is false: a slider moving needs only
    the current cost), what reviewing or automating every row costs, and, with `gates` ({qid: threshold} over the
    same questions), what those thresholds cost. With one question, the cost at every threshold on the grid."""
    qids, data, levels, right, priced, prices = prepared(rows, qids, signal, costs, rules)
    if gates is not None:
        gates = policy._gates(gates)
        if set(gates) != set(qids):
            raise CalibrationError("gates must set a threshold for each of the questions")
    n = len(levels) + len(data["held"])  # a row a rule holds costs a review whatever the thresholds
    review = prices["review"]
    applied = sorted({k for k in prices["mistakes"] if k[0] in qids})
    out = {
        "signal": signal,
        "questions": qids,
        "labeled": n,
        "unlabeled": data["unlabeled"],
        "invalid": data["invalid"],
        "skipped": data["skipped"],
        "review": review,
        "error": prices["error"],
        "mistakes": [
            {"question": q, "label": lab, "answer": ans, "cost": prices["mistakes"][(q, lab, ans)]}
            for q, lab, ans in applied
        ],
        "break_even": break_even(review, prices["error"]),
        "review_all": None,
        "automate_all": None,
        "best": None,
        "current": None,
        "sweep": None,
    }
    if not n:
        return out
    every = list(range(len(levels)))
    out.update(review_all=measure([], right, priced, review, n), automate_all=measure(every, right, priced, review, n))
    if tune:
        grid = policy.gridded(levels)
        steps = cheapest(grid, *_whole([review - c for c in priced]))
        auto = [] if steps is None else list(policy.members(grid.admits(steps)))
        best = measure(auto, right, priced, review, n)
        out["best"] = dict(best, gates=_gates(qids, steps))
    if gates is not None:
        auto = [i for i, item in enumerate(data["scored"]) if policy._clears(item, gates)]
        out["current"] = dict(measure(auto, right, priced, review, n), gates=gates)
    if len(qids) == 1:
        sweep = []
        for s in range(STEPS + 1):
            m = measure([i for i in every if levels[i][0] >= s], right, priced, review, n)
            sweep.append(
                {
                    "threshold": round(s / STEPS, 2),
                    "automated": m["automated"],
                    "wrong": m["wrong"],
                    "cost": m["cost"],
                    "per_1000": m["per_1000"],
                }
            )
        out["sweep"] = sweep
    return out


def holdout(
    grid: policy.Grid,
    right: List[bool],
    priced: List[float],
    review: float,
    qids: List[str],
    folds: List[int],
    sizes: List[int],
) -> dict:
    """Cross-validate the cheapest thresholds: for each fold, search on the other folds and route the fold with the
    result. folds[f] holds fold f's rows as bits; sizes[f] also counts its rows a rule holds, which are always
    reviewed."""
    n = sum(sizes)
    worth, unit = _whole([review - c for c in priced])
    whole = cheapest(grid, worth, unit)
    auto = [] if whole is None else list(policy.members(grid.admits(whole)))
    tuned = measure(auto, right, priced, review, n)
    unseen: List[int] = []
    parts = []
    for held, size in zip(folds, sizes):
        steps = cheapest(grid.part(~held), worth, unit)
        auto = [] if steps is None else list(policy.members(held & grid.admits(steps)))
        unseen.extend(auto)
        part = measure(list(range(len(auto))), [right[i] for i in auto], [priced[i] for i in auto], review, size)
        parts.append(dict(part, rows=size, gates=_gates(qids, steps)))
    held_out = measure(unseen, right, priced, review, n)
    chosen = [p["gates"] for p in parts if p["gates"] is not None]
    spread = {q: [min(g[q] for g in chosen), max(g[q] for g in chosen)] for q in qids} if chosen else None
    return {
        "tuned": dict(tuned, gates=_gates(qids, whole)),
        "unseen": held_out,
        "gap": held_out["per_1000"] - tuned["per_1000"],
        "review_all": review * PER,
        "worse": held_out["per_1000"] > review * PER + calibrate._EPS,
        "review_folds": sum(1 for p in parts if p["gates"] is None),
        "spread": spread,
        "parts": parts,
    }
