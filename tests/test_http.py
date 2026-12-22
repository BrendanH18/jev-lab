"""Connections and request checks over loopback: who may call the API, what every answer carries, and the limits on
time and connections. Routes and pages are in test_server.py."""

import contextlib
import http.client
import io
import json
import re
import socket
import threading
import time
import unittest
from unittest.mock import Mock, patch

from helpers import make_app
from jev.web.http import SECURITY_HEADERS, Handler, Server
from jev.web.routes import ROUTES, _combine

PATH = "/api/workbench/export"  # a POST route for tests that put their own handler behind it


class ServerCase(unittest.TestCase):
    def start(self, app=None, **options):
        self.app = app or make_app(self)
        self.httpd = Server(self.app, 0, **options)
        self.port = self.httpd.server_port
        thread = threading.Thread(target=self.httpd.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(thread.join, 5)
        self.addCleanup(self.httpd.shutdown)

    def connect(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        self.addCleanup(conn.close)
        return conn

    def request(self, method, path, body=None, headers=None):
        with contextlib.closing(self.connect()) as conn:
            conn.request(method, path, body=body, headers=headers or {})
            response = conn.getresponse()
            return response.status, response.headers, response.read()

    def headers(self, **extra):
        return {"X-Jev-Token": self.app.token, "Content-Type": "application/json", **extra}

    def raw(self, data):
        """Send bytes http.client would refuse to, and return the connection."""
        sock = socket.create_connection(("127.0.0.1", self.port), timeout=10)
        self.addCleanup(sock.close)
        sock.sendall(data)
        return sock

    def answer(self, sock):
        """The status and body sent on a connection the server then closes."""
        received = b""
        while chunk := sock.recv(65536):
            received += chunk
        head, _, body = received.partition(b"\r\n\r\n")
        return int(head.split()[1]), body

    def route(self, handler):
        patcher = patch.dict(ROUTES, {("POST", PATH): handler})
        patcher.start()
        self.addCleanup(patcher.stop)


class ApiAccessTests(ServerCase):
    def test_every_api_route_needs_the_session_token(self):
        self.start()
        # Exercise the real request reader and dispatcher for every endpoint, including new ones.
        # Replace only the handlers so even an unexpected dispatch cannot change data or spend money.
        handlers = {key: Mock(return_value={}) for key in ROUTES}
        with patch.dict(ROUTES, handlers):
            for method, path in ROUTES:
                payload = {"text": "Harbor Coffee"} if method == "POST" else {}
                data = json.dumps(payload) if payload else None
                missing = {"Content-Type": "application/json"}
                for headers in (missing, {**missing, "X-Jev-Token": "previous-session"}):
                    with self.subTest(method=method, path=path, headers=headers):
                        status, _, body = self.request(method, path, data, headers)
                        self.assertEqual((status, json.loads(body)["reason"]), (403, "token"))
                with self.subTest(method=method, path=path):
                    handler = handlers[method, path]
                    handler.assert_not_called()
                    status, headers, _ = self.request(method, path, data, self.headers())
                    self.assertEqual(status, 200)
                    self.assertEqual(headers["Cache-Control"], "no-store")
                    handler.assert_called_once_with(self.app, payload)

    def test_another_site_cannot_list_models_with_the_users_key(self):
        self.start()
        with patch.object(self.app.client, "models", side_effect=AssertionError("Unexpected call")) as models:
            for extra in (
                {"Sec-Fetch-Site": "cross-site"},
                {"Sec-Fetch-Site": "same-site"},  # another port on this computer
                {"Origin": "http://127.0.0.1:%d" % (self.port + 1)},
                {"Origin": "http://attacker.example"},
                {"Host": "attacker.example"},
                {},
            ):
                with self.subTest(extra=extra):
                    self.assertEqual(self.request("GET", "/api/models", headers=extra)[0], 403)
            models.assert_not_called()

    def test_refused_requests_hold_no_connections(self):
        # A page on another local port can frame c0.localhost, c1.localhost and so on, six connections each.
        self.start(max_connections=4)
        for i in range(12):
            sock = self.raw(b"GET / HTTP/1.1\r\nHost: c%d.localhost:%d\r\n\r\n" % (i, self.port))
            status, body = self.answer(sock)  # returns once the server closes the connection
            self.assertEqual((status, json.loads(body)["reason"]), (403, "host"))
        self.assertEqual(self.request("GET", "/")[0], 200)

    def test_unknown_api_paths_need_the_token_too(self):
        self.start()
        for path in ("/api", "/api/", "/api/absent"):
            with self.subTest(path=path):
                self.assertEqual(self.request("GET", path)[0], 403)
                self.assertEqual(self.request("GET", path, headers=self.headers())[0], 404)

    def test_pages_and_static_files_need_no_token(self):
        self.start()
        for path in ("/", "/workbench", "/css/app.css", "/js/dom.js"):
            with self.subTest(path=path):  # as when following a link from another site
                self.assertEqual(self.request("GET", path, headers={"Sec-Fetch-Site": "cross-site"})[0], 200)

    def test_route_tables_refuse_duplicates_and_paths_the_token_check_would_miss(self):
        def handler(_app, _body):
            return {}

        self.assertTrue(all(path.startswith("/api/") for _, path in ROUTES))
        with self.assertRaises(ValueError):
            _combine({("GET", "/status"): handler})
        with self.assertRaises(ValueError):
            _combine({("GET", "/api/a"): handler}, {("GET", "/api/a"): handler})


class ResponseTests(ServerCase):
    def test_every_answer_carries_the_security_headers(self):
        self.start()
        cases = {
            "page": ("GET", "/", {}, 200),
            "static file": ("GET", "/css/app.css", {}, 200),
            "revalidated file": ("GET", "/css/app.css", {"If-None-Match": "*"}, 304),
            "API answer": ("GET", "/api/status", self.headers(), 200),
            "refused": ("GET", "/api/status", {}, 403),
            "missing": ("GET", "/absent", {}, 404),
            "bad framing": ("GET", "/", {"Transfer-Encoding": "chunked"}, 400),
            "unknown method": ("PUT", "/", {}, 501),
            "preflight": ("OPTIONS", "/api/models", {"Origin": "http://attacker.example"}, 501),
        }
        for name, (method, path, headers, expected) in cases.items():
            with self.subTest(name):
                status, received, _ = self.request(method, path, headers=headers)
                self.assertEqual(status, expected)
                for header, value in SECURITY_HEADERS.items():
                    self.assertEqual(received.get_all(header), [value], header)
                self.assertEqual(received["Server"], "JevLab/0.3.0")
                self.assertFalse([h for h in received if h.lower().startswith("access-control-")])

    def test_the_headers_deny_framing_sharing_and_unused_features(self):
        self.assertEqual(SECURITY_HEADERS["X-Frame-Options"], "DENY")
        self.assertEqual(SECURITY_HEADERS["Cross-Origin-Resource-Policy"], "same-origin")
        features = SECURITY_HEADERS["Permissions-Policy"]
        for feature in ("camera", "microphone", "geolocation", "clipboard-read", "usb"):
            self.assertIn(feature + "=()", features)
        self.assertNotIn("clipboard-write", features, "the app's Copy buttons use it")
        directives = re.split(r";\s*", SECURITY_HEADERS["Content-Security-Policy"])
        for directive in ("default-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'"):
            self.assertIn(directive, directives)

    def test_a_page_another_site_may_have_opened_cuts_that_site_off(self):
        self.start()
        for site, expected in (
            ({"Sec-Fetch-Site": "cross-site"}, ["same-origin"]),
            ({"Sec-Fetch-Site": "same-site"}, ["same-origin"]),  # another port on this computer
            ({}, ["same-origin"]),  # a browser that does not say
            ({"Sec-Fetch-Site": "none"}, None),  # the address bar or a bookmark
            ({"Sec-Fetch-Site": "same-origin"}, None),
        ):
            with self.subTest(site=site):
                _, received, _ = self.request("GET", "/", headers=site)
                self.assertEqual(received.get_all("Cross-Origin-Opener-Policy"), expected)

    def test_unexpected_errors_keep_their_text_in_the_terminal(self):
        self.start()

        def fail(_app, _body):
            raise RuntimeError("/home/someone/secret.txt")

        self.route(fail)
        log = io.StringIO()
        with contextlib.redirect_stderr(log):
            status, _, body = self.request("POST", PATH, "{}", self.headers())
        self.assertEqual(status, 500)
        self.assertEqual(json.loads(body), {"error": "Server error. The terminal running Jev Lab shows the details."})
        self.assertIn("RuntimeError: /home/someone/secret.txt", log.getvalue())
        self.assertIn("Traceback", log.getvalue())

    def test_a_page_that_cannot_be_read_is_a_server_error(self):
        self.start(make_app(self, static=make_app(self).settings.env_file.parent))
        log = io.StringIO()
        with contextlib.redirect_stderr(log):
            status, _, body = self.request("GET", "/")
        self.assertEqual(status, 500)
        self.assertNotIn(b"index.html", body)
        self.assertIn("FileNotFoundError", log.getvalue())

    def test_control_characters_in_a_request_line_do_not_reach_the_terminal(self):
        self.start(make_app(self, environ={"JEV_LAB_QUIET": ""}))
        log = io.StringIO()
        with contextlib.redirect_stderr(log):
            sock = self.raw(b"GET /\x1b[2J\x07 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            self.assertEqual(self.answer(sock)[0], 404)
        self.assertIn(r"/\x1b[2J\x07", log.getvalue())
        self.assertNotIn("\x1b", log.getvalue())


class RequestTests(ServerCase):
    def test_malformed_requests_are_answered(self):
        self.start()
        own_host = b"Host: 127.0.0.1:%d\r\n" % self.port
        cases = {
            "absolute target": (b"GET http://attacker.example/ HTTP/1.1\r\n" + own_host, 400),
            "asterisk target": (b"GET * HTTP/1.1\r\n" + own_host, 400),
            "two hosts": (b"GET / HTTP/1.1\r\nHost: attacker.example\r\n" + own_host, 400),
            "two lengths": (b"GET / HTTP/1.1\r\nContent-Length: 0\r\nContent-Length: 5\r\n" + own_host, 400),
            "no host": (b"GET / HTTP/1.1\r\n", 403),
            "host digit int() rejects": (b"GET / HTTP/1.1\r\nHost: localhost:832\xb2\r\n", 403),
            "NUL in the path": (b"GET /a\x00b HTTP/1.1\r\n" + own_host, 404),
            "parent folders": (b"GET /../../server.py HTTP/1.1\r\n" + own_host, 404),
            "unfinished address": (b"GET //[ HTTP/1.1\r\n" + own_host, 404),
        }
        for name, (head, expected) in cases.items():
            with self.subTest(name):
                status, body = self.answer(self.raw(head + b"Connection: close\r\n\r\n"))
                self.assertEqual(status, expected, body)
                self.assertTrue(json.loads(body)["error"])

    def test_a_body_is_not_read_as_the_next_request(self):
        self.start()
        smuggled = b"GET /api/status HTTP/1.1\r\nHost: localhost\r\n\r\n"
        for target in (b"/", b"/absent", b"/api/status"):
            with self.subTest(target=target):
                head = b"GET %s HTTP/1.1\r\nHost: localhost\r\nContent-Length: %d\r\n\r\n" % (target, len(smuggled))
                sock = self.raw(head + smuggled)
                received = b""
                with contextlib.suppress(ConnectionError):  # the server closes with the body still unread
                    while chunk := sock.recv(65536):
                        received += chunk
                self.assertLessEqual(received.count(b"HTTP/1.1 "), 1)

    def test_a_second_server_cannot_share_the_port(self):
        self.start()
        with self.assertRaises(OSError):
            Server(self.app, self.port)

    def test_the_server_listens_on_loopback_only(self):
        self.start()
        self.assertEqual(self.httpd.server_address[0], "127.0.0.1")


class TimeLimitTests(ServerCase):
    def limits(self, **seconds):
        patcher = patch.multiple(Handler, **seconds)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.start()

    def test_a_connection_that_asks_for_nothing_is_closed(self):
        self.limits(idle_seconds=0.1)
        self.assertEqual(self.raw(b"").recv(1), b"")

    def test_unfinished_headers_are_cut_off(self):
        self.limits(read_seconds=0.1)
        self.assertEqual(self.raw(b"GET / HTTP/1.1\r\nHost: loc").recv(1), b"")

    def test_an_unfinished_body_gets_an_answer_and_a_closed_connection(self):
        self.limits(read_seconds=0.1)
        head = "POST %s HTTP/1.1\r\nHost: localhost\r\nX-Jev-Token: %s\r\n" % (PATH, self.app.token)
        sock = self.raw((head + "Content-Type: application/json\r\nContent-Length: 50\r\n\r\n{").encode())
        status, body = self.answer(sock)
        self.assertEqual((status, json.loads(body)["error"]), (408, "The request body took too long to arrive"))

    def test_a_client_that_trickles_bytes_is_cut_off(self):
        self.limits(read_seconds=0.3)
        sock = self.raw(b"GET / HTTP/1.1\r\nX-Slow: ")
        started = time.monotonic()
        with self.assertRaises(ConnectionError):
            while time.monotonic() - started < 10:
                sock.sendall(b"a")
                time.sleep(0.02)
        self.assertLess(time.monotonic() - started, 5)

    def test_a_slow_model_call_is_not_cut_off(self):
        self.limits(idle_seconds=1, read_seconds=1)
        self.route(lambda _app, body: time.sleep(body["seconds"]) or {"done": True})
        conn = self.connect()
        for seconds in (1.3, 0):  # the second request reuses the connection, with its own time to arrive
            conn.request("POST", PATH, json.dumps({"seconds": seconds}), self.headers())
            response = conn.getresponse()
            self.assertEqual((response.status, json.loads(response.read())), (200, {"done": True}))


class ConnectionLimitTests(ServerCase):
    def test_connections_over_the_limit_are_turned_away_until_one_ends(self):
        self.start(max_connections=1)
        first = self.connect()
        first.request("GET", "/css/app.css")
        first.getresponse().read()  # kept alive, so it still holds its place
        self.assertEqual(self.answer(self.raw(b""))[0], 503)
        first.close()
        deadline = time.monotonic() + 10
        while True:
            with contextlib.suppress(ConnectionError):  # turned away while the request was being sent
                if self.request("GET", "/css/app.css")[0] == 200:
                    break
            self.assertLess(time.monotonic(), deadline, "the first connection's place was never freed")
            time.sleep(0.01)


if __name__ == "__main__":
    unittest.main()
