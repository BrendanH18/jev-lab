"""Run advisory check registries so a check that raises leaves a trace instead of a clean result."""

from __future__ import annotations

import logging
from typing import Any, Callable, Iterable, Iterator, List, Mapping, Optional, Tuple

FAILED = "check-failed"

log = logging.getLogger(__name__)


def run_checks(
    checks: Mapping[str, Callable[..., Optional[Iterable[Any]]]], *args: Any
) -> Iterator[Tuple[str, Optional[List[Any]]]]:
    """Yield each check's code and results in registry order, or None for a check that raised.

    A failing check is logged and leaves the rest of the report available.
    """
    for code, check in checks.items():
        try:
            results = list(check(*args) or [])
        except Exception:
            log.exception("Advisory check %s failed", code)
            yield code, None
            continue
        yield code, results


def failure_message(code: str) -> str:
    return "The %s check failed, so its findings are missing from this report." % code
