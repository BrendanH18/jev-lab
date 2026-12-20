"""The request fields many routes share, read the same way everywhere, and helpers for pure-code answers."""

from __future__ import annotations

import time
from contextlib import contextmanager
from typing import Callable, Iterator, Optional

from .app import BadRequest


def item_id(body: dict) -> str:
    """The saved test or dataset a request is about. The module that reads the file validates it."""
    return str(body.get("id", ""))


def expected_revision(body: dict) -> Optional[str]:
    # Older API clients can omit the guard. An explicit null must fail the comparison.
    return str(body["expected_revision"]) if "expected_revision" in body else None


def field(body: dict) -> str:
    """The state field a plain-text row is sent under."""
    return str(body.get("field") or "text")


def signal(body: dict) -> str:
    return str(body.get("signal") or "confidence")


def bound(body: dict) -> str:
    return str(body.get("bound") or "estimate")


def optional_object(body: dict, name: str) -> Optional[dict]:
    value = body.get(name)
    if value is not None and not isinstance(value, dict):
        raise BadRequest("%s must be an object" % name)
    return value


@contextmanager
def bad_request(*errors: type[Exception], prefix: str = "") -> Iterator[None]:
    """Answer these exceptions with a 400, for demo code that reports bad input with Python's own types."""
    try:
        yield
    except errors as err:
        raise BadRequest(prefix + str(err)) from err


def timed(compute: Callable[[], dict]) -> dict:
    """`compute`'s result and how long it took, which the pages show next to a policy change that made no call."""
    started = time.perf_counter()
    out = compute()
    out["compute_ms"] = round((time.perf_counter() - started) * 1000, 3)
    return out
