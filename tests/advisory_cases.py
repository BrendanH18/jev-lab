"""Shared assertions for the question checks, dataset health findings and Bulk preflight notes."""

from __future__ import annotations

import unittest
from typing import Any, Callable

from jev import examples


def _triple(value: tuple) -> tuple[Any, dict, set]:
    state, questions = value[0], value[1]
    return state, questions, (set(value[2]) if len(value) > 2 else set())


def assert_pair_cases(
    test: unittest.TestCase, checks: dict[str, Callable], cases: dict, *, built_in_examples: bool = False
) -> None:
    test.assertEqual(checks.keys(), cases.keys())
    for code, case in cases.items():
        with test.subTest(check=code):
            check = checks[code]
            hits = list(check(*_triple(case["hit"])))
            test.assertTrue(hits)
            for question, message in hits:
                test.assertTrue(isinstance(message, str) and message.strip())
                if "question" in case:
                    test.assertEqual(question, case["question"])
                if case.get("message") is not None:
                    test.assertRegex(message, case["message"])
            test.assertEqual(list(check(*_triple(case["miss"]))), [])
            if built_in_examples:
                for example in examples.EXAMPLES:
                    if example["id"] in case.get("examples_ok", []):
                        continue
                    refs = set(example["images"]) if isinstance(example.get("images"), dict) else set()
                    test.assertEqual(list(check(example["state"], example["questions"], refs)), [], example["id"])


def _secrets(rows: list) -> list[str]:
    """Text a finding must never quote, including input and labels of four or more characters."""
    out = []
    for row in rows:
        values = [row] if isinstance(row, str) else list(row.values()) if isinstance(row, dict) else []
        labels = row.get("_expect") if isinstance(row, dict) else None
        values += list(labels.values()) if isinstance(labels, dict) else []
        out += [value for value in values if isinstance(value, str) and len(value.strip()) >= 4]
    return out


def assert_health_cases(test: unittest.TestCase, checks: dict[str, Callable], cases: dict) -> None:
    test.assertEqual(checks.keys(), cases.keys())
    for code, case in cases.items():
        with test.subTest(check=code):
            check = checks[code]
            hits = list(check(*case["hit"]))
            test.assertTrue(hits)
            for item in hits:
                test.assertTrue(
                    item.get("rows") and all(isinstance(n, int) and n >= 1 for n in item["rows"]),
                    "a finding names 1-based rows",
                )
                test.assertTrue(str(item.get("message") or "").strip())
                if case.get("message") is not None:
                    test.assertRegex(item["message"], case["message"])
                for secret in _secrets(case["hit"][0]):
                    test.assertNotIn(secret, item["message"])
            if "rows" in case:
                test.assertEqual(sorted({n for item in hits for n in item["rows"]}), sorted(case["rows"]))
            test.assertEqual(list(check(*case["miss"])), [])
