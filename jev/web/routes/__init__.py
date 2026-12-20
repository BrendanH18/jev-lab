"""Every JSON route. Each module handles one area and exports its routes as {(method, path): handler}.

A handler takes the App and the request's JSON object and returns the JSON to answer with. It only reads fields and
calls the module that does the work; jev/web/response.py turns the exceptions it raises into statuses.
"""

from __future__ import annotations

from typing import Callable

from ..app import App
from . import checks, connection, datasets, demos, scoring, workbench

Route = Callable[[App, dict], dict]


def _combine(*tables: dict[tuple[str, str], Route]) -> dict[tuple[str, str], Route]:
    combined: dict[tuple[str, str], Route] = {}
    for table in tables:
        for key, handler in table.items():
            # Only paths under /api/ are checked for the session token.
            if key in combined or not key[1].startswith("/api/"):
                raise ValueError("Duplicate route or path outside /api/: %s %s" % key)
            combined[key] = handler
    return combined


ROUTES = _combine(connection.ROUTES, demos.ROUTES, workbench.ROUTES, datasets.ROUTES, checks.ROUTES, scoring.ROUTES)
