"""Exercise the real HTTP handler over loopback, without external API calls."""

import http.client
import json
import os
import re
import socket
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, suppress
from pathlib import Path
from unittest.mock import patch

from helpers import FakeClient, call, fake_answers, make_app
from jev import checks, claims, envfile, find, images, shield, workbench
from jev.approvals import ApprovalError
from jev.client import JevClient, JevError, SpendGuard
from jev.config import Settings
from jev.play import Games
from jev.scenarios import COMMANDS, INBOX
from jev.shield import ShieldError
from jev.web.app import STATIC, App, BadRequest
from jev.web.http import Handler, Server
from jev.web.pages import CSP, PAGES, read_assets, render_page
from jev.web.response import error_response
from jev.web.routes import ROUTES

SHIPPING_PICKS = {
    "shield.claimed_identity": "customer_or_person",
    "shield.category": "customer_request",
    "dispatch.tool": "send_info",
    "dispatch.info.template": "shipping_times",
}


class HttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        root = Path(temp.name)
        for patcher in (
            patch("jev.config.WORKBENCH_DIR", root / "workbench"),
            patch("jev.workbench.WORKBENCH_DIR", root / "workbench"),
        ):
            patcher.start()
            cls.addClassCleanup(patcher.stop)
        settings = Settings(environ={"JEV_LAB_QUIET": "1"}, env_file=root / ".env")
        cls.httpd = Server(App(settings), 0)  # each test puts its own App in place of this one
        cls.addClassCleanup(cls.httpd.server_close)
        cls.port = cls.httpd.server_port
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()
        cls.addClassCleanup(cls.thread.join, 5)
        cls.addClassCleanup(cls.httpd.shutdown)

    def setUp(self):
        self.use()

    def serve(self, app):
        """Answer the rest of this test's requests from `app`."""
        self.app = self.httpd.app = app
        return app

    def use(self, client=None, **options):
        return self.serve(make_app(self, client, **options))

    def test_saved_replacement_key_stays_active_over_environment_key(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / ".gitignore").write_text(".env\n")
            environ = {"TYPESAFE_API_KEY": "synthetic-old-key", "JEV_LAB_QUIET": "1"}
            settings = Settings(environ=environ, env_file=root / ".env")
            client = JevClient(settings)
            validated = []

            def models(checked):
                validated.append((checked.api_key, client.api_key))
                return {"models": []}

            self.serve(App(settings, client))
            with patch.object(JevClient, "models", models):
                status, _, body = self.request(
                    "POST", "/api/key", json.dumps({"key": "synthetic-new-key", "save": True}), self.post_headers()
                )
                self.assertEqual(status, 200, body)
                self.assertTrue(json.loads(body)["saved"])
                # Until TypeSafe accepts the new key, calls already running keep the old one.
                self.assertEqual(validated, [("synthetic-new-key", "synthetic-old-key")])
                self.assertEqual(client.api_key, "synthetic-new-key")
                self.assertEqual(settings.file_values["TYPESAFE_API_KEY"], "synthetic-new-key")
                self.assertEqual(settings.environ["TYPESAFE_API_KEY"], "synthetic-old-key")
                self.request("POST", "/api/key/forget", "{}", self.post_headers())
                self.assertFalse(client.configured)

    def test_a_key_that_fails_validation_leaves_the_previous_key_active(self):
        app = self.serve(make_app(self, environ={"TYPESAFE_API_KEY": "synthetic-old-key"}))
        for error, expected in ((JevError("rejected", status=401), 401), (RuntimeError("synthetic-new-key"), 500)):
            with (
                self.subTest(error=error),
                patch.object(JevClient, "models", side_effect=error),
                patch("traceback.print_exception"),
            ):
                status, _, body = self.request(
                    "POST", "/api/key", json.dumps({"key": "synthetic-new-key", "save": True}), self.post_headers()
                )
                self.assertEqual(status, expected, body)
                self.assertNotIn(b"synthetic-new-key", body)
                self.assertEqual(app.client.api_key, "synthetic-old-key")
                self.assertFalse(app.settings.env_file.exists())

    def test_forget_stops_using_a_key_it_cannot_remove_from_a_linked_env_file(self):
        for source in ("file", "env"):
            with self.subTest(source=source), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                (root / "shared").write_text("TYPESAFE_API_KEY=synthetic-linked-key\n")
                (root / ".env").symlink_to(root / "shared")
                environ = {"TYPESAFE_API_KEY": "synthetic-env-key"} if source == "env" else {}
                app = self.serve(App(Settings(environ={"JEV_LAB_QUIET": "1", **environ}, env_file=root / ".env")))
                self.assertTrue(app.client.configured)
                status, _, body = self.request("POST", "/api/key/forget", "{}", self.post_headers())
                self.assertEqual(status, 400, body)
                self.assertIn("Remove TYPESAFE_API_KEY from that file yourself", json.loads(body)["error"])
                self.assertFalse(app.client.configured)
                self.assertIn("synthetic-linked-key", (root / "shared").read_text())

    def test_a_key_no_header_can_carry_is_rejected_before_it_is_used(self):
        with patch.object(JevClient, "models", side_effect=AssertionError("Unexpected call")):
            for key in ("", "  ", None, 5, ["sk"], "sk-\u2026", "sk-a\nX-Injected: yes", "sk-\x00"):
                with self.subTest(key=key):
                    status, _, body = self.request("POST", "/api/key", json.dumps({"key": key}), self.post_headers())
                    self.assertEqual(status, 400, body)
                    self.assertFalse(self.app.client.configured)

    def request(self, method, path, body=None, headers=None):
        """Send one request. With no `headers`, an /api/ request carries the session token, as every page's do."""
        if headers is None:
            headers = {"X-Jev-Token": self.app.token} if path.startswith("/api/") else {}
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        self.addCleanup(conn.close)
        conn.request(method, path, body=body, headers=headers)
        response = conn.getresponse()
        return response.status, dict(response.getheaders()), response.read()

    def post_headers(self, **extra):
        return {"X-Jev-Token": self.app.token, "Content-Type": "application/json", **extra}

    def autopilot_request(self, action, payload=None):
        path = f"/api/autopilot/{action}"
        if payload is None:
            status, _, body = self.request("GET", path)
        else:
            status, _, body = self.request("POST", path, json.dumps(payload), self.post_headers())
        return status, json.loads(body)

    def test_autopilot_reset_discards_in_flight_results_and_preserves_new_reservations(self):
        old_entered, old_release = threading.Event(), threading.Event()
        new_entered, new_release = threading.Event(), threading.Event()

        def picker(_state, _questions):
            if len(client.calls) == 1:
                old_entered.set()
                self.assertTrue(old_release.wait(10))
            elif len(client.calls) == 2:
                new_entered.set()
                self.assertTrue(new_release.wait(10))
            return SHIPPING_PICKS

        client = FakeClient(picker)
        initial = self.use(client).autopilot.snapshot()
        payload = {"id": "priya-shipping"}
        with ThreadPoolExecutor(max_workers=2) as pool:
            old = pool.submit(self.autopilot_request, "process", payload)
            try:
                self.assertTrue(old_entered.wait(5))
                status, reset = self.autopilot_request("reset", {})
                self.assertEqual(status, 200)
                self.assertNotEqual(reset["generation"], initial["generation"])
                self.assertEqual(reset, {**initial, "generation": reset["generation"]})
                status, error = self.autopilot_request("process", {**payload, "generation": initial["generation"]})
                self.assertEqual(status, 400, error)
                self.assertEqual(error["reason"], "inbox_reset")
                self.assertEqual(len(client.calls), 1)
                new = pool.submit(self.autopilot_request, "process", payload)
                self.assertTrue(new_entered.wait(5))

                old_release.set()
                status, error = old.result(timeout=5)
                self.assertEqual(status, 400, error)
                self.assertIn("inbox was reset", error["error"])
                self.assertEqual(self.autopilot_request("state"), (200, reset))

                status, error = self.autopilot_request("process", payload)
                self.assertEqual(status, 400, error)
                self.assertIn("already being processed", error["error"])
                self.assertEqual(len(client.calls), 2)
            finally:
                old_release.set()
                new_release.set()
            status, result = new.result(timeout=5)
            self.assertEqual(status, 200, result)
            expected = {**reset, **result["worlds"], "records": [result["record"]]}
            self.assertEqual(self.autopilot_request("state"), (200, expected))
            for world in result["worlds"].values():
                self.assertEqual(len(world["outbox"]), 1)

    def test_autopilot_rejects_duplicate_inbox_ids_during_and_after_processing(self):
        entered, release = threading.Event(), threading.Event()

        def picker(_state, _questions):
            if len(client.calls) == 1:
                entered.set()
                self.assertTrue(release.wait(10))
            return SHIPPING_PICKS

        client = FakeClient(picker)
        payload = {"id": "priya-shipping"}
        initial = self.use(client).autopilot.snapshot()
        with ThreadPoolExecutor(max_workers=1) as pool:
            first = pool.submit(self.autopilot_request, "process", payload)
            try:
                self.assertTrue(entered.wait(5))
                status, error = self.autopilot_request("process", payload)
                self.assertEqual(status, 400, error)
                self.assertIn("already being processed", error["error"])
                self.assertEqual(len(client.calls), 1)
            finally:
                release.set()
            status, result = first.result(timeout=5)
            self.assertEqual(status, 200, result)

            status, error = self.autopilot_request("process", payload)
            self.assertEqual(status, 400, error)
            self.assertIn("already processed", error["error"])
            self.assertEqual(len(client.calls), 1)
            expected = {**initial, **result["worlds"], "records": [result["record"]]}
            self.assertEqual(self.autopilot_request("state"), (200, expected))
            for world in result["worlds"].values():
                self.assertEqual(len(world["outbox"]), 1)

    def test_autopilot_can_retry_an_email_after_a_failed_model_call(self):
        def picker(_state, _questions):
            if len(client.calls) == 1:
                raise JevError("Model unavailable", status=503)
            return SHIPPING_PICKS

        client = FakeClient(picker)
        initial = self.use(client).autopilot.snapshot()
        payload = {"id": "priya-shipping"}
        self.assertEqual(
            self.autopilot_request("process", payload), (502, {"error": "Model unavailable", "jev_status": 503})
        )
        self.assertEqual(self.autopilot_request("state"), (200, initial))
        status, result = self.autopilot_request("process", payload)
        self.assertEqual(status, 200, result)
        self.assertEqual(result["record"]["id"], "priya-shipping")
        self.assertEqual(len(client.calls), 2)

    def test_autopilot_can_retry_invalid_result_metadata_without_repeating_world_actions(self):
        client = FakeClient(lambda _state, _questions: SHIPPING_PICKS)
        model_call = client.system_one

        def one_with_bad_metadata(*args, **kwargs):
            result = model_call(*args, **kwargs)
            if len(client.calls) == 1:
                result.usage["output_tokens"] = "not a number"
            return result

        initial = self.use(client).autopilot.snapshot()
        payload = {"id": "priya-shipping"}
        with (
            patch.object(client, "system_one", side_effect=one_with_bad_metadata),
            patch("traceback.print_exception"),
        ):
            status, error = self.autopilot_request("process", payload)
            self.assertEqual(status, 500, error)
            self.assertTrue(error["error"].startswith("Server error"), error)
            self.assertEqual(self.autopilot_request("state"), (200, initial))
            status, result = self.autopilot_request("process", payload)
            self.assertEqual(status, 200, result)
            self.assertEqual(result["record"]["id"], "priya-shipping")
            self.assertEqual(len(client.calls), 2)
            for world in result["worlds"].values():
                self.assertEqual(len(world["outbox"]), 1)

    def test_autopilot_resolves_custom_record_with_numeric_id(self):
        client = FakeClient(lambda _state, _questions: SHIPPING_PICKS)
        self.use(client)
        message = dict(INBOX[3], id=5)
        for bad_id in (5.5, True, [5]):
            with self.subTest(bad_id=bad_id):
                status, error = self.autopilot_request("process", {"message": dict(message, id=bad_id)})
                self.assertEqual(status, 400, error)
        self.assertEqual(client.calls, [])
        status, result = self.autopilot_request("process", {"message": message})
        self.assertEqual(status, 200, result)
        self.assertEqual(result["record"]["id"], 5)
        status, error = self.autopilot_request("resolve", {"id": 5.0, "approve": False})
        self.assertEqual(status, 400, error)
        status, resolved = self.autopilot_request("resolve", {"id": 5, "approve": False})
        self.assertEqual(status, 200, resolved)
        self.assertEqual(resolved["record"]["integrated"]["lane"], "handled")

    def test_autopilot_keeps_custom_emails_without_ids_distinct(self):
        client = FakeClient(lambda _state, _questions: SHIPPING_PICKS)
        message = {
            "from_email": "customer@example.com",
            "subject": "Shipping question",
            "body": "Do you ship to Canada?",
        }
        self.use(client)
        messages = [message, message, {**message, "id": "msg-4"}, message]
        expected_ids = ["msg-1", "msg-2", "msg-4", "msg-5"]
        for i, (item, expected_id) in enumerate(zip(messages, expected_ids), 1):
            status, result = self.autopilot_request("process", {"message": item})
            self.assertEqual(status, 200, result)
            self.assertEqual(result["record"]["id"], expected_id)
            for world in result["worlds"].values():
                self.assertEqual(len(world["outbox"]), i)
        status, state = self.autopilot_request("state")
        self.assertEqual(status, 200, state)
        self.assertEqual([record["id"] for record in state["records"]], expected_ids)
        self.assertEqual(len(client.calls), len(messages))

    def test_find_accepts_a_single_text_query_and_rejects_malformed_inputs_without_calls(self):
        client = FakeClient()
        self.use(client)
        for payload in (
            {"text": None, "queries": "Hours?"},
            {"text": ["Hours: 8–5"], "queries": "Hours?"},
            {"queries": 42},
            {"queries": {"Hours?": True}},
            {"queries": ["Hours?", None]},
        ):
            with self.subTest(payload=payload):
                status, _, raw = self.request("POST", "/api/find", json.dumps(payload), self.post_headers())
                self.assertEqual(status, 400, raw)
        self.assertEqual(client.calls, [])
        status, _, raw = self.request("POST", "/api/find", '{"queries":"Hours?"}', self.post_headers())
        self.assertEqual(status, 200, raw)
        self.assertEqual(json.loads(raw)["results"][0]["query"], "Hours?")
        self.assertEqual(len(client.calls), 1)
        self.assertEqual(
            client.calls[0][0]["document"],
            find.tagged_document(find.split_lines(find.load_sample())),
        )

    def test_find_rejects_an_explicitly_blank_document_without_model_calls(self):
        client = FakeClient()
        self.use(client)
        for text in ("", " \t\r\n\u0085\u2028\u2003\x1f"):
            with self.subTest(text=text):
                payload = {"text": text, "queries": ["Hours?"]}
                status, _, raw = self.request("POST", "/api/find", json.dumps(payload), self.post_headers())
                self.assertEqual(status, 400)
                self.assertEqual(json.loads(raw)["error"], "Need a document and at least one query.")
        self.assertEqual(len(client.calls), 0)

    def test_play_rejects_composite_seeds_and_nontext_turns_without_spending(self):
        client = FakeClient()
        games = self.use(client).games = Games(client, words=[{"word": "owl", "category": "animal"}])
        for seed in ([], True, False, float("inf"), float("nan")):
            status, _, raw = self.request("POST", "/api/play/new", json.dumps({"seed": seed}), self.post_headers())
            self.assertEqual(status, 400, raw)
        game_id = games.new()["id"]
        for text in (None, 123, {}, []):
            with self.subTest(text=text):
                status, _, raw = self.request(
                    "POST", "/api/play/ask", json.dumps({"id": game_id, "text": text}), self.post_headers()
                )
                self.assertEqual(status, 400, raw)
        self.assertEqual(games.get(game_id)["turns"], [])
        self.assertEqual(client.calls, [])

    def test_play_reports_eviction_without_spending_or_revealing_the_secret(self):
        client = FakeClient()
        games = self.use(client).games = Games(client, words=[{"word": "owl", "category": "animal"}])
        with patch("jev.play.MAX_GAMES", 1):
            old = games.new()
            status, _, raw = self.request("POST", "/api/play/new", "{}", self.post_headers())
            self.assertEqual(status, 200, raw)
            self.assertNotEqual(json.loads(raw)["id"], old["id"])
            for action in ("ask", "giveup"):
                with self.subTest(action=action):
                    payload = json.dumps({"id": old["id"], "text": "Is it alive?", "expected_turn": 1})
                    status, _, raw = self.request("POST", f"/api/play/{action}", payload, self.post_headers())
                    self.assertEqual(status, 404, raw)
                    self.assertEqual(
                        json.loads(raw),
                        {"error": "This game is no longer available. Start a new game.", "reason": "game_missing"},
                    )
            self.assertEqual(client.calls, [])

    def test_pages_receive_session_token_and_security_headers(self):
        for path in PAGES:
            with self.subTest(path=path):
                status, headers, body = self.request("GET", path, headers={"If-None-Match": "*"})
                self.assertEqual(status, 200)
                self.assertIn('name="jev-csrf"', body.decode())
                self.assertIn(self.app.token, body.decode())
                self.assertEqual(headers["Content-Type"], "text/html; charset=utf-8")
                self.assertEqual(headers["Cache-Control"], "no-store")
                self.assertNotIn("ETag", headers)
                self.assertEqual(headers["X-Content-Type-Options"], "nosniff")
                csp = headers["Content-Security-Policy"]
                self.assertIn("script-src 'self'", csp)
                self.assertIn("style-src 'self';", csp)
                self.assertIn("require-trusted-types-for 'script'", csp)
                self.assertNotIn("unsafe", csp)
                self.assertIn("font-src 'none';", csp)

    def test_dataset_editor_routes_require_preview_and_make_no_calls_or_writes(self):
        questions = {"urgent": {"type": "noul", "instructions": "Is `text` urgent?"}}
        data = {"rows": [{"text": "new", "_expect": {"urgent": "invalid"}}], "questions": questions}

        def post(path, body):
            status, _, raw = self.request("POST", path, json.dumps(body), self.post_headers())
            return status, json.loads(raw)

        with (
            patch.object(self.app.client, "system_one", side_effect=AssertionError("No model call")),
            patch("jev.workbench.write_dataset", side_effect=AssertionError("No dataset write")),
        ):
            status, prepared = post("/api/workbench/dataset-edits/prepare", data)
            self.assertEqual(status, 200)
            edit = dict(
                data, context=prepared["context"], action="repair", items=[{"index": 0, "labels": {"urgent": False}}]
            )
            self.assertEqual(post("/api/workbench/dataset-edits/apply", edit)[0], 400)
            status, preview = post("/api/workbench/dataset-edits/preview", edit)
            self.assertEqual(status, 200)
            status, result = post("/api/workbench/dataset-edits/apply", dict(edit, token=preview["token"]))
            self.assertEqual(status, 200)
            self.assertIs(result["rows"][0]["_expect"]["urgent"], False)
            status, report = post("/api/workbench/preflight", data)
            self.assertEqual((status, report["findings"]), (200, []))
            status, report = post(
                "/api/workbench/draft/validate", {"state": "draft", "questions": questions, "images": {}}
            )
            self.assertEqual((status, report["questions"]), (200, 1))

    def test_dataset_health_is_read_only_and_needs_no_model(self):
        rows = [
            {"text": "same", "_expect": {"urgent": True}},
            {"text": "same", "_expect": {"urgent": False}, "_test": True},
            {"text": "other"},
        ]
        with (
            patch.object(self.app.client, "system_one", side_effect=AssertionError("No model call")),
            patch("jev.workbench.write_dataset", side_effect=AssertionError("No dataset write")),
        ):
            status, _, body = self.request(
                "POST",
                "/api/workbench/health",
                json.dumps({"rows": rows, "questions": {"urgent": {"type": "noul", "instructions": "Urgent?"}}}),
                self.post_headers(),
            )
        self.assertEqual(status, 200, body)
        report = json.loads(body)
        self.assertEqual(report["unique_inputs"], 2)
        self.assertEqual(report["duplicate_groups"], [{"rows": [1, 2]}])
        self.assertEqual(report["conflicts"], [{"rows": [1, 2], "question": "urgent"}])
        self.assertEqual(report["overlap"], [{"rows": [1, 2], "training": [1], "test": [2]}])
        self.assertNotIn("same", body.decode())
        status, _, body = self.request("POST", "/api/workbench/health", "{}", self.post_headers())
        self.assertEqual(status, 400, body)

    def test_dataset_health_slices_forward_the_selected_field(self):
        rows = [
            {"channel": "email", "text": "private input", "_expect": {"urgent": True}},
            {"channel": "email", "text": "private input", "_test": True},
            {"channel": "chat", "_expect": {"urgent": "invalid label"}},
        ]
        with (
            patch.object(self.app.client, "system_one", side_effect=AssertionError("No model call")),
            patch("jev.workbench.write_dataset", side_effect=AssertionError("No dataset write")),
        ):
            status, _, body = self.request(
                "POST",
                "/api/workbench/health",
                json.dumps(
                    {
                        "rows": rows,
                        "field": "channel",
                        "questions": {"urgent": {"type": "noul", "instructions": "Urgent?"}},
                    }
                ),
                self.post_headers(),
            )
        self.assertEqual(status, 200, body)
        report = json.loads(body)["by_slice"]
        self.assertEqual(report["field"], "channel")
        email = report["slices"][0]
        self.assertEqual((email["rows"], email["unique_inputs"]), (2, 1))
        self.assertEqual(email["tuning"]["questions"][0]["labeled"], 1)
        self.assertEqual(email["test"]["questions"][0]["missing"], 1)
        self.assertNotIn("private input", body.decode())
        self.assertNotIn("invalid label", body.decode())

    def test_browser_assets_are_served(self):
        for path in ("/css/app.css", "/js/dom.js", "/js/../css/app.css"):
            with self.subTest(path=path):
                status, headers, body = self.request("GET", path)
                self.assertEqual(status, 200)
                self.assertIn("charset=utf-8", headers["Content-Type"])
                self.assertTrue(body)

    def test_pages_arrive_with_their_top_bar_and_status(self):
        for path, label in (("/", None), ("/claims", "Claims"), ("/workbench", None)):
            with self.subTest(path=path):
                page = self.request("GET", path)[2].decode()
                self.assertEqual(page.count('<header class="topbar">'), 1)
                self.assertEqual(re.findall(r'<a href="([^"]+)" aria-current="page"', page), [path])
                self.assertEqual("<span>Demos / </span>%s</button>" % label in page, label is not None)
                inline = re.search(r'<script type="application/json" id="jev-status">(.*?)</script>', page)[1]
                self.assertEqual(json.loads(inline), call(self.app, "/api/status"))

    def test_inline_status_cannot_close_its_script_element(self):
        with patch.object(self.app, "status", return_value={"model": "</script><b>x"}):
            page = render_page(self.app, "/").decode()
        self.assertNotIn("</script><b>x", page)
        self.assertIn(r"\u003c/script>\u003cb>x", page)

    def test_versioned_assets_are_kept_by_the_browser_until_a_file_changes(self):
        with tempfile.TemporaryDirectory() as folder:
            static = Path(folder)
            (static / "css").mkdir()
            (static / "js").mkdir()
            (static / "secret.txt").write_text("not versioned")
            script = static / "js" / "a.js"
            script.write_text("1;")
            (static / "js" / "folder").mkdir()
            (static / "js" / "folder" / "b.js").write_text("2;")
            self.use(static=static)
            version, _ = read_assets(static)
            status, headers, body = self.request("GET", "/v/%s/js/a.js" % version)
            self.assertEqual((status, body), (200, b"1;"))
            self.assertEqual(headers["Cache-Control"], "private, max-age=31536000, immutable")
            # The version does not cover files in subfolders, so an edit to one would never reach a browser that kept it.
            self.assertEqual(self.request("GET", "/v/%s/js/folder/b.js" % version)[1]["Cache-Control"], "no-cache")
            self.assertEqual(self.request("GET", "/v/%s/secret.txt" % version)[0], 404)
            self.assertEqual(self.request("GET", "/v/%s/js/../../server.py" % version)[0], 404)

            script.write_text("changed;")
            self.assertNotEqual(read_assets(static)[0], version)
            status, headers, body = self.request("GET", "/v/%s/js/a.js" % version)
            self.assertEqual((status, body), (200, b"changed;"))
            self.assertEqual(headers["Cache-Control"], "no-cache", "an old page must not keep the new file")

    def test_status_reuses_git_checks_until_gitignore_changes(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            ignore = root / ".gitignore"
            ignore.write_text("")
            app = App(Settings(environ={}, env_file=root / ".env"))
            with patch("jev.envfile.preflight", wraps=envfile.preflight) as preflight:
                self.assertFalse(app.env_status()["can_save"])
                self.assertFalse(app.env_status()["can_save"])
                self.assertEqual(preflight.call_count, 1)
                ignore.write_text(".env\n")
                os.utime(ignore, (1, 1))
                self.assertTrue(app.env_status()["can_save"])
                self.assertEqual(preflight.call_count, 2)

    def test_responses_are_sent_without_waiting_for_an_acknowledgement(self):
        self.assertTrue(Handler.disable_nagle_algorithm)

    def test_static_assets_revalidate_on_a_persistent_http11_connection(self):
        with tempfile.TemporaryDirectory() as folder:
            static = Path(folder)
            asset = static / "asset.css"
            asset.write_bytes(b"body { color: red; }")
            self.use(static=static)
            with closing(http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)) as conn:
                conn.request("GET", "/asset.css")
                response = conn.getresponse()
                self.assertEqual((response.status, response.version), (200, 11))
                self.assertEqual(response.read(), asset.read_bytes())
                self.assertEqual(response.getheader("Cache-Control"), "no-cache")
                tag = response.getheader("ETag")
                self.assertRegex(tag, r'^"[0-9a-f]{64}"$')
                original_socket = conn.sock

                for condition in (tag, '"old", W/' + tag, "*"):
                    with self.subTest(condition=condition):
                        conn.request("GET", "/asset.css", headers={"If-None-Match": condition})
                        response = conn.getresponse()
                        self.assertEqual((response.status, response.read()), (304, b""))
                        self.assertIsNone(response.getheader("Content-Length"))
                        self.assertEqual(response.getheader("Cache-Control"), "no-cache")
                        self.assertEqual(response.getheader("ETag"), tag)
                        self.assertEqual(response.getheader("Content-Security-Policy"), CSP)

                asset.write_bytes(b"body { color: blue; }")
                conn.request("GET", "/asset.css", headers={"If-None-Match": tag})
                response = conn.getresponse()
                self.assertEqual((response.status, response.read()), (200, asset.read_bytes()))
                self.assertNotEqual(response.getheader("ETag"), tag)
                self.assertIs(conn.sock, original_socket)

    def test_direct_html_and_api_responses_do_not_revalidate(self):
        for path, expected_status in (("/workbench.html", 200), ("/api/status", 200), ("/api/absent", 404)):
            with self.subTest(path=path):
                conditional = {"If-None-Match": "*", "X-Jev-Token": self.app.token}
                status, headers, body = self.request("GET", path, headers=conditional)
                self.assertEqual(status, expected_status)
                self.assertTrue(body)
                self.assertEqual(headers["Cache-Control"], "no-store")
                self.assertNotIn("ETag", headers)

    def test_workbench_modules_are_served_as_javascript(self):
        # The Workbench page loads workbench.js, which imports its panels from static/js/workbench-*.js.
        modules = sorted(path.name for path in (STATIC / "js").glob("workbench*.js"))
        self.assertIn("workbench-state.js", modules)
        for name in modules:
            with self.subTest(module=name):
                status, headers, body = self.request("GET", "/js/" + name)
                self.assertEqual(status, 200)
                # Python 3.12+ names .js text/javascript; older versions may say application/javascript.
                self.assertRegex(headers["Content-Type"], r"^(text|application)/javascript; charset=utf-8$")
                self.assertIn("script-src 'self'", headers["Content-Security-Policy"])
                self.assertTrue(body)

    def test_foreign_host_is_rejected(self):
        for path in ("/", "/css/app.css"):
            with self.subTest(path=path):
                status, _, body = self.request("GET", path, headers={"Host": "attacker.example", "If-None-Match": "*"})
                self.assertEqual(status, 403)
                self.assertEqual(json.loads(body)["reason"], "host")

    def test_static_content_type_cannot_inject_headers_or_body(self):
        with tempfile.TemporaryDirectory() as folder:
            static = Path(folder)
            asset = b"body { color: green; }"
            (static / "asset.css").write_bytes(asset)
            for newline in ("\r\n", "\r", "\n"):
                with self.subTest(newline=newline):
                    content_type = "text/css" + newline + "X-Injected: yes" + newline * 2 + "injected body"
                    self.use(static=static)
                    with patch("mimetypes.guess_type", return_value=(content_type, None)):
                        status, headers, body = self.request("GET", "/asset.css")
                    self.assertEqual(status, 200)
                    self.assertNotIn("X-Injected", headers)
                    self.assertEqual(headers["Content-Type"], "text/cssX-Injected: yesinjected body; charset=utf-8")
                    self.assertEqual(headers["Content-Length"], str(len(asset)))
                    self.assertEqual(headers["Cache-Control"], "no-cache")
                    self.assertEqual(body, asset)

    def test_post_without_session_token_is_rejected(self):
        status, headers, body = self.request(
            "POST", "/api/workbench/export", "{}", {"Content-Type": "application/json"}
        )
        self.assertEqual(status, 403)
        self.assertEqual(headers["Connection"], "close")
        self.assertEqual(json.loads(body)["reason"], "token")

    def test_non_ascii_session_token_gets_a_403_response(self):
        # http.client sends the header as Latin-1 bytes, which the server decodes back to "é".
        status, _, body = self.request(
            "POST", "/api/workbench/export", "{}", self.post_headers(**{"X-Jev-Token": "\xe9" * 8})
        )
        self.assertEqual(status, 403)
        self.assertEqual(json.loads(body)["reason"], "token")

    def test_invalid_content_lengths_are_rejected_without_reading_body(self):
        for length in ("not-a-number", "-1"):
            with self.subTest(length=length):
                status, headers, body = self.request(
                    "POST", "/api/workbench/export", headers=self.post_headers(**{"Content-Length": length})
                )
                self.assertEqual(status, 400)
                self.assertEqual(headers["Connection"], "close")
                self.assertIn("Content-Length", json.loads(body)["error"])

    def test_oversized_body_is_rejected_without_reading_it(self):
        status, headers, body = self.request(
            "POST",
            "/api/workbench/export",
            headers=self.post_headers(**{"Content-Length": str(self.app.max_body_bytes + 1)}),
        )
        self.assertEqual(status, 400)
        self.assertEqual(headers["Connection"], "close")
        self.assertEqual(json.loads(body)["error"], "Request body too large")

    def test_unsupported_transfer_encoding_closes_the_connection(self):
        status, headers, body = self.request(
            "POST", "/api/workbench/export", headers=self.post_headers(**{"Transfer-Encoding": "chunked"})
        )
        self.assertEqual(status, 400)
        self.assertEqual(headers["Connection"], "close")
        self.assertEqual(json.loads(body)["error"], "Transfer-Encoding is not supported")

    def test_incomplete_body_closes_the_connection(self):
        with closing(http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)) as conn:
            conn.request("POST", "/api/workbench/export", "{}", self.post_headers(**{"Content-Length": "3"}))
            conn.sock.shutdown(socket.SHUT_WR)
            response = conn.getresponse()
            self.assertEqual(response.status, 400)
            self.assertEqual(response.getheader("Connection"), "close")
            self.assertEqual(json.loads(response.read())["error"], "Incomplete request body")

    def test_non_object_json_body_is_rejected(self):
        status, _, body = self.request("POST", "/api/workbench/export", "[]", self.post_headers())
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body)["error"], "Body must be a JSON object")

    def test_invalid_json_bodies_are_rejected(self):
        # A body nested deeper than the JSON decoder recurses is invalid input, not a server error.
        for label, body in (("unfinished", "{"), ("not UTF-8", b"\xff"), ("nested too deep", "[" * 100_000)):
            with self.subTest(body=label):
                status, _, response = self.request("POST", "/api/workbench/export", body, self.post_headers())
                self.assertEqual(status, 400)
                self.assertTrue(
                    json.loads(response)["error"].startswith("Body must be valid JSON"),
                    json.loads(response)["error"],
                )

    def test_internal_key_value_and_type_errors_are_server_errors(self):
        route_key = ("POST", "/api/workbench/export")
        for error_type in (KeyError, ValueError, TypeError):
            with self.subTest(error_type=error_type.__name__):

                def fail(_app, _body):
                    raise error_type("x")

                with patch.dict(ROUTES, {route_key: fail}), patch("traceback.print_exception"):
                    status, _, response = self.request("POST", route_key[1], "{}", self.post_headers())
                self.assertEqual(status, 500)
                self.assertTrue(
                    json.loads(response)["error"].startswith("Server error"),
                    json.loads(response)["error"],
                )

    def test_malformed_pure_code_inputs_are_rejected(self):
        cases = (
            ("/api/shield/rescore", {}),
            ("/api/shield/rescore", {"answers": {}, "fact": {}}),
            ("/api/claims/decide", {}),
            ("/api/claims/decide", {"answers": {}, "facts": {}}),
            ("/api/autopilot/resolve", {"id": "missing"}),
            ("/api/autopilot/resolve", {"id": []}),
            ("/api/workbench/pictures/load", {"names": [{}]}),
        )
        for path, payload in cases:
            with self.subTest(path=path, payload=payload):
                status, _, response = self.request("POST", path, json.dumps(payload), self.post_headers())
                self.assertNotEqual(status, 200, response)
                self.assertEqual(status, 400, response)

        for messages in (True, False, 0, ""):
            with (
                self.subTest(messages=messages),
                patch.object(self.app.client, "system_one", side_effect=AssertionError) as system_one,
            ):
                status, _, response = self.request(
                    "POST", "/api/shield/batch", json.dumps({"messages": messages}), self.post_headers()
                )
                self.assertEqual(status, 400, response)
                system_one.assert_not_called()

    def test_export_works_without_a_model_call(self):
        payload = json.dumps(
            {
                "state": "A synthetic ticket",
                "questions": {"urgent": {"type": "noul", "instructions": "Is the ticket urgent?"}},
            }
        )
        with patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected API call")):
            status, _, body = self.request("POST", "/api/workbench/export", payload, self.post_headers())
        self.assertEqual(status, 200)
        self.assertEqual(set(json.loads(body)), {"python", "javascript", "curl"})

    def test_build_run_and_export_reject_a_changed_model(self):
        payload = json.dumps(
            {
                "state": "A synthetic ticket",
                "questions": {"urgent": {"type": "noul", "instructions": "Is the ticket urgent?"}},
                "expected_model": f"{self.app.client.model}-different",
            }
        )
        with patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected API call")):
            for action in ("run", "export"):
                with self.subTest(action=action):
                    status, _, body = self.request("POST", f"/api/workbench/{action}", payload, self.post_headers())
                    self.assertEqual(status, 400)
                    self.assertIn("The selected model changed", json.loads(body)["error"])

    def test_saved_test_updates_images_and_deletion_require_the_opened_revision(self) -> None:
        url = "/api/workbench/items"
        spec = {
            "name": "Photo",
            "state": {"photo": "photo-1"},
            "questions": {"damaged": {"type": "noul", "instructions": "Is the bag damaged?"}},
            "images": {"photo-1": {"sample": "intact-bag"}},
        }

        def post(path: str, data: dict, expected_status: int = 200) -> dict:
            status, _, raw = self.request("POST", url + path, json.dumps(data), self.post_headers())
            self.assertEqual(status, expected_status, raw)
            return json.loads(raw)

        with tempfile.TemporaryDirectory() as folder, patch.object(workbench, "WORKBENCH_DIR", Path(folder)):
            first = post("", spec)["item"]
            opened = {"id": first["id"], "expected_revision": first["revision"]}
            changed = {"photo-1": {"sample": "torn-bag"}}
            second = post("", dict(spec, images=changed, **opened))["item"]
            self.assertNotEqual(first["revision"], second["revision"])
            self.assertEqual(json.loads(self.request("GET", url)[2])["items"], [second])
            path = Path(folder) / "photo.json"
            current = path.read_text()
            self.assertNotIn("revision", json.loads(current))
            self.assertNotIn("expected_revision", json.loads(current))

            with patch.object(workbench, "_store_images") as store:
                for revision in (first["revision"], None):
                    stale = dict(opened, expected_revision=revision)
                    for action in ("", "/images", "/delete"):
                        with self.subTest(action=action, revision=revision):
                            error = post(action, dict(spec, **stale), 400)
                            self.assertEqual(error["reason"], "saved_test_changed")
                            self.assertEqual(path.read_text(), current)
                store.assert_not_called()

            latest = dict(opened, expected_revision=second["revision"])
            self.assertEqual(post("/images", latest)["images"], changed)
            self.assertTrue(post("/delete", latest)["deleted"])
            self.assertEqual(post("", dict(spec, **latest), 400)["reason"], "saved_test_changed")
            self.assertFalse(path.exists())

    def test_saved_test_selection_rejects_changed_or_missing_tests_before_spending(self) -> None:
        questions = {"urgent": {"type": "noul", "instructions": "Is this urgent?"}}
        with (
            tempfile.TemporaryDirectory() as folder,
            patch.object(workbench, "WORKBENCH_DIR", Path(folder)),
            patch.object(self.app.client, "system_one", wraps=FakeClient().system_one) as system_one,
        ):
            for name in ("one", "two", "other"):
                workbench.save_item({"name": name, "state": name, "questions": questions})
            revisions = {item["id"]: item["revision"] for item in call(self.app, "/api/workbench/items")["items"]}
            selection = {"kind": "items", "ids": ["one", "two"], "expected_revisions": revisions}
            preview = call(self.app, "/api/workbench/estimate", selection)
            self.assertEqual(preview["calls"], 2)
            run = dict(selection, preview_revision=preview["preview_revision"])
            for invalid in (None, {}, {"one": revisions["one"], "two": None}):
                with self.subTest(invalid=invalid), self.assertRaises(workbench.SavedTestChanged):
                    call(self.app, "/api/workbench/items/run", dict(run, expected_revisions=invalid))
            with self.assertRaises(workbench.WorkbenchError):
                call(self.app, "/api/workbench/items/run", dict(run, ids=[]))
            system_one.assert_not_called()

            workbench.delete_item("other")
            self.assertEqual(
                [row["id"] for row in call(self.app, "/api/workbench/items/run", run)["runs"]], ["one", "two"]
            )
            self.assertEqual(system_one.call_count, 2)
            system_one.reset_mock()
            workbench.save_item({"id": "two", "state": "changed", "questions": questions})
            fresh = {item["id"]: item["revision"] for item in call(self.app, "/api/workbench/items")["items"]}
            with self.assertRaisesRegex(BadRequest, "changed after the spend preview"):
                call(self.app, "/api/workbench/items/run", dict(run, expected_revisions=fresh))
            for change in ("edited", "deleted"):
                if change == "deleted":
                    workbench.delete_item("two")
                with self.subTest(change=change):
                    with self.assertRaises(workbench.SavedTestChanged):
                        call(self.app, "/api/workbench/estimate", selection)
                    with self.assertRaises(workbench.SavedTestChanged):
                        call(self.app, "/api/workbench/items/run", run)
            system_one.assert_not_called()

    def test_saved_test_with_invalid_expectations_can_be_repaired_without_spend(self):
        items_url = "/api/workbench/items"
        spec = {
            "id": "legacy",
            "name": "Legacy",
            "state": "Synthetic ticket",
            "questions": {"urgent": {"type": "noul", "instructions": "Is this urgent?"}},
            "expect": {"urgent": {"min": float("nan")}},
        }

        def post(path, data):
            status, _, raw = self.request("POST", path, json.dumps(data), self.post_headers())
            return status, json.loads(raw)

        with (
            tempfile.TemporaryDirectory() as folder,
            patch.object(workbench, "WORKBENCH_DIR", Path(folder)),
            patch.object(self.app.client, "system_one") as call,
        ):
            path = Path(folder) / "legacy.json"
            original = json.dumps(spec)
            path.write_text(original)
            status, _, raw = self.request("GET", items_url)
            self.assertEqual(status, 200)
            (listed,) = json.loads(raw, parse_constant=self.fail)["items"]
            self.assertEqual(listed["revision"], workbench.items_revision([spec]))
            repair = listed["expectation_repair"]
            self.assertIn("finite number", repair["error"])
            self.assertIn("NaN", repair["text"])

            selection = {"ids": ["legacy"]}
            status, preview = post("/api/workbench/estimate", dict(selection, kind="items"))
            self.assertEqual((status, preview["calls"], preview["usd"]), (200, 0, 0))
            previewed_run = dict(selection, preview_revision=preview["preview_revision"])
            status, report = post(items_url + "/run", previewed_run)
            self.assertEqual((status, report["failed"]), (200, 1))
            self.assertEqual(report["runs"][0]["error"], repair["error"])

            status, collision = post(items_url, dict(spec, id=None, expect={}))
            self.assertEqual(status, 400)
            self.assertIn("different test name", collision["error"])
            status, invalid = post(items_url, dict(spec, expect={"urgent": {"minimum": 0.5}}))
            self.assertEqual(status, 400)
            self.assertIn("supported noul check", invalid["error"])
            self.assertEqual(path.read_text(), original)
            fixed = {"urgent": {"min": 0.5}}
            status, saved = post(items_url, dict(spec, expect=fixed, expected_revision=listed["revision"]))
            self.assertEqual(status, 200)
            self.assertEqual(saved["item"]["expect"], fixed)
            status, stale = post(items_url + "/run", previewed_run)
            self.assertEqual(status, 400)
            self.assertIn("saved tests changed after the spend preview", stale["error"])
            status, preview = post("/api/workbench/estimate", dict(selection, kind="items"))
            self.assertEqual((status, preview["calls"]), (200, 1))
            self.assertNotEqual(preview["preview_revision"], previewed_run["preview_revision"])
        call.assert_not_called()

    def test_dataset_bundle_routes_roundtrip_without_model_calls(self):
        with (
            tempfile.TemporaryDirectory() as folder,
            patch.object(workbench, "WORKBENCH_DIR", Path(folder)),
            patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected API call")),
        ):
            workbench.save_dataset(
                {
                    "name": "Portable tickets",
                    "rows": [
                        {"text": "A ticket", "_expect": {"urgent": True}},
                        {"text": "Another ticket", "_expect": {"urgent": False}, "_test": True},
                    ],
                    "questions": {"urgent": {"type": "noul", "instructions": "Is it urgent?"}},
                }
            )

            def post(action, payload):
                status, _, body = self.request(
                    "POST", "/api/workbench/datasets/bundle/" + action, json.dumps(payload), self.post_headers()
                )
                return status, json.loads(body)

            status, exported = post("export", {"id": "portable-tickets"})
            self.assertEqual(status, 200)
            status, preview = post("preview", {"data": exported["data"]})
            self.assertEqual(status, 200)
            self.assertEqual(preview["dataset"]["rows"][0]["_expect"], {"urgent": True})
            self.assertEqual(preview["dataset"]["rows"][1], {"text": "Another ticket", "_test": True})
            self.assertEqual(preview["summary"]["test"]["labeled"], 1)
            status, imported = post("import", {"data": exported["data"], "name": "Imported tickets"})
            self.assertEqual(status, 200)
            self.assertEqual(imported["dataset"]["id"], "imported-tickets")
            self.assertEqual(workbench.load_dataset("imported-tickets")["rows"][1]["_expect"], {"urgent": False})
            spec = {"data": exported["data"], "name": "Imported tickets"}
            status, _ = post("import", spec)
            self.assertEqual(status, 400)
            status, _ = post("import", dict(spec, replace=True, preview_revision=preview["revision"]))
            self.assertEqual(status, 400)
            status, renamed = post("preview", spec)
            self.assertEqual(status, 200)
            self.assertEqual(renamed["dataset"]["id"], "imported-tickets")
            status, _ = post("import", dict(spec, replace=True, preview_revision=renamed["revision"]))
            self.assertEqual(status, 200)
            status, _ = post("preview", {"data": "not a zip"})
            self.assertEqual(status, 400)

    def test_dataset_history_routes_preview_and_restore_without_model_calls(self):
        questions = {"urgent": {"type": "noul", "instructions": "Is it urgent?"}}
        with (
            tempfile.TemporaryDirectory() as folder,
            patch.object(workbench, "WORKBENCH_DIR", Path(folder)),
            patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected API call")),
        ):
            workbench.save_dataset(
                {
                    "name": "Tickets",
                    "notes": "first",
                    "questions": questions,
                    "rows": [{"text": "private input", "_expect": {"urgent": "secret-label"}}],
                }
            )
            workbench.save_dataset({"name": "Tickets", "notes": "second", "rows": ["other"]})

            def post(path, payload, headers=None):
                status, _, body = self.request(
                    "POST",
                    "/api/workbench/datasets/history" + path,
                    json.dumps(payload),
                    headers or self.post_headers(),
                )
                return status, json.loads(body)

            status, listed = post("", {"id": "tickets"})
            self.assertEqual(status, 200, listed)
            [entry] = listed["revisions"]
            self.assertEqual((entry["rows"], entry["labeled"], entry["questions"]), (1, 1, ["urgent"]))
            self.assertNotIn("secret-label", json.dumps(listed))
            status, preview = post("/preview", {"id": "tickets", "revision": entry["revision"]})
            self.assertEqual(status, 200, preview)
            self.assertEqual((preview["restoring"], preview["questions_changed"]), (entry["revision"], True))
            self.assertNotIn("secret-label", json.dumps(preview))
            restore = {"id": "tickets", "revision": entry["revision"], "preview_revision": preview["revision"]}
            status, _ = post("/restore", restore, {"Content-Type": "application/json"})
            self.assertEqual(status, 403, "restoring needs the session token")
            status, stale = post("/restore", dict(restore, preview_revision="0" * 64))
            self.assertEqual(status, 400)
            self.assertIn("Preview the restore again", stale["error"])
            kept = Path(folder, "datasets", ".history", "tickets", entry["revision"] + ".json")
            raw = json.loads(kept.read_text())
            raw["guidelines"] = {"gone": {"note": "for a question the revision lacks"}}
            kept.write_text(json.dumps(raw))
            status, restored = post("/restore", restore)
            self.assertEqual(status, 200, restored)
            self.assertIn("gone", " ".join(restored["guidelines_dropped"]), "drops reach the page")
            self.assertEqual(workbench.load_dataset("tickets")["notes"], "first")
            status, again = post("/restore", restore)
            self.assertEqual(status, 400, "a used preview is stale")
            status, _ = post("", {"id": "../.env"})
            self.assertEqual(status, 400)
            self.request("POST", "/api/workbench/datasets/delete", json.dumps({"id": "tickets"}), self.post_headers())
            status, _, body = self.request("GET", "/api/workbench/datasets/history/deleted")
            self.assertEqual((status, [d["id"] for d in json.loads(body)["datasets"]]), (200, ["tickets"]))
            status, _, body = self.request("GET", "/api/workbench/datasets")
            self.assertEqual(json.loads(body)["datasets"], [])

    def test_static_traversal_cannot_read_sibling_with_matching_prefix(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            static = root / "static"
            static.mkdir()
            sibling = root / "static-private"
            sibling.mkdir()
            (sibling / "private.txt").write_text("private fixture")
            self.use(static=static)
            status, _, body = self.request("GET", "/../static-private/private.txt")
        self.assertEqual(status, 404)
        self.assertNotIn(b"private fixture", body)

    def test_static_symlink_cannot_read_outside_directory(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            static = root / "static"
            static.mkdir()
            private = root / "private.txt"
            private.write_text("private fixture")
            (static / "linked.txt").symlink_to(private)
            self.use(static=static)
            status, _, body = self.request("GET", "/linked.txt")
        self.assertEqual(status, 404)
        self.assertNotIn(b"private fixture", body)

    def test_static_traversal_cannot_read_parent_directory(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            static = root / "static"
            static.mkdir()
            (root / "private.txt").write_text("private fixture")
            self.use(static=static)
            status, _, body = self.request("GET", "/../private.txt")
        self.assertEqual(status, 404)
        self.assertNotIn(b"private fixture", body)

    def test_static_symlink_within_directory_is_served(self):
        with tempfile.TemporaryDirectory() as folder:
            static = Path(folder) / "static"
            static.mkdir()
            asset = static / "asset.css"
            asset.write_text("body { color: green; }")
            (static / "linked.css").symlink_to(asset)
            self.use(static=static)
            status, headers, body = self.request("GET", "/linked.css")
        self.assertEqual(status, 200)
        self.assertEqual(headers["Content-Type"], "text/css; charset=utf-8")
        self.assertEqual(body, b"body { color: green; }")

    def test_shield_batch_keeps_results_when_one_call_fails(self):
        messages = [
            {"id": "a", "from_name": "A", "from_email": "a@example.com", "subject": "One", "body": "Hello"},
            {"id": "b", "from_name": "B", "from_email": "b@example.com", "subject": "Two", "body": "Hello"},
        ]

        def fake(_client, message, _vendors, _weights, policy):
            self.assertEqual(policy, {"review_at": 0.4})
            if message["id"] == "a":
                raise JevError("slow down", status=429)
            return {"meta": {"cost_usd": 0.01, "input_tokens": 4}, "answers": {}, "fact": {}, "verdict": {}}

        with patch.object(shield, "check", side_effect=fake):
            out = call(self.app, "/api/shield/batch", {"messages": messages, "policy": {"review_at": 0.4}})
        self.assertEqual([r["id"] for r in out["results"]], ["a", "b"])
        self.assertEqual(out["results"][0]["status"], 429)
        self.assertEqual(out["completed"], 1)
        self.assertIsNone(out["stopped"])
        self.assertAlmostEqual(out["total_cost_usd"], 0.01)

    def test_shield_batch_counts_usage_for_incomplete_successful_response(self):
        client = FakeClient(input_tokens=50)
        ask = client.system_one

        def partial(state, questions):
            result = ask(state, questions)
            if state["message"]["subject"] == "Incomplete":
                del result.answers["harm_if_obeyed"]
            return result

        messages = [{"id": "a", "subject": "Incomplete"}, {"id": "b", "subject": "Complete"}]
        self.use(client)
        with patch.object(client, "system_one", side_effect=partial):
            out = call(self.app, "/api/shield/batch", {"messages": messages})
        failed, complete = out["results"]
        self.assertEqual((failed["status"], out["completed"], out["total_input_tokens"]), (502, 1, 100))
        self.assertEqual((failed["meta"]["input_tokens"], failed["meta"]["latency_ms"]), (50, 12))
        self.assertNotIn("answers", failed)
        self.assertNotIn("verdict", failed)
        self.assertEqual(out["total_cost_usd"], failed["meta"]["cost_usd"] + complete["meta"]["cost_usd"])

    def test_shield_rejects_non_object_policy_before_model_calls(self):
        message = {"id": "a", "subject": "One"}
        client = FakeClient()
        self.use(client)
        with self.assertRaisesRegex(ShieldError, "policy must be an object"):
            call(self.app, "/api/shield", {"message": message, "policy": "invalid"})
        batch = call(self.app, "/api/shield/batch", {"messages": [message], "policy": ["invalid"]})
        self.assertEqual(batch["results"], [{"id": "a", "error": "policy must be an object", "status": 400}])
        self.assertEqual(client.calls, [])

    def test_malformed_shield_weights_and_claims_policy_fail_before_model_calls(self):
        message = {"id": "a", "subject": "One", "body": "Hello"}
        client = FakeClient()
        vendors = self.app.world.state["vendors"]
        judged = fake_answers(shield.questions(vendors))
        rescore = {"answers": judged, "fact": shield.facts(message, judged, vendors)}
        self.assertIn("verdict", call(self.app, "/api/shield/rescore", rescore))
        shield_cases = (
            ({"weights": ["pressure"]}, "weights must be an object"),
            ({"weights": {"pressure": "high"}}, "weights.pressure must be a number"),
            ({"weights": {"pressure": True}}, "weights.pressure must be a number"),
            ({"policy": {"review_at": None}}, "policy.review_at must be a number"),
            ({"policy": {"quarantine_at": float("nan")}}, "policy.quarantine_at must be a number"),
            ({"weights": {"pressure": 10**400}}, "weights.pressure must be a number"),  # too large for a float
        )
        claim = {"order": "A-1041", "image": {"sample": "torn-bag"}, "note": "The bag arrived torn"}
        answers = fake_answers(claims.questions(with_box=False))
        decided = {"answers": answers, "facts": claims.order_facts(self.app.world, "A-1041")}
        self.use(client)
        for settings, error in shield_cases:
            with self.subTest(settings=settings):
                # Over HTTP: a 400 with the reason, where the paid call used to end in a 500.
                status, _, response = self.request(
                    "POST", "/api/shield", json.dumps(dict(settings, message=message)), self.post_headers()
                )
                self.assertEqual((status, json.loads(response)["error"]), (400, error))
                batch = call(self.app, "/api/shield/batch", dict(settings, messages=[message]))
                self.assertEqual(batch["results"], [{"id": "a", "error": error, "status": 400}])
                # Rescoring makes no call, but took any numbers: 10**400 was a 500 and NaN gave a NaN risk.
                status, _, response = self.request(
                    "POST", "/api/shield/rescore", json.dumps(dict(settings, **rescore)), self.post_headers()
                )
                self.assertEqual((status, json.loads(response)["error"]), (400, error))
        for policy in (["damage_yes"], "strict"):
            with self.subTest(policy=policy):
                for path, body in (("/api/claims/check", claim), ("/api/claims/decide", decided)):
                    status, _, response = self.request(
                        "POST", path, json.dumps(dict(body, policy=policy)), self.post_headers()
                    )
                    self.assertEqual((status, json.loads(response)["error"]), (400, "policy must be an object"))
        self.assertEqual(client.calls, [])

    def test_rescoring_answers_with_numbers_too_large_for_a_float_is_a_bad_request(self):
        # Rescoring reads answers the page kept from an earlier call. A JSON integer too large for a float in one was a
        # 500.
        vendors = self.app.world.state["vendors"]
        message = {"subject": "One", "body": "Hello", "from_email": "a@harbor.example"}
        judged = fake_answers(shield.questions(vendors))
        fact = shield.facts(message, judged, vendors)
        claim_answers = fake_answers(claims.questions(with_box=False))
        facts = claims.order_facts(self.app.world, "A-1041")
        huge = 10**400
        pressure = dict(judged, pressure=dict(judged["pressure"], score=huge))
        sure = {qid: dict(answer, confidence=huge) for qid, answer in claim_answers.items()}
        for path, body in (
            ("/api/shield/rescore", {"answers": pressure, "fact": fact}),
            ("/api/shield/rescore", {"answers": judged, "fact": dict(fact, claimed_identity_prob=huge)}),
            ("/api/claims/decide", {"answers": sure, "facts": facts}),
        ):
            with self.subTest(path=path):
                status, _, response = self.request("POST", path, json.dumps(body), self.post_headers())
                self.assertIn(status, (200, 400), response)

    def test_claims_policy_numbers_too_large_for_a_float_use_the_default(self):
        # As in Counter and Reviews, a value that is no usable number keeps the default. It used to be a 500, after the
        # paid call for a check.
        claim = {"order": "A-1041", "image": {"sample": "torn-bag"}, "note": "The bag arrived torn"}
        answers = fake_answers(claims.questions(with_box=False))
        decided = {"answers": answers, "facts": claims.order_facts(self.app.world, "A-1041")}
        policy = {"auto_limit_usd": 10**400}
        self.use(FakeClient())
        for path, body in (("/api/claims/check", claim), ("/api/claims/decide", decided)):
            with self.subTest(path=path):
                body = json.dumps(dict(body, policy=policy))
                status, _, response = self.request("POST", path, body, self.post_headers())
                self.assertEqual(status, 200, response)
                limit = json.loads(response)["policy"]["auto_limit_usd"]
                self.assertEqual(limit, claims.DEFAULT_POLICY["auto_limit_usd"])

    def test_malformed_messages_fail_before_model_calls(self):
        client = FakeClient()
        self.use(client)
        good = {"id": "a", "from_name": "A", "from_email": "a@example.com", "subject": "One", "body": "Hello"}
        cases = (
            ("Hello", None, "message must be an object"),
            (dict(good, id="b", from_email=5), "b", "message.from_email must be text"),
            (dict(good, id="b", from_email=None), "b", "message.from_email must be text"),
            (dict(good, id="b", subject=["One"]), "b", "message.subject must be text"),
        )
        for message, message_id, error in cases:
            with self.subTest(message=message):
                # A 400 before the call, where the paid call used to end in a 500.
                for path in ("/api/shield", "/api/autopilot/process"):
                    body = json.dumps({"message": message})
                    status, _, response = self.request("POST", path, body, self.post_headers())
                    self.assertEqual((status, json.loads(response)["error"]), (400, error))
                self.assertEqual(client.calls, [])
                # One such message in a batch used to lose every result after all the calls were paid for.
                batch = call(self.app, "/api/shield/batch", {"messages": [good, message]})
                self.assertEqual(batch["results"][1], {"id": message_id, "error": error, "status": 400})
                self.assertEqual((batch["completed"], len(client.calls)), (1, 1))
                client.calls.clear()
        for attachments, error in (
            ("torn-bag", "message.attachments must be a list of objects."),
            (["torn-bag"], "message.attachments must be a list of objects."),
            ([{"sample": ["torn-bag"]}], "message.attachments[0].sample must be text."),
        ):
            with self.subTest(attachments=attachments):
                message = dict(good, id="c", attachments=attachments)
                status, response = self.autopilot_request("process", {"message": message})
                self.assertEqual((status, response["error"]), (400, error))
        self.assertEqual(client.calls, [])

    def test_non_text_commands_are_rejected_without_model_calls(self):
        client = FakeClient()
        self.use(client)
        for path in ("/api/hello", "/api/dispatch"):
            for text in (True, 5, ["Refund A-1041"], {"text": "Refund A-1041"}):
                with self.subTest(path=path, text=text):
                    status, _, response = self.request("POST", path, json.dumps({"text": text}), self.post_headers())
                    self.assertEqual((status, json.loads(response)["error"]), (400, "text must be a string"))
        self.assertEqual(client.calls, [])

    def test_wrong_typed_fields_get_an_answer_and_an_error_spends_nothing(self):
        """Each field a POST route reads, alone and of the wrong type: never a 500, and never a 400 after a call."""
        sent = []

        def post(_client, payload):
            sent.append(payload)
            answers = fake_answers(payload["questions"])
            return {"model": "jev-1.14.0", "answers": answers, "usage": {"input_tokens": 1}}

        class Reads(dict):
            """An empty body that records the fields a route asks it for."""

            names: list = []

            def get(self, name, default=None):
                self.names.append(name)
                return super().get(name, default)

            def __getitem__(self, name):
                self.names.append(name)
                return super().__getitem__(name)

            def __contains__(self, name):
                self.names.append(name)
                return super().__contains__(name)

        models = {"models": [{"name": "jev-latest"}]}
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        with (
            patch.object(workbench, "WORKBENCH_DIR", Path(folder.name)),
            patch.object(JevClient, "_post_system_one", post),
            patch.object(JevClient, "models", lambda _client: models),
            patch("traceback.print_exception"),
        ):
            # One saved test, so that a selection of saved tests is read.
            questions = {"q": {"type": "noul", "instructions": "Is it?"}}
            workbench.save_item({"name": "one", "state": "one", "questions": questions})
            for (method, path), route in ROUTES.items():
                if method != "POST":
                    continue
                app = self.use(environ={"TYPESAFE_API_KEY": "sk-test"})
                app.client.guard = SpendGuard(budget_usd=100, rpm=0)
                Reads.names = []
                with suppress(Exception):
                    route(app, Reads())
                for name in dict.fromkeys(Reads.names):
                    for value in (None, True, False, 0, 5, "", "x", [], [1], {}, {"a": 1}):
                        sent.clear()
                        try:
                            route(app, {name: value})
                        except Exception as err:  # noqa: BLE001
                            with self.subTest(path=path, name=name, value=value):
                                self.assertNotEqual(error_response(err).status, 500, repr(err))
                                self.assertEqual(len(sent), 0, "a call before %r" % err)

    def test_a_falsy_unsaved_item_is_refused_instead_of_running_every_saved_test(self):
        client = FakeClient()
        self.use(client)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        with patch.object(workbench, "WORKBENCH_DIR", Path(folder.name)):
            questions = {"q": {"type": "noul", "instructions": "Is it?"}}
            workbench.save_item({"name": "one", "state": "one", "questions": questions})
            for item in (False, 0, "", [], {}):
                with self.subTest(item=item):
                    status, _, response = self.request(
                        "POST", "/api/workbench/items/run", json.dumps({"item": item}), self.post_headers()
                    )
                    self.assertEqual(status, 400, response)
            with self.assertRaisesRegex(BadRequest, "saved tests or an unsaved request"):
                call(self.app, "/api/workbench/items/run", {"item": False, "expected_revisions": {}})
        self.assertEqual(client.calls, [])

    def test_dispatch_reset_during_model_read_invalidates_the_plan(self):
        def reset_world(state, questions):
            call(self.app, "/api/dispatch/reset", {})
            return {"tool": "create_task"}

        self.use(FakeClient(reset_world))
        with self.assertRaisesRegex(ApprovalError, "reset"):
            call(self.app, "/api/dispatch", {"text": "Create a task to restock", "execute": True})
        self.assertFalse(self.app.approvals._previews)

    def test_dispatch_late_request_cannot_replace_the_newer_preview(self):
        older = {"text": "Create a task to count coffee.", "editor": "same-tab", "sequence": 1}
        newer = dict(older, text="Create a task to restock coffee.", sequence=2)
        client = FakeClient(lambda state, questions: {"tool": "create_task"})
        self.use(client)
        current = call(self.app, "/api/dispatch", newer)
        with self.assertRaisesRegex(ApprovalError, "newer"):
            call(self.app, "/api/dispatch", older)
        plan = current["plan"]
        payload = {
            "editor": newer["editor"],
            "generation": current["generation"],
            "preview": current["preview"],
            "tool": plan["tool"],
            "exec_args": plan["exec_args"],
        }
        tampered = dict(payload, exec_args=dict(plan["exec_args"], text=older["text"]))
        with self.assertRaisesRegex(ApprovalError, "not approved"):
            call(self.app, "/api/dispatch/execute", tampered)
        out = call(self.app, "/api/dispatch/execute", payload)
        self.assertEqual([task["text"] for task in out["world"]["tasks"]], [newer["text"]])
        with self.assertRaisesRegex(ApprovalError, "not approved"):
            call(self.app, "/api/dispatch/execute", payload)
        with self.assertRaisesRegex(ApprovalError, "newer"):
            call(self.app, "/api/dispatch", older)
        self.assertEqual(len(client.calls), 1)

    def test_dispatch_keeps_active_approvals_when_spent_sequences_fill_the_cache(self):

        def choose(state, _questions):
            if "fail" in state["request"]:
                raise JevError("Unanswered test command")
            return {"tool": "create_task"}

        self.use(FakeClient(choose))
        text = "Create a task to restock coffee."
        active = call(self.app, "/api/dispatch", {"text": text, "editor": "older-tab", "sequence": 1})
        for index in range(256):
            body = {"text": text, "editor": f"other-{index}", "sequence": 1, "execute": True}
            if index % 2:
                with self.assertRaises(JevError):
                    call(self.app, "/api/dispatch", dict(body, text="Create a task to fail."))
            else:
                self.assertIn("executed", call(self.app, "/api/dispatch", body))

        approved = call(
            self.app,
            "/api/dispatch/execute",
            {
                "editor": "older-tab",
                "generation": active["generation"],
                "preview": active["preview"],
                "tool": active["plan"]["tool"],
                "exec_args": active["plan"]["exec_args"],
            },
        )
        self.assertEqual(len(approved["world"]["tasks"]), 129)

    def test_dispatch_partial_meeting_move_requires_a_fresh_preview_after_slot_changes(self):
        day_only = "Move the team sync to Friday."
        time_only = "Move the team sync to 3pm."
        picks = {day_only: ("friday", "not_stated"), time_only: ("not_stated", "15:00")}

        def picker(state, _questions):
            day, time = picks[state["request"]]
            return {
                "tool": "reschedule_meeting",
                "reschedule.meeting": "team_sync",
                "reschedule.day": day,
                "reschedule.time": time,
            }

        def preview(text, editor):
            result = call(self.app, "/api/dispatch", {"text": text, "editor": editor})
            self.assertEqual(result["plan"]["decision"], "execute")
            return {
                "editor": editor,
                "generation": result["generation"],
                "preview": result["preview"],
                "tool": result["plan"]["tool"],
                "exec_args": result["plan"]["exec_args"],
            }

        self.use(FakeClient(picker))
        for shown, intervening in [(day_only, time_only), (time_only, day_only)]:
            with self.subTest(shown=shown):
                call(self.app, "/api/dispatch/reset", {})
                stale = preview(shown, "first-tab")
                out = call(self.app, "/api/dispatch/execute", preview(intervening, "other-tab"))
                with self.assertRaisesRegex(ApprovalError, "meeting.*changed"):
                    call(self.app, "/api/dispatch/execute", stale)
                self.assertEqual(call(self.app, "/api/dispatch/world"), out["world"])
                with self.assertRaisesRegex(ApprovalError, "not approved"):
                    call(self.app, "/api/dispatch/execute", stale)
                fresh = call(self.app, "/api/dispatch/execute", preview(shown, "first-tab"))
                meeting = fresh["world"]["meetings"]["team_sync"]
                self.assertEqual((meeting["day"], meeting["time"]), ("friday", "15:00"))
                self.assertEqual(len(fresh["world"]["activity"]), 2)

    def test_dispatch_refuses_a_malformed_override_without_changing_the_world(self):
        self.use(FakeClient(lambda _state, _questions: {"tool": "reschedule_meeting"}))
        world = call(self.app, "/api/dispatch/world")
        move = {"tool": "reschedule_meeting", "args": {"meeting": "team_sync", "time": "afternoon"}}
        for override, error in (
            ("reschedule", "override must be"),
            ([move], "override must be"),
            ({"tool": 5}, "override must be"),
            ({"tool": "refund_order", "args": ["order"]}, "override must be"),
            # A day that is not text used to reach the world, then fail every later command that lists the meetings.
            ({"tool": "reschedule_meeting", "args": dict(move["args"], day=5)}, "override must be"),
            ({"tool": "refund_order", "args": {"order": "A-0000", "reason": "damaged"}}, "A-0000"),
        ):
            with self.subTest(override=override):
                shown = call(self.app, "/api/dispatch", {"text": "Move the team sync.", "editor": "tab"})
                replan = {"editor": "tab", "generation": shown["generation"], "preview": shown["preview"]}
                status, _, response = self.request(
                    "POST", "/api/dispatch/replan", json.dumps(dict(replan, override=override)), self.post_headers()
                )
                self.assertEqual(status, 400, response)
                self.assertIn(error, json.loads(response)["error"])
        self.assertEqual(call(self.app, "/api/dispatch/world"), world)
        later = call(self.app, "/api/dispatch", {"text": "Move the team sync."})
        self.assertEqual(later["plan"]["tool"], "reschedule_meeting")

    def test_dispatch_rechecks_a_meeting_slot_inside_world_execution(self):
        answers = {
            "tool": "reschedule_meeting",
            "reschedule.meeting": "team_sync",
            "reschedule.day": "not_stated",
            "reschedule.time": "15:00",
        }
        self.use(FakeClient(lambda state, questions: answers))
        preview = call(self.app, "/api/dispatch", {"text": "Move the team sync to 3pm."})
        execute = self.app.world.execute

        def change_slot_before_execution(tool, args, context):
            execute("reschedule_meeting", {"meeting": "team_sync", "day": "friday"})
            return execute(tool, args, context)

        with (
            patch.object(self.app.world, "execute", side_effect=change_slot_before_execution),
            self.assertRaisesRegex(ApprovalError, "meeting.*changed"),
        ):
            call(
                self.app,
                "/api/dispatch/execute",
                {
                    "generation": preview["generation"],
                    "preview": preview["preview"],
                    "tool": preview["plan"]["tool"],
                    "exec_args": preview["plan"]["exec_args"],
                },
            )
        world = call(self.app, "/api/dispatch/world")
        meeting = world["meetings"]["team_sync"]
        self.assertEqual((meeting["day"], meeting["time"]), ("friday", "09:00"))
        self.assertEqual(len(world["activity"]), 1)

    def test_dispatch_execute_requires_a_plan_from_this_server(self):
        picks = {"tool": "pay_vendor", "pay.vendor": "packright", "pay.amount": "open_invoice"}
        self.use(FakeClient(lambda state, questions: picks))
        first = call(self.app, "/api/dispatch", {"text": "pay packright's invoice"})
        second = call(self.app, "/api/dispatch", {"text": "pay packright's invoice"})
        other = call(self.app, "/api/dispatch", {"text": "pay packright's invoice", "editor": "other"})
        plan = second["plan"]
        self.assertEqual(plan["decision"], "execute")
        # JSON.stringify turns 860.0 into 860; it remains the same approved action.
        args = dict(plan["exec_args"], amount=int(plan["exec_args"]["amount"]))
        payload = {
            "tool": plan["tool"],
            "exec_args": args,
            "generation": second["generation"],
            "preview": second["preview"],
        }
        with self.assertRaisesRegex(ApprovalError, "not approved"):
            call(self.app, "/api/dispatch/execute", dict(payload, preview=first["preview"]))
        for invalid in (None, 0, False, "previous process"):
            for action in ("/api/dispatch/replan", "/api/dispatch/execute"):
                with self.assertRaisesRegex(ApprovalError, "reset"):
                    call(self.app, action, dict(payload, generation=invalid))
        revised = call(self.app, "/api/dispatch/replan", payload)
        with self.assertRaisesRegex(ApprovalError, "not approved"):
            call(self.app, "/api/dispatch/execute", payload)
        payload["preview"] = revised["preview"]
        out = call(self.app, "/api/dispatch/execute", payload)
        self.assertEqual(out["executed"]["kind"], "payment")
        with self.assertRaisesRegex(ApprovalError, "not approved"):
            call(self.app, "/api/dispatch/execute", payload)
        with self.assertRaisesRegex(ApprovalError, "paid"):
            call(self.app, "/api/dispatch/execute", dict(payload, editor="other", preview=other["preview"]))
        call(self.app, "/api/dispatch/reset", {})
        for action in ("/api/dispatch/replan", "/api/dispatch/execute"):
            with self.assertRaisesRegex(ApprovalError, "reset"):
                call(self.app, action, {"preview": other["preview"]})
            with self.assertRaisesRegex(ApprovalError, "reset"):
                call(self.app, action, payload)

    def test_sample_pictures_are_served_as_png(self):
        status, headers, body = self.request("GET", "/img/samples/torn-bag.png")
        self.assertEqual(status, 200)
        self.assertEqual(headers["Content-Type"], "image/png")
        self.assertTrue(body.startswith(b"\x89PNG"))

    def test_claims_check_over_http_sends_the_photo_once(self):
        fake = FakeClient(
            lambda state, qs: {
                "shows_item": 0.9,
                "damage_visible": 0.9,
                "matches_note": 0.9,
                "severity": 2.5,
                "damage_kind": "torn_or_open",
            }
        )
        payload = json.dumps({"order": "A-1041", "note": "Torn bag", "image": {"sample": "torn-bag"}})
        with patch.object(self.app.client, "system_one", side_effect=fake.system_one):
            status, _, body = self.request("POST", "/api/claims/check", payload, self.post_headers())
        self.assertEqual(status, 200, body)
        out = json.loads(body)
        self.assertEqual(out["verdict"]["decision"], "approve")
        self.assertEqual(len(fake.assets), 1)
        self.assertEqual(next(iter(fake.assets.values()))["sample"], "torn-bag")

    def test_claims_check_uses_the_refund_status_at_the_time_of_the_request(self):
        order_id = "A-1041"
        picks = {"tool": "refund_order", "refund.order": order_id, "refund.reason": "damaged"}
        fake = FakeClient(lambda state, qs: picks)
        with patch.object(self.app.client, "system_one", fake.system_one):
            status, _, raw = self.request("GET", "/api/claims/setup")
            self.assertEqual(status, 200, raw)
            shown = next(order for order in json.loads(raw)["orders"] if order["id"] == order_id)
            self.assertFalse(shown["refunded"])
            command = json.dumps({"text": COMMANDS[0], "execute": True})
            status, _, raw = self.request("POST", "/api/dispatch", command, self.post_headers())
            self.assertEqual(status, 200, raw)
            self.assertEqual(json.loads(raw)["executed"]["kind"], "refund")
            payload = json.dumps({"order": order_id, "note": "Torn bag", "image": {"sample": "torn-bag"}})
            status, _, raw = self.request("POST", "/api/claims/check", payload, self.post_headers())
            self.assertEqual(status, 200, raw)
            result = json.loads(raw)
            del shown["id"]
            self.assertEqual(result["facts"], dict(shown, refunded=True))
            self.assertEqual(result["verdict"]["decision"], "reject")
            self.assertIn("Already refunded", result["verdict"]["reasons"])
            self.assertEqual(len(fake.calls), 2)

    def test_bad_photo_is_refused_without_a_model_call(self):
        payload = json.dumps({"order": "A-1041", "note": "", "image": {"data_base64": "R0lGODlhAQABAAAAACw="}})
        with patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected API call")):
            status, _, body = self.request("POST", "/api/claims/check", payload, self.post_headers())
        self.assertEqual(status, 400)
        self.assertIn("PNG or JPEG", json.loads(body)["error"])

    def test_claims_decide_is_pure_code(self):
        answers = fake_answers(
            claims.questions(), {"shows_item": 0.9, "damage_visible": 0.9, "matches_note": 0.9, "severity": 2.5}
        )
        facts = claims.order_facts(self.app.world, "A-1042")
        with patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected API call")):
            low = call(self.app, "/api/claims/decide", {"answers": answers, "facts": facts})
            high = call(
                self.app, "/api/claims/decide", {"answers": answers, "facts": facts, "policy": {"auto_limit_usd": 300}}
            )
        self.assertEqual((low["verdict"]["decision"], high["verdict"]["decision"]), ("review", "approve"))

    def test_calibrate_over_http_is_pure_code(self):
        rows = [
            {"index": 0, "answer": {"type": "noul", "noul": 0.9}, "label": "yes"},
            {"index": 1, "answer": {"type": "noul", "noul": 0.3}, "label": "yes"},
        ]
        with patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected API call")):
            status, _, body = self.request(
                "POST", "/api/workbench/calibrate", json.dumps({"rows": rows}), self.post_headers()
            )
            lower, _, lbody = self.request(
                "POST", "/api/workbench/calibrate", json.dumps({"rows": rows, "bound": "lower"}), self.post_headers()
            )
            bad, _, err = self.request(
                "POST", "/api/workbench/calibrate", json.dumps({"rows": "x"}), self.post_headers()
            )
        self.assertEqual(status, 200, body)
        self.assertEqual(json.loads(body)["accuracy"], 0.5)
        self.assertEqual(json.loads(body)["bound"], "estimate")
        self.assertEqual(lower, 200, lbody)
        self.assertEqual([t["threshold"] for t in json.loads(lbody)["targets"]], [None] * 3)
        self.assertEqual(bad, 400)
        self.assertIn("rows must be a list", json.loads(err)["error"])

    def test_datasets_over_http(self):
        with (
            tempfile.TemporaryDirectory() as folder,
            patch.object(workbench, "WORKBENCH_DIR", Path(folder)),
            patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected API call")),
        ):
            rows = '{"text": "Charged twice", "_expect": {"dept": "billing"}}\nplain row'
            status, _, body = self.request(
                "POST", "/api/workbench/datasets", json.dumps({"name": "Tickets", "rows": rows}), self.post_headers()
            )
            self.assertEqual(status, 200, body)
            saved = json.loads(body)["dataset"]
            self.assertRegex(saved["revision"], r"^[0-9a-f]{64}$")
            self.assertEqual(
                saved,
                {
                    "id": "tickets",
                    "revision": saved["revision"],
                    "name": "Tickets",
                    "notes": "",
                    "saved_at": saved["saved_at"],
                    "rows": 2,
                    "labeled": 1,
                    "labels": {"dept": 1},
                    "questions": 0,
                    "check": None,
                    "check_notes": [],
                    "guidelines": 0,
                    "test": None,
                },
            )
            status, _, body = self.request("GET", "/api/workbench/datasets")
            self.assertEqual(json.loads(body)["datasets"], [saved])
            status, _, body = self.request(
                "POST", "/api/workbench/datasets/load", json.dumps({"id": "tickets"}), self.post_headers()
            )
            self.assertEqual(json.loads(body)["summary"], saved)
            self.assertNotIn("revision", json.loads(body)["dataset"])
            self.assertEqual(json.loads(body)["dataset"]["rows"][1], "plain row")
            bad, _, err = self.request(
                "POST", "/api/workbench/datasets/load", json.dumps({"id": "../.env"}), self.post_headers()
            )
            self.assertEqual(bad, 400)
            self.assertIn("Invalid dataset id", json.loads(err)["error"])
            forged, _, _ = self.request(
                "POST",
                "/api/workbench/datasets",
                json.dumps({"name": "x", "rows": "y"}),
                {"Content-Type": "application/json"},
            )
            self.assertEqual(forged, 403, "saving needs the session token")
            stale, _, err = self.request(
                "POST",
                "/api/workbench/datasets/delete",
                json.dumps({"id": "tickets", "expected_revision": "0" * 64}),
                self.post_headers(),
            )
            self.assertEqual(stale, 400)
            self.assertEqual(json.loads(err)["reason"], "dataset_changed", "the browser keeps drafts on this reason")
            self.assertIn("Select Load", json.loads(err)["error"])
            self.assertTrue(Path(folder, "datasets", "tickets.json").exists())
            status, _, body = self.request(
                "POST", "/api/workbench/datasets/delete", json.dumps({"id": "tickets"}), self.post_headers()
            )
            self.assertTrue(json.loads(body)["deleted"])
            # The deleted file is kept as a revision (jev/history.py) so the delete can be undone.
            self.assertEqual(list(Path(folder, "datasets").iterdir()), [Path(folder, "datasets", ".history")])

    def test_test_split_over_http(self):
        with (
            tempfile.TemporaryDirectory() as folder,
            patch.object(workbench, "WORKBENCH_DIR", Path(folder)),
            patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected API call")),
        ):
            rows = "\n".join(json.dumps({"text": "row %d" % i, "_expect": {"refund": i % 2 == 0}}) for i in range(8))
            self.request(
                "POST", "/api/workbench/datasets", json.dumps({"name": "Tickets", "rows": rows}), self.post_headers()
            )
            forged, _, _ = self.request(
                "POST",
                "/api/workbench/datasets/test/lock",
                json.dumps({"id": "tickets"}),
                {"Content-Type": "application/json"},
            )
            self.assertEqual(forged, 403, "locking rewrites the dataset, so it needs the session token")
            status, _, body = self.request(
                "POST",
                "/api/workbench/datasets/test/lock",
                json.dumps({"id": "tickets", "share": 0.25}),
                self.post_headers(),
            )
            self.assertEqual(status, 200, body)
            self.assertEqual(json.loads(body)["dataset"]["test"]["rows"], 2)
            bad, _, err = self.request(
                "POST",
                "/api/workbench/datasets/test/score",
                json.dumps({"id": "tickets", "rows": [], "gates": {"refund": 0.5}}),
                self.post_headers(),
            )
            self.assertEqual(bad, 400)
            self.assertIn("2 test rows and 0 came with answers", json.loads(err)["error"])
            status, _, body = self.request(
                "POST", "/api/workbench/datasets/test/remove", json.dumps({"id": "tickets"}), self.post_headers()
            )
            self.assertTrue(json.loads(body)["removed"])

    def test_spend_estimate_over_http(self):
        boom = AssertionError("an estimate must not call the model")
        with (
            tempfile.TemporaryDirectory() as folder,
            patch.object(workbench, "WORKBENCH_DIR", Path(folder)),
            patch.object(self.app.client, "system_one", side_effect=boom),
            patch.object(self.app.client, "models", side_effect=boom),
            patch.object(self.app.client.guard, "check", side_effect=boom),
        ):
            before = self.app.client.guard.snapshot()
            questions = {"refund": {"type": "noul", "instructions": "Wants money back?"}}
            body = {"kind": "bulk", "rows": "first row\nsecond row\nthird row", "questions": questions}
            status, _, raw = self.request("POST", "/api/workbench/estimate", json.dumps(body), self.post_headers())
            self.assertEqual(status, 200, raw)
            out = json.loads(raw)
            self.assertEqual((out["kind"], out["calls"], out["upper_bound"]), ("bulk", 3, True))
            self.assertGreater(out["usd"], 0)
            self.assertIn("fits", out)
            variants = [
                {"questions": questions},
                {"questions": questions, "average_orders": False, "model": "jev-9.9.9"},
            ]
            status, _, raw = self.request(
                "POST",
                "/api/workbench/estimate",
                json.dumps({"kind": "compare", "rows": "a\nb", "variants": variants}),
                self.post_headers(),
            )
            self.assertEqual((status, json.loads(raw)["calls"]), (200, 4), raw)
            self.assertIn("jev-9.9.9", json.loads(raw)["models"])
            bad, _, err = self.request(
                "POST", "/api/workbench/estimate", json.dumps({"kind": "nope"}), self.post_headers()
            )
            self.assertEqual(bad, 400)
            self.assertIn("kind must be one of", json.loads(err)["error"])
            bad, _, err = self.request(
                "POST", "/api/workbench/estimate", json.dumps({"kind": "check", "id": "missing"}), self.post_headers()
            )
            self.assertEqual(bad, 400, err)
            forged, _, _ = self.request(
                "POST", "/api/workbench/estimate", json.dumps(body), {"Content-Type": "application/json"}
            )
            self.assertEqual(forged, 403, "a POST needs the session token")
            self.assertEqual(self.app.client.guard.snapshot(), before)

    def test_saved_spend_preview_rejects_a_replaced_dataset(self):
        questions = {"refund": {"type": "noul", "instructions": "Wants money back?"}}
        spec = {"name": "Refunds", "rows": [{"text": "refund me"}], "questions": questions}

        def post(path, body):
            status, _, raw = self.request("POST", path, json.dumps(body), self.post_headers())
            return status, json.loads(raw)

        with (
            tempfile.TemporaryDirectory() as folder,
            patch.object(workbench, "WORKBENCH_DIR", Path(folder)),
            patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected paid call")) as call,
        ):
            workbench.save_dataset(spec)
            checks.save_check("refunds", {"gates": {"refund": 0.8}, "model": "jev-1.14.0", "min_accuracy": 0.9})
            body = {"id": "refunds", "model": "jev-1.13.0"}
            requests = {
                "check": ("run", body),
                "drift": ("drift", dict(body, rows="refund again")),
                "upgrade": ("upgrade", body),
            }
            revisions = {}
            for kind, (_, payload) in requests.items():
                status, result = post("/api/workbench/estimate", dict(payload, kind=kind))
                self.assertEqual(status, 200, result)
                revisions[kind] = result["preview_revision"]
            workbench.save_dataset(dict(spec, rows=[{"text": "refund another order"}, {"text": "thanks"}]))
            for kind, (route, payload) in requests.items():
                with self.subTest(kind=kind):
                    status, result = post(
                        f"/api/workbench/checks/{route}", dict(payload, preview_revision=revisions[kind])
                    )
                    self.assertEqual(status, 400, result)
                    self.assertIn("changed after the spend preview", result["error"])
            call.assert_not_called()

    def test_checks_over_http(self):
        questions = {"refund": {"type": "noul", "instructions": "Wants money back?"}}
        fake = FakeClient(lambda state, qs: {"refund": 0.98 if "refund" in state["text"] else 0.05})
        with (
            tempfile.TemporaryDirectory() as folder,
            patch.object(workbench, "WORKBENCH_DIR", Path(folder)),
            patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected API call")),
            patch.object(self.app.client, "models", return_value={"models": [{"name": "jev-latest"}]}),
        ):
            rows = "\n".join(
                json.dumps({"text": t, "_expect": {"refund": label}})
                for t, label in (("refund me", "yes"), ("love it", "no"))
            )
            self.request(
                "POST",
                "/api/workbench/datasets",
                json.dumps({"name": "Refunds", "rows": rows, "questions": questions}),
                self.post_headers(),
            )
            spec = {"gates": {"refund": 0.5}, "min_accuracy": 0.9, "min_coverage": 0.5}
            self.request(
                "POST", "/api/workbench/checks", json.dumps({"id": "refunds", "check": spec}), self.post_headers()
            )
            other = {"urgent": {"type": "noul", "instructions": "Urgent?"}}
            status, _, body = self.request(
                "POST",
                "/api/workbench/datasets",
                json.dumps({"name": "Refunds", "rows": rows, "questions": other}),
                self.post_headers(),
            )
            self.assertEqual(status, 200, body)
            self.assertIn("refund", json.loads(body)["check_dropped"], "the page is told why the check went")
            self.assertIsNone(json.loads(body)["dataset"]["check"])
            self.request(
                "POST",
                "/api/workbench/datasets",
                json.dumps({"name": "Refunds", "rows": rows, "questions": questions}),
                self.post_headers(),
            )
            spec = {"gates": {"refund": 0.5}, "min_accuracy": 0.9, "min_coverage": 0.5}
            status, _, body = self.request(
                "POST", "/api/workbench/checks", json.dumps({"id": "refunds", "check": spec}), self.post_headers()
            )
            self.assertEqual(status, 200, body)
            self.assertEqual(
                json.loads(body)["dataset"]["check"]["model"], self.app.client.model, "a blank model is the current one"
            )
            bad, _, err = self.request(
                "POST",
                "/api/workbench/checks",
                json.dumps({"id": "refunds", "check": dict(spec, model="no-such-model")}),
                self.post_headers(),
            )
            self.assertEqual(bad, 400)
            self.assertIn("not available to this key", json.loads(err)["error"])
            forged, _, _ = self.request(
                "POST", "/api/workbench/checks/run", json.dumps({"id": "refunds"}), {"Content-Type": "application/json"}
            )
            self.assertEqual(forged, 403, "running a check spends budget, so it needs the session token")
            with patch.object(self.app.client, "system_one", side_effect=fake.system_one):
                status, _, body = self.request(
                    "POST",
                    "/api/workbench/checks/run",
                    json.dumps({"id": "refunds", "model": "jev-1.14.0"}),
                    self.post_headers(),
                )
            self.assertEqual(status, 200, body)
            rep = json.loads(body)
            self.assertEqual(
                (rep["status"], rep["model"], rep["automated"], rep["labeled"]), ("pass", "jev-1.14.0", 2, 2)
            )
            self.assertEqual(fake.models, ["jev-1.14.0"] * 2)
            forged, _, _ = self.request(
                "POST",
                "/api/workbench/checks/drift",
                json.dumps({"id": "refunds", "rows": "refund me"}),
                {"Content-Type": "application/json"},
            )
            self.assertEqual(forged, 403, "comparing new rows spends budget, so it needs the session token")
            with patch.object(self.app.client, "system_one", side_effect=fake.system_one):
                status, _, body = self.request(
                    "POST",
                    "/api/workbench/checks/drift",
                    json.dumps({"id": "refunds", "rows": "refund me\nrefund please\nlove it"}),
                    self.post_headers(),
                )
            self.assertEqual(status, 200, body)
            rep = json.loads(body)
            self.assertEqual((rep["reference"]["routed"], rep["new"]["routed"], rep["calls"]), (2, 3, 5))
            self.assertIn(rep["status"], ("steady", "shift"))
            self.assertEqual(rep["check_status"], "pass")
            forged, _, _ = self.request(
                "POST",
                "/api/workbench/checks/upgrade",
                json.dumps({"id": "refunds", "model": "jev-1.15.0"}),
                {"Content-Type": "application/json"},
            )
            self.assertEqual(forged, 403, "trying a new version spends budget, so it needs the session token")
            fake.models.clear()
            with patch.object(self.app.client, "system_one", side_effect=fake.system_one):
                status, _, body = self.request(
                    "POST",
                    "/api/workbench/checks/upgrade",
                    json.dumps({"id": "refunds", "model": "jev-1.15.0"}),
                    self.post_headers(),
                )
            self.assertEqual(status, 200, body)
            rep = json.loads(body)
            self.assertEqual(sorted(fake.models), ["jev-1.15.0"] * 2 + [self.app.client.model] * 2)
            self.assertEqual((rep["calls"], rep["current"]["status"], rep["candidate"]["status"]), (4, "pass", "pass"))
            bad, _, err = self.request(
                "POST",
                "/api/workbench/checks/upgrade",
                json.dumps({"id": "refunds", "model": "no-such-model"}),
                self.post_headers(),
            )
            self.assertEqual(bad, 400)
            self.assertIn("not available to this key", json.loads(err)["error"])
            bad, _, err = self.request(
                "POST", "/api/workbench/checks/drift", json.dumps({"id": "refunds", "rows": ""}), self.post_headers()
            )
            self.assertEqual(bad, 400)
            self.assertIn("Paste the new rows", json.loads(err)["error"])
            status, _, body = self.request(
                "POST", "/api/workbench/checks/delete", json.dumps({"id": "refunds"}), self.post_headers()
            )
            self.assertTrue(json.loads(body)["removed"])
            bad, _, err = self.request(
                "POST", "/api/workbench/checks/run", json.dumps({"id": "refunds"}), self.post_headers()
            )
            self.assertEqual(bad, 400)
            self.assertIn("has no check", json.loads(err)["error"])

    def test_drift_labels_over_http_save_without_model_calls(self):
        questions = {"refund": {"type": "noul", "instructions": "Wants money back?"}}
        fake = FakeClient(lambda state, qs: {"refund": 0.98})
        with (
            tempfile.TemporaryDirectory() as folder,
            patch.object(workbench, "WORKBENCH_DIR", Path(folder)),
            patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected API call")),
        ):
            workbench.save_dataset(
                {
                    "name": "Refunds",
                    "rows": [{"text": "refund me", "_expect": {"refund": True}}],
                    "questions": questions,
                }
            )
            checks.save_check(
                "refunds", {"gates": {"refund": 0.5}, "model": "jev-1.14.0", "min_accuracy": 0.9, "min_coverage": 0.5}
            )
            with patch.object(self.app.client, "system_one", side_effect=fake.system_one):
                status, _, body = self.request(
                    "POST",
                    "/api/workbench/checks/drift",
                    json.dumps({"id": "refunds", "rows": [{"text": "New refund request", "_image": "torn-bag"}]}),
                    self.post_headers(),
                )
            self.assertEqual(status, 200, body)
            queue = json.loads(body)["labeling"]
            item = queue["items"][0]
            self.assertEqual(item["labels"], {"refund": None})
            self.assertNotIn("answers", item)
            item["labels"]["refund"] = True
            payload = json.dumps({"id": "refunds", "items": [item], "questions": queue["questions"]})
            status, _, _ = self.request(
                "POST", "/api/workbench/checks/drift/add", payload, {"Content-Type": "application/json"}
            )
            self.assertEqual(status, 403, "adding human labels requires the session token")
            status, _, body = self.request("POST", "/api/workbench/checks/drift/add", payload, self.post_headers())
            self.assertEqual(status, 200, body)
            saved = json.loads(body)
            self.assertEqual(saved["added"], 1)
            self.assertNotIn("audit", saved)
            dataset = workbench.load_dataset("refunds")
            self.assertEqual(
                dataset["rows"][-1], {"text": "New refund request", "_image": "torn-bag", "_expect": {"refund": True}}
            )
            status, _, body = self.request("POST", "/api/workbench/checks/drift/add", payload, self.post_headers())
            self.assertEqual(status, 200, body)
            self.assertEqual((json.loads(body)["added"], json.loads(body)["already"]), (0, 1))
            status, _, body = self.request(
                "POST",
                "/api/workbench/checks/drift/add",
                json.dumps({"id": "refunds", "items": [item]}),
                self.post_headers(),
            )
            self.assertEqual(status, 400, body)

    def test_traffic_draft_recovery_over_http_is_protected_and_makes_no_calls_or_writes(self):
        questions = {"refund": {"type": "noul", "instructions": "Wants money back?"}}
        fake = FakeClient(lambda state, qs: {"refund": 0.98})
        with tempfile.TemporaryDirectory() as folder, patch.object(workbench, "WORKBENCH_DIR", Path(folder)):
            workbench.save_dataset(
                {
                    "name": "Refunds",
                    "rows": [{"text": "refund me", "_expect": {"refund": True}}],
                    "questions": questions,
                }
            )
            checks.save_check(
                "refunds", {"gates": {"refund": 0.5}, "model": "jev-1.14.0", "min_accuracy": 0.9, "min_coverage": 0.5}
            )
            with patch.object(self.app.client, "system_one", side_effect=fake.system_one):
                status, _, body = self.request(
                    "POST",
                    "/api/workbench/checks/drift",
                    json.dumps({"id": "refunds", "rows": [{"text": "A new refund request", "_image": "torn-bag"}]}),
                    self.post_headers(),
                )
            self.assertEqual(status, 200, body)
            queue = json.loads(body)["labeling"]
            export_path = "/api/workbench/checks/drift/session/export"
            import_path = "/api/workbench/checks/drift/session/import"
            payload = {
                "id": "refunds",
                "context": queue["session_context"],
                "members": [{"line": i["line"], "row": i["row"]} for i in queue["items"]],
                "items": [{"line": queue["items"][0]["line"], "labels": {"refund": False}}],
            }
            saved = workbench.load_dataset("refunds")
            with (
                patch.object(self.app.client, "system_one", side_effect=AssertionError("No model call")),
                patch.object(workbench, "write_dataset", side_effect=AssertionError("No dataset write")),
            ):
                for path in (export_path, import_path):
                    status, _, _ = self.request("POST", path, "{}", {"Content-Type": "application/json"})
                    self.assertEqual(status, 403, path)
                status, _, body = self.request("POST", export_path, json.dumps(payload), self.post_headers())
                self.assertEqual(status, 200, body)
                draft = json.loads(body)
                self.assertNotIn("answers", draft)
                self.assertNotIn("check", draft)
                status, _, body = self.request(
                    "POST", import_path, json.dumps({"id": "refunds", "session": draft}), self.post_headers()
                )
                self.assertEqual(status, 200, body)
                restored = json.loads(body)
                self.assertEqual(restored["labeling"]["items"][0]["labels"], {"refund": False})
                self.assertEqual(restored["labeling"]["items"][0]["row"]["_image"], "torn-bag")
                self.assertNotIn("estimate", restored)
                self.assertEqual(saved, workbench.load_dataset("refunds"))
                draft["items"][0]["labels"]["refund"] = "invalid"
                status, _, _ = self.request(
                    "POST", import_path, json.dumps({"id": "refunds", "session": draft}), self.post_headers()
                )
                self.assertEqual(status, 400)

    def test_policy_over_http_is_pure_code(self):
        rows = [
            {"index": 0, "answers": {"u": {"type": "noul", "noul": 0.9}}, "labels": {"u": "yes"}},
            {"index": 1, "answers": {"u": {"type": "noul", "noul": 0.6}}, "labels": {"u": "no"}},
        ]
        with patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected API call")):
            status, _, body = self.request(
                "POST", "/api/workbench/policy", json.dumps({"rows": rows, "gates": {"u": 0.5}}), self.post_headers()
            )
            tuned, _, tbody = self.request(
                "POST",
                "/api/workbench/policy/tune",
                json.dumps({"rows": rows, "questions": ["u"]}),
                self.post_headers(),
            )
            ltuned, _, ltbody = self.request(
                "POST",
                "/api/workbench/policy/tune",
                json.dumps({"rows": rows, "questions": ["u"], "bound": "lower"}),
                self.post_headers(),
            )
            bad, _, err = self.request(
                "POST", "/api/workbench/policy", json.dumps({"rows": rows, "gates": {"u": 2}}), self.post_headers()
            )
        self.assertEqual(status, 200, body)
        self.assertEqual((json.loads(body)["automated"], json.loads(body)["accuracy"]), (1, 1.0))
        self.assertEqual(tuned, 200, tbody)
        self.assertEqual(json.loads(tbody)["targets"][0]["gates"], {"u": 0.21})
        self.assertEqual(ltuned, 200, ltbody)
        self.assertEqual(json.loads(ltbody)["targets"][0]["gates"], None)  # one right row cannot show 90%
        self.assertEqual(bad, 400)
        self.assertIn("from 0 to 1", json.loads(err)["error"])

    def test_policy_prune_over_http_is_pure_code(self):
        rows = [
            {
                "index": i,
                "answers": {"u": {"type": "noul", "noul": p}, "v": {"type": "noul", "noul": 0.9}},
                "labels": {"u": "yes" if p > 0.5 else "no", "v": "yes"},
            }
            for i, p in enumerate((0.9, 0.1, 0.95, 0.05))
        ]
        request = {
            "u": {"type": "noul", "instructions": "Is it urgent?"},
            "v": {"type": "noul", "instructions": "Is it a refund?"},
            "w": {"type": "noul", "instructions": "Is it spam?"},
        }
        with patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected API call")):
            status, _, body = self.request(
                "POST",
                "/api/workbench/policy/prune",
                json.dumps({"rows": rows, "questions": ["u", "v"], "target": 0.9, "request": request}),
                self.post_headers(),
            )
            bad, _, err = self.request(
                "POST",
                "/api/workbench/policy/prune",
                json.dumps({"rows": rows, "questions": ["u"], "target": 0.5}),
                self.post_headers(),
            )
        self.assertEqual(status, 200, body)
        out = json.loads(body)
        self.assertEqual(out["baseline"]["automated"], 4)
        self.assertEqual([g["qid"] for g in out["gated"]], ["u", "v"])
        self.assertEqual([u["qid"] for u in out["unused"]], ["w"])
        self.assertEqual(bad, 400)
        self.assertIn("target", json.loads(err)["error"])

    def test_holdout_over_http_is_pure_code(self):
        rows = [
            {
                "index": i,
                "answers": {"u": {"type": "noul", "noul": 0.55 + 0.04 * i}},
                "labels": {"u": i % 4 != 0},
                "key": "row %d" % i,
            }
            for i in range(12)
        ]
        with patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected API call")):
            status, _, body = self.request(
                "POST", "/api/workbench/holdout", json.dumps({"rows": rows, "questions": ["u"]}), self.post_headers()
            )
            few, _, fbody = self.request(
                "POST",
                "/api/workbench/holdout",
                json.dumps({"rows": rows[:5], "questions": ["u"], "folds": 3}),
                self.post_headers(),
            )
            bad, _, err = self.request(
                "POST",
                "/api/workbench/holdout",
                json.dumps({"rows": rows, "questions": ["u"], "folds": 1}),
                self.post_headers(),
            )
        self.assertEqual(status, 200, body)
        report = json.loads(body)
        self.assertEqual((report["labeled"], report["folds"], report["bound"]), (12, 5, "estimate"))
        self.assertEqual(sum(p["rows"] for p in report["targets"][0]["parts"]), 12)
        self.assertEqual(few, 200, fbody)
        self.assertEqual((json.loads(fbody)["targets"], json.loads(fbody)["minimum"]), ([], 6))
        self.assertEqual(bad, 400)
        self.assertIn("folds", json.loads(err)["error"])

    def test_answersets_over_http_is_pure_code(self):
        rows = [
            {
                "index": i,
                "answer": {
                    "type": "choice",
                    "choice": "a",
                    "probabilities": {"a": 0.5 + 0.04 * i, "b": 0.5 - 0.04 * i},
                },
                "label": "a" if i % 4 else "b",
                "key": "row %d" % i,
            }
            for i in range(12)
        ]
        with patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected API call")):
            status, _, body = self.request(
                "POST", "/api/workbench/answersets", json.dumps({"rows": rows, "coverage": 0.8}), self.post_headers()
            )
            bad, _, err = self.request(
                "POST", "/api/workbench/answersets", json.dumps({"rows": rows, "coverage": 1}), self.post_headers()
            )
        self.assertEqual(status, 200, body)
        report = json.loads(body)
        self.assertEqual((report["labeled"], report["summary"]["rows"], report["holdout"]["rows"]), (12, 12, 12))
        self.assertEqual(bad, 400)
        self.assertIn("coverage", json.loads(err)["error"])

    def test_cost_over_http_is_pure_code(self):
        rows = [
            {"index": i, "answers": {"u": {"type": "noul", "noul": p}}, "labels": {"u": label}, "key": "row %d" % i}
            for i, (p, label) in enumerate(
                [(0.95, True), (0.9, False), (0.8, True), (0.7, True), (0.6, False), (0.55, True)] * 2
            )
        ]
        costs = {"review": 1, "error": 3}
        with patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected API call")):
            status, _, body = self.request(
                "POST",
                "/api/workbench/cost",
                json.dumps({"rows": rows, "questions": ["u"], "costs": costs, "gates": {"u": 0.5}, "tune": False}),
                self.post_headers(),
            )
            tuned, _, tbody = self.request(
                "POST",
                "/api/workbench/cost",
                json.dumps({"rows": rows, "questions": ["u"], "costs": costs}),
                self.post_headers(),
            )
            held, _, hbody = self.request(
                "POST",
                "/api/workbench/holdout",
                json.dumps({"rows": rows, "questions": ["u"], "costs": costs}),
                self.post_headers(),
            )
            bad, _, err = self.request(
                "POST",
                "/api/workbench/cost",
                json.dumps({"rows": rows, "questions": ["u"], "costs": {"review": -1, "error": 3}}),
                self.post_headers(),
            )
        self.assertEqual(status, 200, body)
        report = json.loads(body)
        self.assertEqual((report["best"], report["current"]["cost"], report["review_all"]["cost"]), (None, 12.0, 12.0))
        self.assertEqual(tuned, 200, tbody)
        self.assertEqual(json.loads(tbody)["best"]["gates"], {"u": 0.21})
        self.assertEqual(held, 200, hbody)
        self.assertEqual(sum(p["rows"] for p in json.loads(hbody)["cost"]["parts"]), 12)
        self.assertEqual(bad, 400)
        self.assertIn("review cost", json.loads(err)["error"])

    def test_review_over_http_is_pure_code(self):
        rows = [
            {"index": 0, "answers": {"u": {"type": "noul", "noul": 0.97}}, "labels": {"u": False}},
            {"index": 1, "answers": {"u": {"type": "noul", "noul": 0.6}}, "labels": {}},
        ]
        with patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected API call")):
            status, _, body = self.request(
                "POST",
                "/api/workbench/review",
                json.dumps({"rows": rows, "question": "u", "threshold": 0.4}),
                self.post_headers(),
            )
            bad, _, err = self.request(
                "POST",
                "/api/workbench/review",
                json.dumps({"rows": rows, "question": "u", "threshold": "high"}),
                self.post_headers(),
            )
        self.assertEqual(status, 200, body)
        report = json.loads(body)
        self.assertEqual([(s["index"], s["strong"]) for s in report["suspects"]], [(0, True)])
        self.assertEqual([r["index"] for r in report["next"]], [1])
        self.assertEqual(bad, 400)
        self.assertIn("threshold", json.loads(err)["error"])

    def test_slices_over_http_are_pure_code(self):
        rows = [{"row": {"channel": "email"}, "correct": True, "automated": True}] * 20 + [
            {"row": {"channel": "chat"}, "correct": False, "automated": True}
        ] * 5
        with patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected API call")):
            status, _, body = self.request(
                "POST", "/api/workbench/slices", json.dumps({"rows": rows}), self.post_headers()
            )
            bad, _, err = self.request(
                "POST", "/api/workbench/slices", json.dumps({"rows": "all"}), self.post_headers()
            )
        self.assertEqual(status, 200, body)
        report = json.loads(body)
        self.assertEqual(report["field"], "channel")
        self.assertEqual([(s["value"], s["below"]) for s in report["slices"]], [("email", False), ("chat", True)])
        self.assertEqual(bad, 400)
        self.assertIn("rows", json.loads(err)["error"])

    def test_slices_over_http_exclude_row_metadata(self):
        inputs = [
            {"_test": False, "_expect": {"urgent": True}, "_image": "intact-bag", "channel": 1},
            {"_test": True, "_expect": {"urgent": False}, "_image": "torn-bag", "channel": " 1 "},
            {"_image": "intact-bag", "channel": "chat"},
            {},
        ]
        rows = [{"row": state, "correct": True, "automated": True} for state in inputs]
        fields = [{"name": "_image", "values": 3}, {"name": "channel", "values": 3}]
        pictures = {"intact-bag": 2, "torn-bag": 1, "(none)": 1}
        for field, selected, groups in (
            (None, "_image", pictures),
            ("_test", "_image", pictures),
            ("_expect", "_image", pictures),
            ("channel", "channel", {"1": 2, "chat": 1, "(none)": 1}),
        ):
            with self.subTest(field=field):
                status, _, body = self.request(
                    "POST", "/api/workbench/slices", json.dumps({"rows": rows, "field": field}), self.post_headers()
                )
                self.assertEqual(status, 200, body)
                report = json.loads(body)
                counts = {group["value"]: group["rows"] for group in report["slices"]}
                self.assertEqual((report["fields"], report["field"], counts), (fields, selected, groups))
                self.assertEqual(report["overall"]["rows"], 4)

    def test_csv_import_over_http_is_pure_code(self):
        questions = {"u": {"type": "noul", "instructions": "Urgent?"}}
        text = "text,u\nShip it today,yes\nNo rush,maybe\n"
        with patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected API call")):
            status, _, body = self.request(
                "POST", "/api/workbench/import", json.dumps({"text": text, "questions": questions}), self.post_headers()
            )
            bad, _, err = self.request(
                "POST",
                "/api/workbench/import",
                json.dumps({"text": text, "questions": questions, "columns": {"u": "guess"}}),
                self.post_headers(),
            )
        self.assertEqual(status, 200, body)
        report = json.loads(body)
        self.assertEqual(report["rows"], [{"text": "Ship it today", "_expect": {"u": True}}, {"text": "No rush"}])
        self.assertEqual(report["problems"], [{"column": "u", "question": "u", "value": "maybe", "rows": 1}])
        self.assertEqual(bad, 400)
        self.assertIn("label:<question id>", json.loads(err)["error"])

    def test_csv_import_and_picture_upload_never_change_a_saved_dataset(self):
        # Both return content for the editor; only a revision-checked dataset save writes the file.
        with (
            tempfile.TemporaryDirectory() as folder,
            patch.object(workbench, "WORKBENCH_DIR", Path(folder)),
        ):
            saved = workbench.save_dataset({"name": "Tickets", "rows": ["Ship it today"]})
            workbench.save_dataset({"name": "Tickets", "rows": ["Ship it today", "No rush"]})

            def folder_files():
                files = (Path(folder) / "datasets").rglob("*")
                return sorted((p.relative_to(folder).as_posix(), p.read_bytes()) for p in files if p.is_file())

            before = folder_files()
            upload = images.wire_asset(images.sample_asset("crushed-box"))
            with (
                patch.object(workbench, "write_dataset", side_effect=AssertionError("must not save")),
                patch.object(workbench, "delete_dataset", side_effect=AssertionError("must not delete")),
            ):
                imported, _, body = self.request(
                    "POST",
                    "/api/workbench/import",
                    json.dumps({"text": "text\nShip it today\nReplaced row\n"}),
                    self.post_headers(),
                )
                pictures = [
                    self.request(
                        "POST",
                        "/api/workbench/pictures",
                        json.dumps({"pictures": [{"data_base64": upload["data_base64"]}]}),
                        self.post_headers(),
                    )
                    for _ in range(2)
                ]
            self.assertEqual(imported, 200, body)
            self.assertEqual(json.loads(body)["rows"], [{"text": "Ship it today"}, {"text": "Replaced row"}])
            self.assertEqual([status for status, _, _ in pictures], [200, 200])
            names = [json.loads(raw)["names"] for _, _, raw in pictures]
            self.assertEqual(names[0], names[1], "uploads are content-addressed, so a repeat changes nothing")
            self.assertEqual(folder_files(), before, "the dataset file and its history are untouched")
            self.assertEqual(workbench.load_dataset(saved["id"])["rows"], ["Ship it today", "No rush"])

    def test_bulk_text_accepts_json_lines_with_labels(self):
        fake = FakeClient()
        rows = 'plain\n{"text": "labeled", "_expect": {"u": true}}'
        payload = json.dumps({"rows": rows, "questions": {"u": {"type": "noul", "instructions": "Urgent?"}}})
        with patch.object(self.app.client, "system_one", side_effect=fake.system_one):
            status, _, body = self.request("POST", "/api/workbench/bulk", payload, self.post_headers())
        self.assertEqual(status, 200, body)
        self.assertEqual([c[0] for c in fake.calls if c[0]["text"] == "labeled"], [{"text": "labeled"}])
        self.assertEqual(json.loads(body)["labeled"], 1)

    def test_compare_over_http_runs_both_variants_then_scores_without_calls(self):
        fake = FakeClient(lambda s, q: {"u": 0.9 if q["u"]["instructions"] == "Urgent today?" else 0.2})
        variants = [
            {"questions": {"u": {"type": "noul", "instructions": "Urgent today?"}}},
            {"questions": {"u": {"type": "noul", "instructions": "Urgent?"}}, "model": "jev-1.14.0"},
        ]
        rows = '{"text": "now", "_expect": {"u": true}}\nlater'
        with patch.object(self.app.client, "system_one", side_effect=fake.system_one):
            status, _, body = self.request(
                "POST", "/api/workbench/compare", json.dumps({"rows": rows, "variants": variants}), self.post_headers()
            )
        self.assertEqual(status, 200, body)
        run = json.loads(body)
        self.assertEqual((run["rows"], run["labeled"], len(fake.calls)), (2, 1, 4))
        self.assertEqual(run["variants"][1]["model"], "jev-1.14.0")
        scored_rows = [
            {
                "index": r["index"],
                "label": (r.get("expect") or {}).get("u"),
                "answers": [x["answers"]["u"] for x in r["runs"]],
                "meta": [x["meta"] for x in r["runs"]],
            }
            for r in run["results"]
        ]
        with patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected API call")):
            status, _, body = self.request(
                "POST",
                "/api/workbench/compare/score",
                json.dumps({"rows": scored_rows, "first": "B"}),
                self.post_headers(),
            )
        self.assertEqual(status, 200, body)
        report = json.loads(body)
        self.assertEqual([v["accuracy"] for v in report["variants"]], [1.0, 0.0])
        self.assertEqual(report["paired"]["a_only"], 1)
        cascade = report["cascade"]
        self.assertEqual((cascade["first"], cascade["rows"]), ("B", 1))
        self.assertAlmostEqual(cascade["second_alone"]["cost_usd"], run["results"][0]["runs"][0]["meta"]["cost_usd"])

    def test_compare_checks_models_before_any_call(self):
        listed = {"models": [{"name": "jev-latest"}, {"name": "jev-preview"}]}
        q = {"u": {"type": "noul", "instructions": "Urgent?"}}
        payload = json.dumps({"rows": "a row", "variants": [{"questions": q}, {"questions": q, "model": "gpt-9"}]})
        with (
            patch.object(self.app.client, "models", return_value=listed),
            patch.object(self.app.client, "system_one", side_effect=AssertionError("Unexpected API call")),
        ):
            status, _, body = self.request("POST", "/api/workbench/compare", payload, self.post_headers())
            one, _, err = self.request(
                "POST", "/api/workbench/compare", json.dumps({"variants": [{"questions": q}]}), self.post_headers()
            )
        self.assertEqual(status, 400)
        self.assertIn("gpt-9 is not available", json.loads(body)["error"])
        self.assertEqual(one, 400)
        self.assertIn("exactly two variants", json.loads(err)["error"])

    def test_compare_retry_prices_and_runs_only_the_missing_order(self):
        q = {"dept": {"type": "choice", "instructions": "Which team?", "criteria": {"sales": "orders", "ops": "stock"}}}
        variants = [{"questions": q}, {"questions": q, "perturb": "lowercase", "average_orders": True}]
        rows = [{"text": "Order", "_expect": {"dept": "sales"}}, {"text": "Held out", "_test": True}]
        with tempfile.TemporaryDirectory() as folder:
            environ = {"TYPESAFE_DEFAULT_MODEL": "jev-latest", "JEV_LAB_QUIET": "1"}
            settings = Settings(environ=environ, env_file=Path(folder) / "absent.env")
            client = JevClient(settings, api_key="synthetic-key")
            sent = []
            resolved = None

            def transport(payload):
                sent.append(payload)
                reversed_order = list(payload["questions"]["dept"]["criteria"]) == ["ops", "sales"]
                if reversed_order and resolved is None:
                    raise JevError("Temporary failure", status=429)
                return {
                    "model": resolved or "jev-1.14.0",
                    "answers": fake_answers(payload["questions"]),
                    "usage": {"input_tokens": 10},
                }

            def post(path, body):
                status, _, raw = self.request("POST", path, json.dumps(body), self.post_headers())
                self.assertEqual(status, 200, raw)
                return json.loads(raw)

            path = "/api/workbench/compare"
            self.serve(App(settings, client))
            with (
                patch.object(client, "_post_system_one", side_effect=transport),
                patch.object(client, "models", side_effect=AssertionError("No model list call")),
            ):
                first = post(path, {"variants": variants, "rows": rows})
                self.assertEqual(len(sent), 3)
                self.assertEqual(first["held_out"], 1)
                self.assertEqual(first["variants"][1]["input_tokens"], 10)
                self.assertNotIn("answers", first["results"][0]["runs"][1])
                body = {
                    "rows": rows,
                    "variants": [dict(v, model=s["model"]) for v, s in zip(variants, first["variants"])],
                    "retry": first["retry"],
                }
                self.assertEqual(body["retry"]["models"], ["jev-1.14.0", "jev-1.14.0", None])
                self.assertEqual(first["calls"][1]["input"], {"text": "order"})
                self.assertEqual(first["calls"][1]["picks"], {"dept": "ops"})
                client.set_model("jev-1.15.0")
                snap = client.guard.snapshot()
                spend = post("/api/workbench/estimate", dict(body, kind="compare_retry"))
                self.assertEqual((spend["calls"], spend["models"], spend["held_out"]), (1, ["jev-1.14.0"], 1))
                self.assertEqual(client.guard.snapshot(), snap)
                self.assertEqual(len(sent), 3)

                reordered = {"dept": dict(q["dept"], criteria={"ops": "stock", "sales": "orders"})}
                for changes in (
                    {"rows": list(reversed(rows))},
                    {"field": "message"},
                    {"variants": [dict(body["variants"][0], questions=reordered), body["variants"][1]]},
                    {"retry": dict(body["retry"], models=[None, "jev-1.14.0", None])},
                ):
                    for endpoint, extra in (
                        ("/api/workbench/estimate", {"kind": "compare_retry"}),
                        (path + "/retry", {}),
                    ):
                        status, _, raw = self.request(
                            "POST", endpoint, json.dumps(dict(body, **changes, **extra)), self.post_headers()
                        )
                        self.assertEqual(status, 400, raw)
                        self.assertIn("valid receipt", json.loads(raw)["error"])
                self.assertEqual(len(sent), 3)
                self.assertEqual(client.guard.snapshot(), snap)

                resolved = "jev-1.15.0"
                refused = post(path + "/retry", body)
                self.assertIn("incompatible", refused["retry_error"])
                [(position, rejected)] = refused["updates"]
                self.assertEqual(position, 2)
                self.assertNotIn("answers", rejected)
                self.assertEqual(rejected["discarded"]["input_tokens"], 10)
                self.assertGreater(rejected["discarded"]["cost_usd"], 0)
                self.assertEqual(refused["retry"], first["retry"])

                resolved = "jev-1.14.0"
                result = post(path + "/retry", dict(body, retry=refused["retry"]))
                self.assertIsNone(result["retry_error"])
                self.assertEqual(len(sent), 5)
                for payload in sent[-2:]:
                    self.assertEqual(payload["model"], resolved)
                    self.assertEqual(payload["state"], {"text": "order"})
                    self.assertEqual(list(payload["questions"]["dept"]["criteria"]), ["ops", "sales"])
                self.assertIsNone(result["retry"])
                [(position, accepted)] = result["updates"]
                self.assertEqual(position, 2)
                self.assertEqual(accepted["answers"]["dept"]["choice"], "sales")
                self.assertEqual(accepted["picks"], {"dept": "sales"})
                self.assertEqual(accepted["input"], {"text": "order"})
                self.assertGreaterEqual(result["wall_ms"], 0)

    def test_compare_retries_when_original_answers_exceed_the_request_limit(self):
        criteria = {"department_%02d" % i: "Route to this department." for i in range(40)}
        questions = {"dept": {"type": "choice", "instructions": "Which team?", "criteria": criteria}}
        model = "jev-1.14.0"
        variants = [{"questions": questions, "model": model}, {"questions": questions, "model": model}]
        rows = ["row %d" % i for i in range(20)]
        fake = FakeClient()
        fake.model = model
        fail = True

        def complete(state, questions, assets=None, model=None):
            nonlocal fail
            if state["text"] == rows[-1] and fail:
                fail = False
                raise JevError("Temporary failure", status=429)
            return fake.system_one(state, questions, assets=assets, model=model)

        path = "/api/workbench/compare"
        headers = self.post_headers()
        body = {"rows": rows, "variants": variants}
        original = json.dumps(body)
        with (
            patch.object(self.app, "max_body_bytes", len(original)),
            patch.object(workbench, "BULK_CONCURRENCY", 1),
            patch.object(self.app.client, "system_one", side_effect=complete),
            patch.object(self.app.client, "models", side_effect=AssertionError("No model list call")),
        ):
            status, _, raw = self.request("POST", path, original, headers)
            self.assertEqual(status, 200, raw)
            first = json.loads(raw)
            self.assertGreater(len(json.dumps(first["calls"]).encode()), self.app.max_body_bytes)
            self.assertEqual(len(fake.calls), 39)
            body["retry"] = first["retry"]
            self.assertGreater(len(json.dumps(body)), self.app.max_body_bytes)
            status, _, raw = self.request(
                "POST", "/api/workbench/estimate", json.dumps(dict(body, kind="compare_retry")), headers
            )
            self.assertEqual(status, 200, raw)
            self.assertEqual(json.loads(raw)["calls"], 1)
            status, _, raw = self.request("POST", path + "/retry", json.dumps(body), headers)
            self.assertEqual(status, 200, raw)
            result = json.loads(raw)
            self.assertIsNone(result["retry"])
            self.assertEqual(len(result["updates"]), 1)
            self.assertEqual(len(fake.calls), 40)

    def test_compare_retry_selects_pending_calls_and_preserves_the_rest(self):
        q = {"dept": {"type": "choice", "instructions": "Which team?", "criteria": {"sales": "orders", "ops": "stock"}}}
        model = "jev-1.14.0"
        variants = [
            {"questions": q, "model": model},
            {"questions": q, "model": model, "perturb": "lowercase", "average_orders": True},
        ]
        rows = ["First", {"text": "Held out", "_test": True}, None, "Second"]
        fake = FakeClient()
        fake.model = model
        stop = True

        def complete(state, questions, assets=None, model=None):
            if stop and fake.calls:
                raise JevError("Temporary stop", status=402)
            return fake.system_one(state, questions, assets=assets, model=model)

        def post(path, body, expected_status=200):
            status, _, raw = self.request("POST", path, json.dumps(body), self.post_headers())
            self.assertEqual(status, expected_status, raw)
            return json.loads(raw)

        compare_path = "/api/workbench/compare"
        retry_path = compare_path + "/retry"
        estimate_path = "/api/workbench/estimate"
        with (
            patch.object(workbench, "BULK_CONCURRENCY", 1),
            patch.object(self.app.client, "system_one", side_effect=complete) as system_one,
            patch.object(self.app.client, "models", side_effect=AssertionError("No model list call")),
        ):
            original = post(compare_path, {"variants": variants, "rows": rows})
            self.assertEqual(original["source_row_numbers"], [1, 4])
            self.assertEqual(original["retry"]["models"], [model, None, None, None, None, None])
            self.assertIn("error", original["calls"][1])
            self.assertTrue(original["calls"][2]["skipped"])
            stop = False
            body = {"variants": variants, "rows": rows, "retry": original["retry"]}
            before = system_one.call_count
            for positions in (None, [], "2", [True], [2.0], [-1], [6], [2, 2], [0, 2]):
                with self.subTest(positions=positions):
                    selected = dict(body, positions=positions)
                    preview_error = post(estimate_path, dict(selected, kind="compare_retry"), expected_status=400)
                    self.assertEqual(post(retry_path, selected, expected_status=400), preview_error)
            selected = dict(body, positions=[5, 2])
            spend = post(estimate_path, dict(selected, kind="compare_retry"))
            self.assertEqual((spend["calls"], spend["rows"], spend["held_out"]), (2, 2, 1))
            self.assertEqual([part["calls"] for part in spend["parts"]], [0, 2])
            self.assertEqual(system_one.call_count, before)

            retried = post(retry_path, selected)
            self.assertEqual([position for position, _ in retried["updates"]], [2, 5])
            self.assertEqual(retried["retry"]["models"], [model, None, model, None, None, model])
            self.assertEqual(
                [(state["text"], list(qs["dept"]["criteria"])) for state, qs in fake.calls[1:]],
                [("first", ["ops", "sales"]), ("second", ["ops", "sales"])],
            )

            remaining = post(retry_path, dict(body, retry=retried["retry"]))
            self.assertEqual([position for position, _ in remaining["updates"]], [1, 3, 4])
            self.assertIsNone(remaining["retry"])

    def test_compact_compare_scores_and_slices_match_the_legacy_payload(self):
        option_keys = ["a" + "x" * 200, "b" + "y" * 200]
        a, b = option_keys
        legacy = [
            {
                "index": i,
                "row": {"channel": channel},
                "label": label,
                "answers": [
                    {"type": "choice", "choice": a, "probabilities": {a: 0.75, b: 0.25}},
                    {"type": "choice", "choice": b, "probabilities": {b: 0.9, a: 0.1}, "confidence": 0.8},
                ],
            }
            for i, (channel, label) in enumerate((("chat", a), ("email", "invalid"), ("email", b)))
        ]
        compact = [
            dict(row, answers=[[0, [[0, 0.75], [1, 0.25]], None], [1, [[1, 0.9], [0, 0.1]], 0.8]]) for row in legacy
        ]
        headers = self.post_headers()
        for endpoint in ("score", "slices"):
            path = "/api/workbench/compare/" + endpoint
            full = json.dumps({"rows": legacy, "field": "channel"})
            packed = json.dumps({"rows": compact, "option_keys": option_keys, "field": "channel"})
            status, _, expected = self.request("POST", path, full, headers)
            self.assertEqual(status, 200, expected)
            with patch.object(self.app, "max_body_bytes", len(packed) - 1):
                status, _, actual = self.request("POST", path, packed, headers)
                self.assertEqual(status, 200, actual)
                self.assertEqual(json.loads(actual), json.loads(expected))
                status, _, raw = self.request("POST", path, full, headers)
                self.assertEqual(status, 400, raw)
            for invalid in (
                {"rows": compact, "option_keys": [a, a]},
                {"rows": [{"answers": [[0, [[0, 0.75], [0, 0.25]], None], None]}], "option_keys": option_keys},
            ):
                status, _, raw = self.request("POST", path, json.dumps(invalid), headers)
                self.assertEqual(status, 400, raw)

    def test_model_choice_is_checked_against_the_key(self):
        self.addCleanup(self.app.client.set_model, None)
        listed = {"models": [{"name": "jev-latest"}, {"name": "jev-preview"}]}  # the list currently holds aliases
        with patch.object(self.app.client, "models", return_value=listed):
            with self.assertRaises(BadRequest):
                call(self.app, "/api/model", {"model": "gpt-9"})
            with self.assertRaises(BadRequest):
                call(self.app, "/api/model", {"model": "jev-1.14.0-rc1"})
            preview = call(self.app, "/api/model", {"model": "jev-preview"})
            versioned = call(self.app, "/api/model", {"model": "jev-1.14.0"})  # accepted even though it is not listed
            status = call(self.app, "/api/model", {"model": "jev-latest"})
        self.assertEqual((preview["model"], preview["supports_box"]), ("jev-preview", True))
        self.assertEqual((versioned["model"], versioned["supports_box"]), ("jev-1.14.0", True))
        self.assertEqual((status["model"], status["supports_box"]), ("jev-latest", True))  # jev-latest is Jev 1.14
        # Choosing the configured default is not an override.
        self.assertEqual(
            status["model_source"], "settings" if self.app.client.settings.model == "jev-latest" else "selected"
        )
        self.assertEqual(call(self.app, "/api/model", {"model": ""})["model_source"], "settings")


if __name__ == "__main__":
    unittest.main()
