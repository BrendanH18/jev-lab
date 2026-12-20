"""The HTTP side: which requests are read, how long and how large they may be, and the headers on every answer.

jev/security.py decides whether a request may proceed. This module reads it, calls its route and sends the answer.
"""

from __future__ import annotations

import io
import json
import socket
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable, Optional

from .. import security
from . import pages
from .app import VERSION, App
from .response import Response, error_response, json_response
from .routes import ROUTES

MAX_CONNECTIONS = 64  # a browser opens six to one server; the rest is room for other tabs and scripts

# Routes whose bodies may pass App.max_body_bytes, by how much, and which bodies may use the extra room.
_RETRY_BYTES = 128 * 1024  # receipt and selection for up to four calls on each of 200 rows
_SCORE_BYTES = 4 * 1024 * 1024  # up to two vectors of 255 indexed Choice probabilities per row
BODY_ALLOWANCES: dict[str, tuple[int, Callable[[dict], bool]]] = {
    "/api/workbench/compare/retry": (_RETRY_BYTES, lambda body: True),
    "/api/workbench/estimate": (_RETRY_BYTES, lambda body: body.get("kind") == "compare_retry"),
    "/api/workbench/compare/score": (_SCORE_BYTES, lambda body: isinstance(body.get("option_keys"), list)),
    "/api/workbench/compare/slices": (_SCORE_BYTES, lambda body: isinstance(body.get("option_keys"), list)),
}

# Browser features the app never uses. It writes to the clipboard, so clipboard-write is not listed.
DENIED_FEATURES = (
    "accelerometer",
    "autoplay",
    "bluetooth",
    "camera",
    "clipboard-read",
    "display-capture",
    "encrypted-media",
    "fullscreen",
    "geolocation",
    "gyroscope",
    "hid",
    "local-fonts",
    "magnetometer",
    "microphone",
    "midi",
    "payment",
    "picture-in-picture",
    "publickey-credentials-get",
    "screen-wake-lock",
    "serial",
    "usb",
    "xr-spatial-tracking",
)
SECURITY_HEADERS = {
    "Content-Security-Policy": pages.CSP,
    "Cross-Origin-Resource-Policy": "same-origin",
    "Permissions-Policy": ", ".join(feature + "=()" for feature in DENIED_FEATURES),
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
}


class Refused(Exception):
    """An answer given without calling a route. `close` ends the connection, which is needed whenever part of the
    request is still unread: those bytes would be taken for the next request."""

    def __init__(self, status: int, error: str, *, close: bool = True, **extra: Any):
        super().__init__(error)
        self.close = close
        self.response = json_response(status, {"error": error, **extra})


class _RequestReader(io.RawIOBase):
    """A connection's incoming bytes, with a limit on each wait.

    Between requests the connection may idle for `idle_seconds`. Once a request's first bytes arrive, the rest must
    follow within `read_seconds` in total, so a client that trickles bytes is cut off like one that stops. Neither
    limit covers the time a route takes to answer."""

    def __init__(self, connection: socket.socket, idle_seconds: float, read_seconds: float):
        self._connection = connection
        self._idle_seconds = idle_seconds
        self._read_seconds = read_seconds
        self._deadline: Optional[float] = None

    def readable(self) -> bool:
        return True

    def expect_request(self) -> None:
        self._deadline = None

    def readinto(self, buffer: Any) -> int:
        if self._deadline is None:
            self._connection.settimeout(self._idle_seconds)
            try:
                count = self._connection.recv_into(buffer)
            except TimeoutError:
                return 0  # nothing was asked for: end the connection as if the browser had closed it
            self._deadline = time.monotonic() + self._read_seconds
            return count
        left = self._deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError("The request took too long to arrive")
        self._connection.settimeout(left)
        return self._connection.recv_into(buffer)


class Handler(BaseHTTPRequestHandler):
    server: Server
    protocol_version = "HTTP/1.1"
    # Headers and body are two small writes. On a kept-alive connection Nagle's algorithm holds the second until the
    # browser's delayed acknowledgement of the first, which added about 40 ms to every request.
    disable_nagle_algorithm = True
    idle_seconds = 75.0
    read_seconds = 60.0
    send_seconds = 60.0

    def setup(self) -> None:
        super().setup()
        self.rfile.close()
        self._reader = _RequestReader(self.connection, self.idle_seconds, self.read_seconds)
        self.rfile = io.BufferedReader(self._reader)

    def handle_one_request(self) -> None:
        self._reader.expect_request()
        super().handle_one_request()

    def do_GET(self) -> None:
        self._handle("GET")

    def do_POST(self) -> None:
        self._handle("POST")

    def _handle(self, method: str) -> None:
        try:
            response = self._respond(method)
        except Refused as refused:
            self.close_connection = self.close_connection or refused.close
            response = refused.response
        self._send(response)

    def _respond(self, method: str) -> Response:
        app = self.server.app
        length = self._body_length()
        path = self._path()
        is_api = path == "/api" or path.startswith("/api/")
        reason = security.check_request(
            method, self.headers, app.token, self.server.server_port, is_api=is_api, has_body=length > 0
        )
        if reason:
            # Always closed: a page on another local port can open many of these, and each would hold a connection.
            raise Refused(403, security.REASONS[reason], reason=reason)
        route = ROUTES.get((method, path))
        if route:
            body = self._read_body(path, length)
            try:
                return json_response(200, route(app, body))
            except Exception as err:  # noqa: BLE001
                return error_response(err)
        if is_api or method != "GET":
            raise Refused(404, "Not found", close=length > 0)
        self.close_connection = self.close_connection or length > 0
        try:
            return pages.respond(app, path, self.headers.get_all("If-None-Match", ()))
        except Exception as err:  # noqa: BLE001
            return error_response(err)

    def _body_length(self) -> int:
        """The body's length, from a request whose framing can be read only one way. A connection is reused only
        after such a request has been read in full."""
        if self.headers.defects or len(self.headers.get_all("Host", ())) > 1:
            raise Refused(400, "Invalid request headers")
        if self.headers.get_all("Transfer-Encoding"):
            raise Refused(400, "Transfer-Encoding is not supported")
        try:
            (value,) = self.headers.get_all("Content-Length", ["0"])
            value = value.strip(" \t")
            if not value.isascii() or not value.isdecimal():
                raise ValueError
            return int(value)
        except ValueError:
            raise Refused(400, "Content-Length must be a non-negative integer") from None

    def _path(self) -> str:
        if not self.path.startswith("/"):  # an absolute URL, which names its own host, or "*"
            raise Refused(400, "Invalid request target")
        return self.path.partition("?")[0].partition("#")[0].rstrip("/") or "/"

    def _read_body(self, path: str, length: int) -> dict:
        limit = self.server.app.max_body_bytes
        allowance, may_use_it = BODY_ALLOWANCES.get(path, (0, None))
        if length > limit + allowance:
            raise Refused(400, "Request body too large")
        if not length:
            return {}
        try:
            raw = self.rfile.read(length)
        except TimeoutError:
            raise Refused(408, "The request body took too long to arrive") from None
        if len(raw) != length:
            raise Refused(400, "Incomplete request body")
        try:
            body = json.loads(raw.decode())
        except (ValueError, RecursionError) as err:
            raise Refused(400, "Body must be valid JSON: %s" % err, close=False) from err
        if not isinstance(body, dict):
            raise Refused(400, "Body must be a JSON object", close=False)
        if length > limit and not (may_use_it and may_use_it(body)):
            raise Refused(400, "Request body too large", close=False)
        return body

    def _send(self, response: Response) -> None:
        self.connection.settimeout(self.send_seconds)
        self.send_response(response.status)
        if response.status != 304:
            # Header values must stay on one line, including MIME types inferred from static paths.
            self.send_header("Content-Type", response.content_type.replace("\r", "").replace("\n", ""))
            self.send_header("Content-Length", str(len(response.body)))
        if response.etag:
            self.send_header("ETag", response.etag)
        self.send_header("Cache-Control", response.cache)
        if self.close_connection:
            self.send_header("Connection", "close")
        for name, value in SECURITY_HEADERS.items():
            self.send_header(name, value)
        # Takes this window away from a page of another site that opened it. The browser starts a new process to do
        # that, which added 35 to 95 ms to a page load, so it is left out when no other site was involved: the address
        # bar, a bookmark or the app's own links. A refused request line leaves `headers` unset.
        headers = getattr(self, "headers", None) or {}
        if headers.get("Sec-Fetch-Site") not in ("none", "same-origin"):
            self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.end_headers()
        if response.status != 304 and self.command != "HEAD":
            self.wfile.write(response.body)

    def send_error(self, code: int, message: Optional[str] = None, explain: Optional[str] = None) -> None:
        """Requests the base class refuses, such as an unknown method, answered like every other error."""
        self.close_connection = True
        self._send(json_response(code, {"error": message or HTTPStatus(code).phrase}))

    def version_string(self) -> str:
        return "JevLab/" + VERSION

    def log_message(self, format: str, *args: Any) -> None:
        if self.server.app.settings.get("JEV_LAB_QUIET"):
            return
        # A request line can hold control characters, which a terminal would act on.
        line = "".join(c if c.isprintable() else "\\x%02x" % ord(c) for c in format % args)
        sys.stderr.write("  %s  %s\n" % (time.strftime("%H:%M:%S"), line))


class Server(ThreadingHTTPServer):
    """Answers for one App, on loopback only."""

    request_queue_size = 64
    allow_reuse_port = False  # on by default in some Python versions: a second server would share the port silently

    def __init__(self, app: App, port: int, *, max_connections: int = MAX_CONNECTIONS):
        self.app = app
        self._slots = threading.BoundedSemaphore(max_connections)
        super().__init__(("127.0.0.1", port), Handler)

    def process_request(self, request: Any, client_address: Any) -> None:
        if not self._slots.acquire(blocking=False):
            request.settimeout(1)
            request.sendall(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self._slots.release()
            raise

    def process_request_thread(self, request: Any, client_address: Any) -> None:
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._slots.release()

    def handle_error(self, request: Any, client_address: Any) -> None:
        # A browser that closes a tab or cancels a request mid-answer is not an error worth a traceback.
        if not isinstance(sys.exc_info()[1], ConnectionError):
            super().handle_error(request, client_address)
