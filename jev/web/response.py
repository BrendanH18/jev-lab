"""What a request is answered with: a response ready to send, and the status and reason each error maps to."""

from __future__ import annotations

import json
import traceback
from dataclasses import dataclass
from typing import Any, Optional

from ..approvals import ApprovalError
from ..autopilot import AutopilotError, InboxReset
from ..calibrate import CalibrationError
from ..client import JevError
from ..envfile import EnvFileError
from ..images import ImageError
from ..play import GameNotFound, TurnConflict
from ..shield import ShieldError
from ..workbench import DatasetChanged, SavedTestChanged, WorkbenchError
from .app import BadRequest

BAD_REQUESTS = (
    BadRequest,
    ApprovalError,
    AutopilotError,
    CalibrationError,
    EnvFileError,
    ImageError,
    ShieldError,
    WorkbenchError,
)
# TypeSafe's statuses the browser acts on. Any other failed call is a 502.
MODEL_STATUSES = (400, 401, 402, 403, 413, 422, 429)


@dataclass(frozen=True)
class Response:
    status: int
    body: bytes
    content_type: str = "application/json"
    cache: str = "no-store"
    etag: Optional[str] = None


def json_response(status: int, payload: Any) -> Response:
    return Response(status, json.dumps(payload).encode())


def error_response(err: Exception) -> Response:
    """The answer for an exception a route raised. `reason` is what the browser matches on to recover."""
    message = str(err)
    if isinstance(err, TurnConflict):
        return json_response(400, {"error": message, "reason": "turn_conflict", "game": err.game})
    if isinstance(err, InboxReset):
        return json_response(400, {"error": message, "reason": "inbox_reset"})
    if isinstance(err, GameNotFound):
        return json_response(404, {"error": message, "reason": "game_missing"})
    if isinstance(err, SavedTestChanged):
        return json_response(400, {"error": message, "reason": "saved_test_changed"})
    if isinstance(err, DatasetChanged):
        return json_response(400, {"error": message, "reason": "dataset_changed"})
    if isinstance(err, BAD_REQUESTS):
        return json_response(400, {"error": message})
    if isinstance(err, JevError):
        status = err.status if err.status in MODEL_STATUSES else 502
        return json_response(status, {"error": message, "jev_status": err.status})
    # An unexpected error can quote inputs, paths or settings, so its text goes to the terminal only.
    traceback.print_exception(type(err), err, err.__traceback__)
    return json_response(500, {"error": "Server error. The terminal running Jev Lab shows the details."})
