"""A batch of live calls (client.Batch): its pace, waiting for budget, slowing down when TypeSafe is too busy, stopping.
The real JevClient over a fake transport: no key, no network."""

import sys
import threading
import time
import unittest
from contextlib import contextmanager, suppress
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import httpx2  # noqa: E402
from helpers import fake_answers  # noqa: E402
import server  # noqa: E402
from jev import client as client_mod  # noqa: E402
from jev import shield, workbench  # noqa: E402
from jev.client import (  # noqa: E402
    Batch,
    CallSkipped,
    JevClient,
    JevError,
    SpendGuard,
    request_reserve_usd,
)
from jev.config import Settings  # noqa: E402
from typesafe_sdk import RetryPolicy, TypeSafeAPITimeoutError, TypeSafeClient  # noqa: E402

Q = {"urgent": {"type": "noul", "instructions": "Is it urgent?"}}
MODEL = "jev-1.14.0"
REFUSED = (429, 503, 529)
ROWS = ["row %03d" % i for i in range(60)]
HOLD = request_reserve_usd({"text": ROWS[0]}, Q, MODEL)  # every row's, since they are equally long
PRICE = client_mod.price_per_input_token(MODEL)


class Transport:
    """Answers after a moment, billing half of what a call holds. `refuse(n in flight, n sent)` may name a status, or
    "timeout". retry_after: the header on a refusal. crowd: the calls after the first eight wait for each other until
    more than eight are in flight, so that a busy machine cannot answer them one by one. Every answer says that it
    took 100 ms, so that a busy machine does not narrow the batch either."""

    def __init__(self, budget=0.0, refuse=lambda flying, sent: None, delay=0.002, crowd=False, rpm=0, retry_after=None):
        settings = Settings(environ={"TYPESAFE_DEFAULT_MODEL": MODEL}, env_file=Path("/nonexistent/.env"))
        self.guard = SpendGuard(budget, rpm=rpm)
        self.client = JevClient(settings, guard=self.guard, api_key="synthetic-key")
        self.client._post_system_one = self.post
        self.refuse, self.delay, self.retry_after = refuse, delay, retry_after
        self.lock = threading.Lock()
        self.sent, self.flying, self.most_held, self.widths, self.answered = [], 0, 0.0, [], 0
        self.times, self.ended = [], []  # when each call was sent, and when it was over
        self.before_first_answer = 0
        self.crowded = threading.Event()
        if not crowd:
            self.crowded.set()

    def post(self, payload):
        with self.lock:
            self.flying += 1
            self.sent.append(payload["state"].get("text"))
            self.widths.append(self.flying)
            self.times.append(time.monotonic())
            if not self.answered:
                self.before_first_answer = len(self.sent)
            if self.flying > 8:
                self.crowded.set()
            late = len(self.sent) > 8
            status = self.refuse(self.flying, len(self.sent))
        snap = self.guard.snapshot()
        self.most_held = max(self.most_held, snap["spent_usd"] + snap["reserved_usd"])
        try:
            if late:
                self.crowded.wait(1)
                self.crowded.set()  # it never came to more than eight: one wait shows that
            time.sleep(self.delay)
            if status == "timeout":
                raise JevError("timed out") from client_mod.TypeSafeAPIConnectionError("timed out")
            if status:
                cause = client_mod.TypeSafeError()
                cause.headers = {} if self.retry_after is None else {"retry-after": str(self.retry_after)}
                raise JevError("refused", status=status) from cause
            with self.lock:
                self.answered += 1
            usage = {"input_tokens": int(HOLD / PRICE / 2)}
            return {"model": MODEL, "answers": fake_answers(payload["questions"]), "usage": usage}
        finally:
            with self.lock:
                self.flying -= 1
                self.ended.append(time.monotonic())


def through_sdk(api, respond):
    """The real SDK sends the calls of `api`. respond(n in flight, n sent) names a status or "lost", or None to answer.
    With Transport(crowd=True), the answers after the first 16 wait for the first failure."""
    lock, count = threading.Lock(), {"flying": 0, "sent": 0}

    def handler(request):
        with lock:
            count["flying"] += 1
            count["sent"] += 1
            status, late = respond(count["flying"], count["sent"]), count["sent"] > 16
        if status:
            api.crowded.set()
        try:
            if late:
                api.crowded.wait(1)
                api.crowded.set()
            time.sleep(0.001 if status else api.delay)
            if status == "lost":
                raise httpx2.ConnectError("connection reset", request=request)
            if status:
                return httpx2.Response(status, json={"detail": "busy"}, headers={"retry-after-ms": "30"})
            usage = {"input_tokens": 10, "output_tokens": 1}
            answers = {"urgent": {"type": "noul", "noul": 0.9}}
            return httpx2.Response(200, json={"model": MODEL, "answers": answers, "usage": usage})
        finally:
            with lock:
                count["flying"] -= 1

    del api.client._post_system_one
    api.client._sdk = TypeSafeClient(api_key="synthetic-key", transport=httpx2.MockTransport(handler))
    api.client._sdk_key = "synthetic-key"
    return count


@contextmanager
def running(test, api, fn):
    """fn() on a thread of its own, so that a deadlock fails the test. Yields a function that waits for its result. A
    run left stuck is let go, because a pool's threads are waited for when Python exits and would hang the suite."""
    out, api.batches = [], []

    class Recorded(Batch):
        def __init__(self, *args):
            super().__init__(*args)
            api.batches.append(self)

        def _succeeded(self, took_ms, data):
            super()._succeeded(100.0, data)

    def result(seconds=20):
        thread.join(seconds)
        test.assertFalse(thread.is_alive(), "the run never finished")
        test.assertEqual(len(out), 1, "the run raised an error")
        return out[0]

    with patch.object(workbench, "Batch", Recorded):
        thread = threading.Thread(target=lambda: out.append(fn()), daemon=True)
        thread.start()
        try:
            yield result
        finally:
            for _ in range(200):
                if not thread.is_alive():
                    break
                for made in api.batches:
                    made.stop.set()
                with api.guard._lock:
                    for turn in api.guard._waiting:
                        turn.notify()
                thread.join(0.05)


def finish(test, api, fn):
    with running(test, api, fn) as result:
        return result()


def options_now(batch):
    """What the SDK is told for a call that has its turn now, and whether the batch decides what is sent again."""
    given = []

    def post():
        given.append(Batch.options(30.0))
        return "answer", 100

    with patch.object(client_mod._worker, "batch", batch, create=True):
        batch.send(post, 1000)
    return given[0], given[0]["retry"].predicate is not None


def until(test, condition, seconds=10):
    end = time.monotonic() + seconds
    while not condition():
        test.assertLess(time.monotonic(), end, "it never happened")
        time.sleep(0.001)


class PaceTests(unittest.TestCase):
    def test_nothing_past_the_first_eight_is_sent_before_an_answer(self):
        api = Transport(delay=0.05, crowd=True)
        report = finish(self, api, lambda: workbench.run_bulk(api.client, ROWS, Q))
        self.assertEqual(report["completed"], 60)
        self.assertEqual(api.before_first_answer, 8)
        self.assertGreater(max(api.widths), 8)

    def test_the_batch_widens_while_answers_take_as_long_as_the_first_and_narrows_when_they_take_longer(self):
        cases = (
            ("no answer yet", [], 8),
            ("too few answers to tell", [250] * 7, 8),
            ("8 answers, equally quick", [250] * 8, 24),
            ("the next round too", [250] * 24, 56),
            ("never past its most", [250] * 300, 90),
            ("twice as slow at once", [250] * 8 + [500] * 8, 20),
            ("and it stays that way", [250] * 8 + [500] * 40, 8),
            ("8 at a time were too many already", [100 * i for i in range(1, 9)] + [800] * 40, 8),
            ("a wide batch may take 40% longer", [250] * 24 + [350] * 30, 90),
            ("but not twice as long", [250] * 40 + [500] * 64, 8),
            ("one call in eight is slow", ([250] * 7 + [20_000]) * 12, 90),
        )
        for name, took, limit in cases:
            with self.subTest(name):
                batch = Batch(threading.Event(), 400)
                for ms in took:
                    batch.send(lambda ms=ms: ("answer", ms), 1000)
                self.assertEqual(batch.limit(), limit)

    def test_a_batch_may_start_wider_but_never_wider_than_its_pool(self):
        self.assertEqual(Batch(threading.Event(), 400, 16).limit(), 16)
        narrow = Batch(threading.Event(), 400, 8, 5)
        for _ in range(50):
            narrow.send(lambda: ("answer", 100), 1000)
        self.assertEqual(narrow.limit(), 5)

    def test_shield_sends_sixteen_messages_before_any_answer(self):
        api, gate = Transport(), threading.Event()
        post, asked = api.post, []
        api.client._post_system_one = lambda payload: asked.append(1) or gate.wait(10) and post(payload)
        messages = [{"id": i, "from_email": "a@b.example", "body": "hello"} for i in range(30)]
        with running(self, api, lambda: shield.check_batch(api.client, messages, {})) as result:
            until(self, lambda: len(asked) >= 16)
            time.sleep(0.05)
            self.assertEqual(len(asked), 16)
            gate.set()
            self.assertEqual(result()["completed"], 30)

    def test_one_slow_answer_does_not_hold_up_the_others(self):
        api, others = Transport(), threading.Event()
        post = api.post

        def slow_first(payload):
            if payload["state"]["text"] == ROWS[0]:
                self.assertTrue(others.wait(10), "the rest waited for the first row")
            try:
                return post(payload)
            finally:
                if len(api.sent) == 59:
                    others.set()

        api.client._post_system_one = slow_first
        self.assertEqual(finish(self, api, lambda: workbench.run_bulk(api.client, ROWS, Q))["completed"], 60)

    def test_pictures_stay_at_eight_until_pictures_were_answered_however_many_texts_were(self):
        batch, gate, sent = Batch(threading.Event(), 200), threading.Event(), []
        for _ in range(60):
            batch.send(lambda: ("answer", 100), 1000)
        self.assertEqual(batch.limit(), 90)

        def upload():
            sent.append(1)
            gate.wait(10)
            return "answer", 100

        threads = [threading.Thread(target=batch.send, args=(upload, 500_000), daemon=True) for _ in range(120)]
        try:
            for thread in threads:
                thread.start()
            until(self, lambda: len(sent) == 8)
            time.sleep(0.05)
            self.assertEqual(len(sent), 8)
        finally:
            started = time.monotonic()
            gate.set()
        for thread in threads:
            thread.join(10)
        self.assertEqual(len(sent), 120)
        self.assertLess(time.monotonic() - started, 1.5, "each one that ends lets the next in at once")

    def test_batches_together_leave_connections_for_a_single_call(self):
        api = Transport(delay=0.02, crowd=True)
        with patch.object(client_mod, "WIDEST", 12):
            both = [threading.Thread(target=workbench.run_bulk, args=(api.client, ROWS, Q), daemon=True) for _ in "ab"]
            for run in both:
                run.start()
            for run in both:
                run.join(20)
        self.assertEqual(api.answered, 120)
        self.assertEqual(max(api.widths), 12)
        self.assertEqual(Batch._all_flying, 0)

    def test_a_run_past_the_rate_limit_stays_at_eight_as_it_may_be_slow_enough_to_fit(self):
        cases = ((60, 0, True, 60), (59, 0, False, 59), (60, 1, False, 59), (0, 0, True, 60))
        for rpm, before, wide, answered in cases:
            with self.subTest(rpm=rpm, before=before):
                api = Transport(rpm=rpm, crowd=wide, delay=0.005)
                for _ in range(before):
                    api.guard.check()
                    api.guard.release()
                report = finish(self, api, lambda: workbench.run_bulk(api.client, ROWS, Q))
                self.assertEqual(report["completed"], answered)
                self.assertEqual(max(api.widths) > 8, wide)

    def test_a_call_has_more_time_the_more_others_it_may_wait_behind(self):
        batch, gate, options = Batch(threading.Event(), 400), threading.Event(), []
        for _ in range(60):
            batch.send(lambda: ("answer", 100), 1000)

        def post():
            options.append(Batch.options(30.0))
            gate.wait(10)
            return "answer", 100

        def call():
            batch.join()
            batch.send(post, 1000)

        def seconds(given):
            self.assertEqual(given["retry"].timeout, given["timeout"])
            return given["timeout"]

        self.assertEqual(seconds(Batch.options(30.0)), 30)
        threads = [threading.Thread(target=call, daemon=True) for _ in range(40)]
        try:
            for n, thread in enumerate(threads, 1):
                thread.start()
                until(self, lambda n=n: len(options) == n)
            single, few = Batch.options(30.0), options_now(Batch(threading.Event(), 8))[0]
        finally:
            gate.set()
        for thread in threads:
            thread.join(10)
        self.assertEqual([seconds(options[n - 1]) for n in (1, 8, 12, 16, 32, 40)], [30, 30, 45, 60, 120, 120])
        self.assertEqual([options[n - 1]["retry"].max_retries for n in (1, 8, 9, 40)], [3, 3, 6, 6])
        for given in (single, few):  # beside the batch
            self.assertEqual((seconds(given), given["retry"].max_retries), (120, 3))
            self.assertEqual(given["retry"].http_statuses, RetryPolicy().http_statuses)

    def test_a_failure_that_the_sdk_retries_slows_the_batch_at_once_and_a_refusal_is_left_to_the_batch(self):
        for failure, again in (
            *((JevError("failed", status=status), True) for status in (408, 500, 502, 504, 520)),
            (client_mod.TypeSafeAPIConnectionError("connection reset"), True),
            (TypeSafeAPITimeoutError(30.0), True),
            *((JevError("failed", status=status), False) for status in (*REFUSED, 400, 401, 422)),
        ):
            with self.subTest(failure):
                batch = Batch(threading.Event(), 400)
                for _ in range(24):
                    batch.send(lambda: ("answer", 100), 1000)
                self.assertEqual(batch.limit(), 56)
                self.assertEqual(options_now(batch)[0]["retry"]._retryable(failure), again)
                self.assertEqual(batch.limit(), 8 if again else 58)
                batch.send(lambda: ("answer", 100), 1000)
                self.assertEqual(batch._window, 8.125 if again else 60, "and widens more slowly from there")
                batch._window = 1.0
                batch._sent_again(failure)
                self.assertEqual(batch._window, 1.0, "never wider than it was")

    def test_a_service_that_fails_calls_past_a_number_at_once_still_answers_every_row(self):
        quick = lambda **options: RetryPolicy(**options, backoff_initial=0.01)  # noqa: E731
        for failure in (500, 502, 504, 520, "lost"):
            for most in (9, 24):
                with self.subTest(failure, most=most), patch.object(client_mod, "RetryPolicy", quick):
                    api = Transport(delay=0.04, crowd=True)
                    count = through_sdk(
                        api, lambda flying, sent, failure=failure, most=most: failure if flying > most else None
                    )
                    report = finish(self, api, lambda: workbench.run_bulk(api.client, ROWS, Q))
                    self.assertEqual(report["completed"], 60)
                    self.assertGreater(count["sent"], 60)

    def test_how_often_a_call_that_may_have_been_billed_goes_again(self):
        no_wait = lambda **options: RetryPolicy(**options, backoff_initial=0)  # noqa: E731
        never, every_other = (lambda n: False), (lambda n: n % 2 == 0)
        for what, others, refused, persistence, stops, times in (
            ("in a wide one", 8, never, 300, False, 7),
            ("refused in between", 8, every_other, 300, False, 7),
            ("sent as a single one after one failure", 8, lambda n: n == 2, 0, False, 5),
            ("sent as a single one after five", 8, lambda n: n == 6, 0, False, 7),
            ("the run was stopped", 8, never, 300, True, 4),
            ("in a narrow batch, on a thread whose last call was in a wide one", 0, never, 300, False, 4),
        ):
            batch, api, errors = Batch(threading.Event(), 400), Transport(), []
            for _ in range(16):
                batch.send(lambda: ("answer", 100), 1000)
            batch._flying = others

            def respond(flying, sent, batch=batch, errors=errors, refused=refused, stops=stops):
                batch._flying = 1  # the others are done
                if stops:
                    batch.stop.set()
                if refused(sent):
                    return 503
                errors.append(sent)
                return 500

            through_sdk(api, respond)
            with (
                self.subTest(what),
                patch.multiple(client_mod, RetryPolicy=no_wait, PAUSE_S=0.001, LONGEST_PAUSE_S=0.01),
                patch.object(client_mod, "PERSISTENCE_S", persistence),
                patch.object(client_mod._worker, "batch", batch, create=True),
            ):
                with self.assertRaises(JevError):
                    api.client.system_one({"text": "row"}, Q)
                self.assertEqual(len(errors), times)

    def test_the_batch_itself_sends_only_refused_calls_again(self):
        for status in ("timeout", 400, 408, 422, 500, 502, 504):
            with self.subTest(status):
                api = Transport(refuse=lambda flying, sent, status=status: status if sent == 20 else None, crowd=True)
                report = finish(self, api, lambda: workbench.run_bulk(api.client, ROWS, Q))
                self.assertEqual((report["completed"], report["stopped"]), (59, None))
                self.assertEqual(sorted(api.sent), ROWS, "each row once")
                self.assertEqual(api.batches[0].limit(), 60)

    def test_runs_at_the_same_time_share_the_rate_limit(self):
        api, both = Transport(rpm=60, delay=0.01), threading.Barrier(2)

        class Together(Batch):
            def __enter__(self):
                super().__enter__()
                both.wait(10)
                return self

        run = lambda: workbench.run_bulk(api.client, ROWS[:40], Q)  # noqa: E731
        with patch.object(workbench, "Batch", Together):
            threads = [threading.Thread(target=run, daemon=True) for _ in "ab"]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(20)
        self.assertEqual(api.answered, 60)
        self.assertLessEqual(max(api.widths), 16)
        self.assertEqual(Batch._running, set())


class BudgetTests(unittest.TestCase):
    def test_a_batch_waits_for_holds_that_settle_lower_and_never_overspends(self):
        # The whole run costs 30 holds and there is room for 32, so at most 32 of the 60 rows can be held at once.
        budget = HOLD * 32
        api = Transport(budget, crowd=True)
        report = finish(self, api, lambda: workbench.run_bulk(api.client, ROWS, Q))
        self.assertEqual((report["completed"], report["stopped"]), (60, None))
        self.assertLessEqual(api.most_held, budget)
        self.assertGreater(max(api.widths), 8)
        self.assertEqual(api.guard.snapshot()["reserved_usd"], 0.0)

    def test_a_batch_stops_only_once_a_call_cannot_fit_and_has_answered_its_first_rows(self):
        budget = HOLD * 10.2
        api = Transport(budget)
        report = finish(self, api, lambda: workbench.run_bulk(api.client, ROWS, Q))
        done = [r["index"] for r in report["results"] if "answers" in r]
        # Each answer costs half a hold, and the last one still needs a whole hold free.
        self.assertEqual(len(done), 19)
        self.assertLessEqual(max(done), 19 + 8, "admitted in the order they came, give or take a thread switch")
        self.assertIn("budget", report["stopped"])
        refused = [r for r in report["results"] if "error" in r]
        self.assertEqual(refused[0]["error"], report["stopped"])
        self.assertEqual(sum("skipped" in r for r in report["results"]), 60 - len(done) - len(refused))
        self.assertEqual(len(api.sent), len(done), "a refused or skipped row is never sent")
        self.assertLessEqual(api.guard.spent_usd, budget)
        self.assertEqual(api.guard.snapshot()["reserved_usd"], 0.0)

    def test_a_single_call_is_still_refused_at_once_beside_a_waiting_batch(self):
        gate = threading.Event()
        api = Transport(HOLD * 1.6)
        slow = api.post
        api.client._post_system_one = lambda payload: gate.wait(10) and slow(payload)
        with running(self, api, lambda: workbench.run_bulk(api.client, ROWS[:2], Q)) as result:
            try:
                until(self, lambda: api.guard._waiting)
                with self.assertRaises(JevError) as refused:
                    api.client.system_one({"text": ROWS[0]}, Q)
                self.assertEqual(refused.exception.status, 402)
            finally:
                gate.set()
            self.assertEqual(result()["completed"], 2)

    def test_a_stop_skips_the_calls_still_waiting_for_budget(self):
        api = Transport(HOLD * 4, refuse=lambda flying, sent: 401 if sent == 1 else None, delay=0.05)
        report = finish(self, api, lambda: workbench.run_bulk(api.client, ROWS, Q))
        self.assertEqual(report["stopped"], "refused")
        self.assertLessEqual(len(api.sent), 8, "the four that fit, and any let in just before the stop")
        self.assertEqual(sum("skipped" in r for r in report["results"]), 60 - len(api.sent))
        self.assertEqual(api.guard.snapshot()["reserved_usd"], 0.0)

    def test_calls_waiting_for_budget_go_in_the_order_they_came(self):
        guard, stop, order = SpendGuard(1.0, rpm=0), threading.Event(), []
        guard.check(1.0)

        def call(n):
            guard.check(1.0, Batch(stop, 8))
            order.append(n)
            guard.release(1.0)

        threads = [threading.Thread(target=call, args=(n,), daemon=True) for n in range(8)]
        for n, thread in enumerate(threads, 1):
            thread.start()
            until(self, lambda n=n: len(guard._waiting) == n)
        guard.release(1.0)
        for thread in threads:
            thread.join(10)
        self.assertEqual(order, list(range(8)))

    def test_a_side_whose_only_gap_is_the_refused_row_is_reported_as_stopped(self):
        api = Transport(HOLD * 1.2)
        sides = [([ROWS[0]], MODEL), ([ROWS[1]], MODEL)]
        first, second = finish(self, api, lambda: workbench.run_sides(api.client, sides, Q))
        self.assertEqual((first["completed"], first["stopped"]), (1, None))
        self.assertEqual(second["completed"], 0)
        self.assertIn("budget", second["stopped"])


class ThrottleTests(unittest.TestCase):
    """What a batch does while TypeSafe refuses calls as too busy. The pauses are shorter here."""

    def setUp(self):
        for name, seconds in (("PAUSE_S", 0.01), ("LONGEST_PAUSE_S", 0.04)):
            patcher = patch.object(client_mod, name, seconds)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_a_refused_batch_slows_down_and_answers_every_row(self):
        for status in REFUSED:
            for most in (3, 12):
                with self.subTest(status, most=most):
                    refuse = lambda flying, sent, status=status, most=most: status if flying > most else None  # noqa: E731
                    api = Transport(refuse=refuse, delay=0.01)
                    report = finish(self, api, lambda: workbench.run_bulk(api.client, ROWS, Q))
                    self.assertEqual(report["completed"], 60)
                    self.assertEqual(api.guard.snapshot()["live_calls"], 60)
                    self.assertLess(len(api.sent), 60 * 3, "few calls are refused")

    def test_one_call_at_a_time_tries_while_nothing_is_answered(self):
        end = time.monotonic() + 0.5
        api = Transport(refuse=lambda flying, sent: 503 if sent > 8 and time.monotonic() < end else None)
        report = finish(self, api, lambda: workbench.run_bulk(api.client, ROWS, Q))
        self.assertEqual(report["completed"], 60)
        # Two rounds find out: 24 calls after the first answers, then 70% as many. After those, one per 40 ms.
        self.assertLess(len(api.sent), 60 + 24 + 17 + 0.5 / 0.04 + 8)

    def test_calls_refused_together_slow_the_batch_once(self):
        batch, together = Batch(threading.Event(), 400), threading.Barrier(20)
        for _ in range(24):
            batch.send(lambda: ("answer", 100), 1000)
        self.assertEqual(batch.limit(), 56)
        refusals = [1] * 20

        def post():
            if refusals and refusals.pop():
                together.wait(10)
                raise JevError("refused", status=429)
            return "answer", 100

        threads = [threading.Thread(target=batch.send, args=(post, 1000), daemon=True) for _ in range(20)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(10)
        self.assertEqual(batch.limit(), 39, "70% of 56, and a little wider for each answer since")

    def test_how_far_a_failure_slows_a_batch_and_an_answer_after_it_starts_afresh(self):
        lost, slow, again = (JevError("failed", status=status) for status in (504, 503, 503))

        def after(*outcomes):
            batch = Batch(threading.Event(), 400)
            for failure in [None] * 24 + list(outcomes):
                cuts = batch._enter(1000)
                if failure is None:
                    batch._succeeded(100, 1000)
                else:
                    batch._failed(failure, 1000, cuts)
            return batch

        self.assertEqual(after().limit(), 56)
        self.assertEqual(after(lost).limit(), 56, "the SDK told of it")
        self.assertEqual(after(slow).limit(), 39)
        self.assertEqual(int(after(slow, again)._window), 1, "nothing was answered in between")
        self.assertEqual(int(after(slow, None, again)._window), 27)
        self.assertEqual(after(slow)._pause, 0.02)
        self.assertEqual(after(slow, None)._pause, 0.01)
        self.assertEqual(after(*[slow] * 6)._pause, 0.04)
        with patch.object(client_mod, "PATIENCE_S", 0):
            self.assertEqual(int(after(slow, again, None)._window), 8, "it had given up")

    def test_retry_after_accepts_seconds_milliseconds_and_http_dates(self):
        for headers, seconds in (
            ({"retry-after": "3"}, 3),
            ({"retry-after-ms": "250", "retry-after": "3"}, 0.25),
            ({"retry-after": "Thu, 01 Jan 1970 00:01:40 GMT"}, 10),
            ({"retry-after": "Thu, 01 Jan 1970 00:01:20 GMT"}, 0),
            ({"retry-after": "unknown"}, 0),
            ({"retry-after": "-1"}, 0),
            ({}, 0),
        ):
            with self.subTest(headers), patch.object(time, "time", return_value=90):
                err = JevError("refused", status=429)
                err.__cause__ = client_mod.TypeSafeError()
                err.__cause__.headers = headers
                self.assertEqual(client_mod._retry_after_s(err), seconds)
        self.assertEqual(client_mod._retry_after_s(JevError("no cause")), 0)

    def test_a_limit_per_minute_has_passed_before_a_batch_gives_up(self):
        self.assertGreater(client_mod.PATIENCE_S, 60)

    def test_the_whole_batch_waits_as_long_as_retry_after_says(self):
        for status in REFUSED:
            with self.subTest(status):
                refuse = lambda flying, sent, status=status: status if sent == 20 else None  # noqa: E731
                api = Transport(refuse=refuse, retry_after=0.3)
                report = finish(self, api, lambda: workbench.run_bulk(api.client, ROWS, Q))
                self.assertEqual(report["completed"], 60)
                gaps = [later - sooner for sooner, later in zip(api.times, api.times[1:])]
                self.assertGreater(max(gaps), 0.25)

    def test_a_wait_longer_than_the_patience_fails_the_call_at_once(self):
        api = Transport(refuse=lambda flying, sent: 429 if sent > 8 else None, retry_after=3600)
        report = finish(self, api, lambda: workbench.run_bulk(api.client, ROWS, Q))
        self.assertEqual((report["completed"], len(api.sent)), (8, 60))

    def test_a_calls_latency_leaves_out_what_the_batch_waited(self):
        api = Transport(refuse=lambda flying, sent: 429 if sent == 9 else None, retry_after=0.4)
        report = finish(self, api, lambda: workbench.run_bulk(api.client, ROWS[:20], Q))
        self.assertEqual(report["completed"], 20)
        self.assertLess(max(r["meta"]["latency_ms"] for r in report["results"]), 300)

    def test_a_batch_that_is_never_answered_gives_up_with_the_error_on_each_row(self):
        api = Transport(refuse=lambda flying, sent: 429, delay=0.02)
        with patch.object(client_mod, "PATIENCE_S", 0.2), patch.object(client_mod, "LONGEST_PAUSE_S", 1.0):
            report = finish(self, api, lambda: workbench.run_bulk(api.client, ROWS, Q))
        self.assertEqual((report["completed"], report["stopped"]), (0, None))
        self.assertEqual({r["error"] for r in report["results"]}, {"refused"})
        self.assertEqual(sorted(api.sent[-60:]), ROWS, "then each row is sent once more, as a single call is")
        self.assertGreater(max(api.widths[-60:]), 1, "several at a time")
        self.assertLess(api.times[-1] - api.times[-60], 1.5, "without a pause")

    def test_a_call_refused_when_the_patience_or_the_time_has_run_out_goes_once_more(self):
        for limit in ("PATIENCE_S", "PERSISTENCE_S"):
            with self.subTest(limit), patch.object(client_mod, limit, 0.05):
                # The first eight wait for longer than that and are refused then.
                api = Transport(refuse=lambda flying, sent: 503 if sent <= 8 else None, delay=0.1)
                report = finish(self, api, lambda: workbench.run_bulk(api.client, ROWS[:24], Q))
                self.assertEqual((report["completed"], len(api.sent)), (24, 32))

    def test_a_batch_gives_up_only_after_a_refusal_and_each_call_in_flight_then_goes_once_more(self):
        batch, refusal = Batch(threading.Event(), 400), JevError("refused", status=429)
        batch._answered_at -= 100  # a slow service, which refused nothing yet
        cuts = batch._enter(1000)
        self.assertTrue(batch._failed(refusal, 1000, cuts))
        self.assertFalse(batch._gave_up())
        cuts = batch._enter(1000)
        batch._refused_at -= 100
        self.assertTrue(batch._gave_up())
        self.assertTrue(batch._failed(refusal, 1000, cuts))
        cuts = batch._enter(1000)
        self.assertFalse(batch._failed(refusal, 1000, cuts), "that was the last time")

    def test_rows_not_yet_sent_when_it_gives_up_are_answered_once_typesafe_recovers(self):
        end = time.monotonic() + 0.3
        api = Transport(refuse=lambda flying, sent: 503 if time.monotonic() < end else None, delay=0.05)
        with patch.object(client_mod, "PATIENCE_S", 0.2):
            report = finish(self, api, lambda: workbench.run_bulk(api.client, ROWS, Q))
            self.assertTrue(options_now(api.batches[0])[1], "back to a batch's own pace")
        lost = [r["index"] for r in report["results"] if "error" in r]
        self.assertEqual(lost, list(range(len(lost))), "the first rows, whose patience ran out")
        self.assertGreater(report["completed"], 10)

    def test_a_batch_stops_sending_calls_again_after_a_while_however_many_are_answered(self):
        api = Transport(refuse=lambda flying, sent: 503 if sent % 4 else None)
        with patch.object(client_mod, "PERSISTENCE_S", 0.3):
            report = finish(self, api, lambda: workbench.run_bulk(api.client, ROWS * 3, Q))
            self.assertFalse(options_now(api.batches[0])[1])
        self.assertGreater(report["completed"], 180 / 4)
        self.assertGreater(sum("error" in r for r in report["results"]), 20)

    def test_up_to_eight_calls_do_what_single_calls_do(self):
        api = Transport(refuse=lambda flying, sent: 429)
        report = finish(self, api, lambda: workbench.run_bulk(api.client, ROWS[:8], Q))
        self.assertEqual((report["completed"], len(api.sent)), (0, 8))
        self.assertFalse(options_now(api.batches[0])[1])

    def test_a_stop_skips_the_calls_waiting_for_their_turn(self):
        # Eight answers let more in, TypeSafe refuses those, and the key is rejected when they go again.
        refuse = lambda flying, sent: None if sent <= 8 else 429 if sent <= 24 else 401  # noqa: E731
        api = Transport(refuse=refuse, delay=0.02)
        report = finish(self, api, lambda: workbench.run_bulk(api.client, ROWS, Q))
        self.assertEqual(report["stopped"], "refused")
        self.assertLessEqual(len(api.sent), 24 + 17)
        self.assertGreaterEqual(sum("skipped" in r for r in report["results"]), 60 - 8 - 17)
        self.assertEqual(api.guard.snapshot()["reserved_usd"], 0)

    def test_through_the_sdk_a_refusal_costs_one_request_and_a_server_error_is_retried(self):
        for status in (503, 429, 500):
            with self.subTest(status):
                api = Transport()
                count = through_sdk(api, lambda flying, sent, status=status: status if sent == 3 else None)
                report = finish(self, api, lambda: workbench.run_bulk(api.client, ROWS[:12], Q))
                self.assertEqual((report["completed"], count["sent"]), (12, 13))


class StopTests(unittest.TestCase):
    def test_an_interrupted_run_sends_nothing_more(self):
        stop, started = threading.Event(), []

        def fn(item):
            started.append(item)
            if item == 0:
                raise KeyboardInterrupt
            if stop.wait(5):
                raise CallSkipped()

        with self.assertRaises(KeyboardInterrupt):
            workbench.map_until_stopped(fn, list(range(20)), 4, stop, dict)
        self.assertTrue(stop.is_set())
        self.assertLessEqual(len(started), 4)

    def test_a_server_told_to_exit_waits_for_no_call(self):
        for bye in (None, BrokenPipeError):  # the program that reads the output may be gone
            with (
                self.subTest(bye),
                patch.object(server, "App"),
                patch.object(server, "Server") as made,
                patch.object(server.os, "_exit") as left,
                patch("builtins.print", side_effect=[None, None, None, bye]),
                suppress(BrokenPipeError),
            ):
                made.return_value.serve_forever.side_effect = KeyboardInterrupt
                server.main()
            left.assert_called_once_with(0)

    def test_shield_reports_a_message_whose_call_was_never_sent_as_skipped(self):
        api = Transport(HOLD * 0.5)
        messages = [{"id": i, "from_email": "a@b.example", "body": "hello"} for i in range(20)]
        report = finish(self, api, lambda: shield.check_batch(api.client, messages, {}))
        self.assertEqual((report["completed"], api.sent), (0, []))
        self.assertIn("budget", report["stopped"])
        self.assertEqual([r["id"] for r in report["results"]], list(range(20)))
        self.assertTrue(all(r.get("skipped") or r["status"] == 402 for r in report["results"]))


if __name__ == "__main__":
    unittest.main()
