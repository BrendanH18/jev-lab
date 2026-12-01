"""Built-in requests used by the wording and criteria checks' tests.

Every built-in request tests/test_lint.py's BuiltInRequestTests checks: each demo's request (sent through the real
server handlers with the network stubbed, the same way), every Examples gallery request, and the Bulk sample rows
with both Bulk question sets. Advisory checks must stay quiet on all of them. The deliberately terse Compare
variant uses one-word options and label-like instructions, so the rules written to catch those may report on it.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from typing import Callable, Iterable, List, Tuple

sys.path.insert(0, str(Path(__file__).resolve().parent))

import test_lint  # noqa: E402
from jev import examples, workbench  # noqa: E402

TERSE = "terse bulk sample"


def built_in_requests(test: unittest.TestCase) -> List[Tuple[str, object, dict, set]]:
    """(name, state, validated questions, picture references) for every built-in request. `test` is the running
    TestCase: the network stubs are its cleanups."""
    test_lint.BuiltInRequestTests.setUp(test)
    out = [
        (name, request["state"], request["questions"], set(request.get("assets") or {}))
        for name, request in test_lint.BuiltInRequestTests.demo_requests(test)
    ]
    out += [("example " + e["id"], e["state"], e["questions"], set(e.get("images") or {})) for e in examples.EXAMPLES]
    for row in workbench.load_sample_rows():
        state = workbench.split_labels(row, 0)[0]
        out += [
            ("bulk sample", state, examples.BULK_QUESTIONS, set()),
            (TERSE, state, examples.TERSE_BULK_QUESTIONS, set()),
        ]
    return [(name, state, workbench.validate_questions(questions), refs) for name, state, questions, refs in out]


def assert_quiet(test: unittest.TestCase, checks: dict[str, Callable], terse_ok: Iterable[str] = ()) -> None:
    """Only the specified checks may report findings on the terse Bulk set."""
    requests = built_in_requests(test)
    test.assertGreater(len(requests), 100)
    allowed = set(terse_ok)
    fired_on_terse = set()
    for name, state, questions, refs in requests:
        for code, check in checks.items():
            found = list(check(state, questions, refs))
            if name == TERSE and code in allowed:
                if found:
                    fired_on_terse.add(code)
                continue
            test.assertEqual(found, [], "%s reports on the built-in request %s" % (code, name))
    test.assertEqual(fired_on_terse, allowed, "the terse exceptions should be exactly the rules that fire on it")
