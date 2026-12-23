"""The one place Jev Lab talks to TypeSafe.

Uses the official `typesafe-sdk` (https://docs.typesafe.ai/api).

Around the call sit two things a demo that spends real money should have:
  * a spend guard (per-run budget and a local rate limit),
  * request/response capture for the "Inspect JSON" drawer, without ever capturing the key.
"""

from __future__ import annotations

import json
import re
import threading
import time
from collections import deque
from contextlib import contextmanager
from email.utils import parsedate_to_datetime
from importlib.metadata import PackageNotFoundError, version
from statistics import median
from typing import Any, Callable, Dict, Iterator, Optional, Set

import typesafe_sdk
from typesafe_sdk import (
    Image,
    RetryPolicy,
    SystemOneResponse,
    TypeSafeAPIConnectionError,
    TypeSafeAPIError,
    TypeSafeClient,
    TypeSafeError,
)

from . import images
from .config import Settings

SDK_VERSION = getattr(typesafe_sdk, "__version__", None)
if SDK_VERSION is None:
    try:
        SDK_VERSION = version("typesafe-sdk")
    except PackageNotFoundError:
        SDK_VERSION = "unknown"

# Published input prices (https://docs.typesafe.ai/models). Output tokens are free. Jev 1.14 and
# 1.13 both cost $0.042 per million input tokens. GET /v1/models does not include a price, so
# unknown ids use the highest published rate: under-counting would let the local budget drift low.
JEV_1_14_INPUT_USD = 0.042 / 1_000_000
JEV_1_13_INPUT_USD = 0.042 / 1_000_000
PRICE_PER_INPUT_TOKEN_USD = JEV_1_14_INPUT_USD
_KNOWN_INPUT_USD = {
    "jev-1.14.0": JEV_1_14_INPUT_USD,
    "jev-1.14": JEV_1_14_INPUT_USD,
    "jev-1.13.0": JEV_1_13_INPUT_USD,
    "jev-1.13": JEV_1_13_INPUT_USD,
    "jev-latest": JEV_1_14_INPUT_USD,
    "jev-preview": JEV_1_14_INPUT_USD,
}
# Aliases move with releases (https://docs.typesafe.ai/models#aliases). jev-latest, the SDKs' default, moved
# from Jev 1.13 to Jev 1.14 when 1.14 shipped on 2026-10-14. Update this when an alias moves. A response's
# "model" field names the version that answered, which is the only sure way to know.
ALIASES = {"jev-latest": "jev-1.14.0", "jev-preview": "jev-1.14.0"}
# A versioned model id, which never moves. Any other name may be an alias.
VERSIONED_MODEL = re.compile(r"jev-\d+\.\d+(\.\d+)?")


def price_per_input_token(model: str) -> float:
    """USD per input token for a model id or alias. Unknown models use the highest known rate."""
    model = model or ""
    if model in _KNOWN_INPUT_USD:
        return _KNOWN_INPUT_USD[model]
    if model.startswith("jev-1.14"):
        return JEV_1_14_INPUT_USD
    if model.startswith("jev-1.13"):
        return JEV_1_13_INPUT_USD
    return max(_KNOWN_INPUT_USD.values())


def has_known_input_price(model: str) -> bool:
    """Whether this exact name or version is in the maintained price table."""
    return model in _KNOWN_INPUT_USD


def resolve_alias(model: str) -> str:
    """The versioned id a known alias points at; other names are returned unchanged."""
    return ALIASES.get(model or "", model or "")


def is_versioned(model: str) -> bool:
    """True for an id such as jev-1.14.0, which always asks the same model; False for an alias such as jev-latest."""
    return bool(VERSIONED_MODEL.fullmatch(model or ""))


def pin_note(model: str, tuned_on: Optional[str] = None) -> Optional[str]:
    """Why a gate that asks `model` may not get the answers it was tuned on, or None when it asks a versioned id.

    tuned_on: the versioned id that answered the run the gate was tuned on, when it was recorded."""
    if not model or is_versioned(model):
        return None
    now = ALIASES.get(model)
    if tuned_on and now and now != tuned_on:
        return (
            "%s now points to %s, but these thresholds were tuned on answers from %s. Run the check to see "
            "whether the gate still holds on %s." % (model, now, tuned_on, now)
        )
    tuned = (" These thresholds were tuned on answers from %s." % tuned_on) if tuned_on else ""
    return (
        "Asks %s, an alias that moves to a new version when TypeSafe ships one, and thresholds tuned on one "
        "version may not hold on the next.%s To pin it, run the dataset in Bulk and save the check again."
        % (model, tuned)
    )


def supports_box(model: str) -> bool:
    """Box questions need Jev 1.14 or later. Known aliases resolve per the docs; unknown ids are assumed current."""
    return not resolve_alias(model).startswith(("jev-1.13", "jev-1.12", "jev-1.11", "jev-1.10"))


def estimate_reserve_usd(payload: dict, model: str, image_uses: int = 0) -> float:
    """A high estimate of what this request will cost, held until the call settles.

    Two characters per token over-counts typical JSON. Images get a generous fixed allowance per
    use, because their token counts are not published yet. record() replaces the hold with the
    billed token cost, and a failed call releases it.
    """
    text = {k: v for k, v in payload.items() if k != "assets"}
    raw = json.dumps(text, separators=(",", ":"), ensure_ascii=False)
    tokens = max(64, (len(raw) + 1) // 2) + image_uses * images.RESERVE_TOKENS_PER_IMAGE
    return tokens * price_per_input_token(model)


def request_reserve_usd(state: Any, questions: Dict[str, dict], model: str, refs: Any = ()) -> float:
    """estimate_reserve_usd for the request system_one() builds from these parts. refs: the image references sent
    with it (only their names count; each use in the state or questions adds an image). jev/estimate.py adds these up
    for a spend preview, so a preview prices exactly what a call holds against the budget."""
    payload = {"state": state, "model": model, "questions": questions}
    return estimate_reserve_usd(payload, model, images.count_uses(refs or {}, state, questions))


class JevError(Exception):
    def __init__(self, message: str, status: Optional[int] = None, body: Any = None):
        super().__init__(message)
        self.status = status
        self.body = body


class _SystemOneResponse(SystemOneResponse):
    """Keep SDK validation for answers and usage when a response omits its model name."""

    model: Optional[str] = None


class JevResult:
    """One System One call: typed answers plus everything the UI shows about the call."""

    def __init__(self, request: dict, response: dict, latency_ms: float, backend: str = ""):
        self.request = request
        self.response = response
        self.latency_ms = latency_ms
        self.backend = backend
        self.answers: Dict[str, dict] = response.get("answers", {})
        self.model: str = response.get("model") or ""
        self.usage: dict = response.get("usage") or {}

    @property
    def input_tokens(self) -> int:
        return int(self.usage.get("input_tokens") or 0)

    @property
    def cost_usd(self) -> float:
        return self.input_tokens * price_per_input_token(self.model)

    def meta(self) -> dict:
        return {
            "model": self.model,
            "reported_model": self.response.get("model"),
            "latency_ms": round(self.latency_ms, 1),
            "question_count": len(self.request.get("questions", {})),
            "input_tokens": self.input_tokens,
            "output_tokens": int(self.usage.get("output_tokens") or 0),
            "cost_usd": self.cost_usd,
            "backend": self.backend,
        }

    def trace(self) -> dict:
        return {"request": self.request, "response": self.response, "meta": self.meta()}


class CallSkipped(Exception):
    """A batch stopped before this call was sent, so nothing was asked or billed."""


# How a batch sets its pace (Batch).
STEADY_CONCURRENCY = 8  # calls at a time that a slow service, a slow upload and a run past its rate limit still manage
WIDEST = 90  # calls at a time, over all batches. The SDK keeps 100 connections, and single calls need some of them.
PATIENCE_S = 75.0  # how long a batch that is refused waits for an answer: a limit per minute has passed by then
PERSISTENCE_S = 300.0  # how long it sends refused calls again in all, however slowly answers come
PAUSE_S, LONGEST_PAUSE_S = 0.25, 2.0  # between tries, doubling while nothing is answered
REFUSED = (429, 503, 529)  # too busy: the call was not taken on, so sending it again cannot be billed twice
RETRIED = RetryPolicy().http_statuses - set(REFUSED)  # what the SDK sends again itself, as it does lost connections
RETRIES, WIDE_RETRIES = 3, 6  # how often it does, at most: for a call that was sent beside many others, more often
# .batch: the Batch a pool thread works for. Of its call, .single: it is sent as one outside a batch is, .retries: how
# often the SDK may send it again, .resent: how often it did.
_worker = threading.local()


class Batch:
    """The calls of one run, sent as fast as TypeSafe and the connection take them. It begins with `start` at a time.
    Each answer that comes about as quickly as the first ones did lets two more in. Slower answers mean that calls wait
    behind each other, which finishes nothing sooner and can end in a timeout, so the batch narrows again.

    The threads of its pool join it. Their calls through JevClient then wait where a single call fails at once: for
    budget that calls in flight hold (SpendGuard.check), and while TypeSafe refuses calls as too busy (send)."""

    _room = threading.Condition()  # guards the state of every batch, and wakes the calls that wait for their turn
    _all_flying = 0
    _running: Set[Batch] = set()

    def __init__(self, stop: threading.Event, calls: int, start: int = STEADY_CONCURRENCY, widest: int = WIDEST):
        self.stop = stop
        self.left = calls  # how many SpendGuard.check has not let in yet
        self._alone = calls <= STEADY_CONCURRENCY  # so few that each does what a single call does
        self._start, self._widest = min(start, widest), widest
        self._window = float(self._start)
        self._flying = self._data = 0
        self._answers = self._answered_data = 0
        self._answered_at = time.monotonic()
        self._latest: deque = deque(maxlen=STEADY_CONCURRENCY)  # how long the latest answers took
        self._usual: Optional[float] = None  # how long the first ones did
        self._refused_at: Optional[float] = None  # the first time
        self._slowed = False
        self._cuts, self._answered_since_cut = 0, True
        self._pause, self._resume = PAUSE_S, 0.0

    def __enter__(self) -> "Batch":
        Batch._running.add(self)
        return self

    def __exit__(self, *_: Any) -> None:
        Batch._running.discard(self)

    @classmethod
    def all_left(cls) -> int:
        return sum(batch.left for batch in tuple(cls._running))

    def join(self) -> None:
        _worker.batch = self

    def limit(self) -> int:
        """How many calls to have begun. Of those, send() holds back what the pace does not allow yet."""
        return max(self._start, int(self._window))

    def stay_narrow(self) -> None:
        """Never go past the width the batch began with: a wider run would hit the rate limit that this one may not."""
        self._widest = self._start

    @classmethod
    def options(cls, timeout: float) -> dict:
        """How long the SDK waits for the answer to a call of this thread, and when it sends the call again. An answer
        has more time the more calls of all batches it may wait behind. A call of a batch that was sent beside more
        than the batch begins with has more tries, since TypeSafe might have answered it among fewer. The SDK asks
        _sent_again() about each failure of those, so that the batch slows down at the first one."""
        timeout *= min(4.0, max(1.0, cls._all_flying / STEADY_CONCURRENCY))
        batch: Optional[Batch] = getattr(_worker, "batch", None)
        if batch is None:
            return {"timeout": timeout, "retry": RetryPolicy(max_retries=RETRIES, timeout=timeout)}
        if batch._flying > batch._start:
            _worker.retries = WIDE_RETRIES
        left = _worker.retries - _worker.resent
        if _worker.single:
            return {"timeout": timeout, "retry": RetryPolicy(max_retries=min(RETRIES, left), timeout=timeout)}
        policy = RetryPolicy(
            max_retries=left,
            timeout=timeout,
            http_statuses=set(),
            api_connection_error=False,
            api_timeout_error=False,
            predicate=batch._sent_again,
        )
        return {"timeout": timeout, "retry": policy}

    def _sent_again(self, err: BaseException) -> bool:
        """Whether the SDK may send a failed call again itself: when it does for a single call, but for refused ones."""
        if not (isinstance(err, TypeSafeAPIConnectionError) or getattr(err, "status", None) in RETRIED):
            return False
        with self._room:  # too many calls at once may be why
            self._window, self._slowed = min(self._window, float(self._start)), True
        _worker.resent += 1
        return _worker.resent <= RETRIES or not self.stop.is_set()

    def send(self, post: Callable[[], tuple], data: int) -> tuple:
        """post(), which returns the answer and how long it took, once it is this call's turn. A refused call goes
        again, until nothing has been answered for PATIENCE_S or PERSISTENCE_S have passed. From then on each call left
        is sent once, as a single one is. data: about how many bytes the call uploads."""
        _worker.retries, _worker.resent = RETRIES, 0
        while True:
            cuts = self._enter(data)
            try:
                answer = post()
            except BaseException as err:
                if not self._failed(err, data, cuts):
                    raise
            else:
                self._succeeded(answer[1], data)
                return answer

    def _enter(self, data: int) -> int:
        with self._room:
            while True:
                if self.stop.is_set():
                    raise CallSkipped()
                gave_up = self._gave_up()
                pause = 0.0 if gave_up else self._resume - time.monotonic()
                if pause <= 0 and self._has_room(data, self._start if gave_up else int(self._window)):
                    break
                # Nobody calls when a pause ends or the batch stops.
                self._room.wait(min(pause, 0.2) if pause > 0 else 0.2)
            self._flying += 1
            Batch._all_flying += 1
            self._data += data
            _worker.single = self._alone or gave_up
            return self._cuts

    def _has_room(self, data: int, width: int) -> bool:
        if self._flying >= width or Batch._all_flying >= WIDEST:
            return False
        # Text answers say little about how fast pictures upload: past the first few calls, no more than twice as much
        # data as this many calls had so far.
        return self._flying < self._start or self._data + data <= 2 * width * self._answered_data / self._answers

    def _leave(self, data: int) -> None:
        self._flying -= 1
        Batch._all_flying -= 1
        self._data -= data
        self._room.notify_all()

    def _succeeded(self, took_ms: float, data: int) -> None:
        with self._room:
            self._leave(data)
            if self._gave_up():
                self._window = float(self._start)
            self._answered_at = time.monotonic()
            self._answered_since_cut, self._pause = True, PAUSE_S
            self._answers += 1
            self._answered_data += data
            self._latest.append(took_ms)
            judged = [took_ms]
            if self._usual is None:
                if len(self._latest) < STEADY_CONCURRENCY:
                    return
                self._usual, judged = median(self._latest), list(self._latest)
            # A little longer is fine for a batch that is little wider than it began, half as long again for a wide one.
            allowed = self._usual * min(1.5, 1 + self._window / (10 * self._start))
            quick = sum(self._window < self._start or ms <= allowed for ms in judged)
            self._window = min(self._widest, self._window + quick * (1 / self._window if self._slowed else 2))
            if len(self._latest) == STEADY_CONCURRENCY and median(self._latest) > allowed:
                self._window = max(min(self._start, self._window), self._window * allowed / median(self._latest))
                self._latest.clear()

    def _failed(self, err: BaseException, data: int, cuts: int) -> bool:
        """Slow down if TypeSafe refused the call. True: send it again."""
        with self._room:
            self._leave(data)
            wait_s = _retry_after_s(err)
            if _worker.single or getattr(err, "status", None) not in REFUSED or wait_s > PATIENCE_S:
                return False
            now = time.monotonic()
            self._refused_at = self._refused_at or now
            if cuts == self._cuts:  # calls in flight together are refused together, and slow the batch down once
                self._cuts, self._slowed = self._cuts + 1, True
                self._window = max(1.0, self._window * 0.7) if self._answered_since_cut else 1.0
                self._resume = max(self._resume, now + self._pause)
                self._pause, self._answered_since_cut = min(LONGEST_PAUSE_S, 2 * self._pause), False
            self._resume = max(self._resume, now + wait_s)
            return True

    def _gave_up(self) -> bool:
        if self._refused_at is None:
            return False
        now = time.monotonic()
        waited = now - max(self._answered_at, self._refused_at)
        return waited > PATIENCE_S or now - self._refused_at > PERSISTENCE_S


def _retry_after_s(err: BaseException) -> float:
    headers = getattr(err.__cause__, "headers", None) or {}
    for name, unit in (("retry-after-ms", 1000), ("retry-after", 1)):
        try:
            return max(0.0, float(headers[name]) / unit)
        except (KeyError, ValueError):
            continue
    # Retry-After can also be an absolute HTTP date.
    try:
        return max(0.0, parsedate_to_datetime(headers["retry-after"]).timestamp() - time.time())
    except (KeyError, TypeError, ValueError, OverflowError, OSError):
        return 0.0


class SpendGuard:
    """Per-process budget and rate limit for live calls.

    check() holds reserve_usd against the budget until record() or release(). Concurrent calls
    therefore see each other's reservations instead of all reading the same spent total.
    """

    def __init__(self, budget_usd: float = 2.0, rpm: int = 120, *, wait_for_rate_limit: bool = False):
        self.budget_usd = budget_usd
        self.rpm = rpm
        self._wait_for_rate_limit = wait_for_rate_limit
        self.spent_usd = 0.0
        self.reserved_usd = 0.0
        self.live_calls = 0
        self.input_tokens = 0
        self._times: deque = deque()
        self._in_flight = 0
        self._lock = threading.Lock()
        self._waiting: deque = deque()  # a Condition per batch call held back by _wait_for_room, oldest first

    def check(self, reserve_usd: float = 0.0, batch: Optional[Batch] = None) -> None:
        """Admit a call or raise 402 or 429. A call of a batch that only the holds of calls in flight keep out waits
        for them to settle, and raises CallSkipped if the batch stops meanwhile."""
        reserve_usd = max(0.0, float(reserve_usd))
        while True:
            with self._lock:
                if batch is not None:
                    self._wait_for_room(reserve_usd, batch.stop)
                if not self._fits(self.reserved_usd + reserve_usd):
                    raise JevError(
                        "This server run has spent its $%.2f budget ($%.4f recorded, $%.4f held by calls "
                        "still running, %d live calls). Restart it with JEV_LAB_BUDGET_USD=<amount> to allow more."
                        % (self.budget_usd, self.spent_usd, self.reserved_usd, self.live_calls),
                        status=402,
                    )
                now = time.monotonic()
                while self._times and self._times[0] + 60 <= now:
                    self._times.popleft()
                if batch is not None and 0 < self.rpm < len(self._times) + Batch.all_left():
                    batch.stay_narrow()
                if self.rpm <= 0 or len(self._times) < self.rpm:
                    self._times.append(now)
                    self._in_flight += 1
                    self.reserved_usd += reserve_usd
                    if batch is not None:
                        batch.left -= 1
                    return
                if not self._wait_for_rate_limit:
                    raise JevError(
                        "Local rate limit: more than %d live calls in the last minute. Wait a moment." % self.rpm,
                        status=429,
                    )
                delay = self._times[0] + 60 - now
            # A sleeping caller holds neither the lock nor any budget.
            time.sleep(delay)

    def _fits(self, extra_usd: float) -> bool:
        return self.budget_usd <= 0 or self.spent_usd + extra_usd <= self.budget_usd

    def _wait_for_room(self, reserve_usd: float, stop: threading.Event) -> None:
        """Called with the lock, which waiting gives up. Calls go in the order they came, so a run cut short by its
        budget has answered its first rows. Only a call in flight or the call ahead is ever waited for, and each
        wakes the next one when it is done, so the queue always moves."""
        turn = threading.Condition(self._lock)
        self._waiting.append(turn)
        try:
            while not stop.is_set() and (
                self._waiting[0] is not turn
                or (self._in_flight and self._fits(reserve_usd) and not self._fits(self.reserved_usd + reserve_usd))
            ):
                turn.wait()
        finally:
            self._waiting.remove(turn)
            self._wake_next()
        if stop.is_set():
            raise CallSkipped()

    def _wake_next(self) -> None:
        if self._waiting:
            self._waiting[0].notify()

    def _settle(self, reserve_usd: float) -> None:
        self._in_flight = max(0, self._in_flight - 1)
        # Adding and subtracting holds leaves a rounding residue, which must not outlast the last of them.
        left = self.reserved_usd - max(0.0, float(reserve_usd)) if self._in_flight else 0.0
        self.reserved_usd = max(0.0, left)
        self._wake_next()

    def release(self, reserve_usd: float = 0.0) -> None:
        """Drop a hold when the call failed and nothing should be billed."""
        with self._lock:
            self._settle(reserve_usd)

    def record(self, result: JevResult, reserve_usd: float = 0.0) -> None:
        with self._lock:
            self.live_calls += 1
            self.input_tokens += result.input_tokens
            self.spent_usd += result.cost_usd
            self._settle(reserve_usd)

    def snapshot(self) -> dict:
        with self._lock:
            return {
                "budget_usd": self.budget_usd,
                "spent_usd": self.spent_usd,
                "reserved_usd": self.reserved_usd,
                "live_calls": self.live_calls,
                "input_tokens": self.input_tokens,
                "rpm": self.rpm,
            }


class JevClient:
    def __init__(
        self,
        settings: Optional[Settings] = None,
        guard: Optional[SpendGuard] = None,
        api_key: Optional[str] = None,
        timeout: float = 30.0,
    ):
        self.settings = settings or Settings()
        self.timeout = timeout
        self._memory_key = api_key
        self._model_override: Optional[str] = None
        self.guard = guard or SpendGuard(self.settings.budget_usd, self.settings.rpm)
        self._sdk = None
        self._sdk_key: Optional[str] = None
        self._lock = threading.Lock()

    # --- key management ---------------------------------------------------------------------

    @property
    def model(self) -> str:
        return self._model_override or self.settings.model

    @property
    def model_source(self) -> str:
        return "selected" if self._model_override else "settings"

    def set_model(self, model: Optional[str]) -> None:
        """Use another model for this server run; None returns to TYPESAFE_DEFAULT_MODEL."""
        self._model_override = (model or "").strip() or None

    @property
    def base_url(self) -> str:
        return self.settings.base_url

    @property
    def api_key(self) -> Optional[str]:
        return self._memory_key or self.settings.api_key

    @property
    def key_source(self) -> Optional[str]:
        if self._memory_key:
            return "memory"
        return self.settings.key_source

    @property
    def configured(self) -> bool:
        return bool(self.api_key)

    @property
    def backend(self) -> str:
        return "typesafe-sdk %s" % SDK_VERSION

    def set_api_key(self, key: Optional[str]) -> None:
        """Use a key for this run; None returns to the one in the settings."""
        self._memory_key = (key or "").strip() or None

    def reload_settings(self) -> None:
        self.settings.reload_file()

    # --- calls ------------------------------------------------------------------------------

    def system_one(
        self,
        state: Any,
        questions: Dict[str, dict],
        assets: Optional[Dict[str, dict]] = None,
        model: Optional[str] = None,
    ) -> JevResult:
        """One call. `assets` maps reference -> entry from jev.images.asset(); each reference must
        appear in the state or questions. Images and Box questions send the images header."""
        model = model or self.model
        payload: dict = {"state": state, "model": model, "questions": questions}
        if assets:
            missing = images.unreferenced(assets, state, questions)
            if missing:
                raise images.ImageError("Image %s is not referenced in the state or questions." % missing[0])
            payload["assets"] = assets
        if not self.api_key:
            raise JevError(
                "No TypeSafe API key yet. Click “Connect API key” in the top-right, or add TYPESAFE_API_KEY to .env.",
                status=401,
            )
        reserve = request_reserve_usd(state, questions, model, assets)

        def post() -> tuple:
            started = time.perf_counter()
            response = self._post_system_one(payload)
            return response, (time.perf_counter() - started) * 1000

        batch: Optional[Batch] = getattr(_worker, "batch", None)
        self.guard.check(reserve, batch)
        try:
            # The text counts as 1 KB, next to nothing beside a picture.
            data = 1000 + sum(len(entry["data"]) for entry in (assets or {}).values())
            response, latency_ms = batch.send(post, data) if batch else post()
        except BaseException:
            self.guard.release(reserve)
            raise
        shown = dict(payload)
        if assets:
            shown["assets"] = {ref: images.trace_asset(entry) for ref, entry in assets.items()}
        result = JevResult(shown, response, latency_ms, backend=self.backend)
        self.guard.record(result, reserve)
        return result

    def models(self) -> dict:
        if not self.api_key:
            raise JevError("No TypeSafe API key configured.", status=401)
        with _sdk_errors():
            return self._sdk_client().models.list().raw_http_response.json()

    # --- SDK transport ----------------------------------------------------------------------

    def _sdk_client(self):
        with self._lock:
            key = self.api_key
            if self._sdk is None or self._sdk_key != key:
                self._sdk = TypeSafeClient(
                    api_key=key,
                    model=self.model,
                    base_url=self.base_url,
                    timeout=self.timeout,
                    retry=RetryPolicy(max_retries=RETRIES, timeout=self.timeout),
                )
                self._sdk_key = key
            return self._sdk

    def _post_system_one(self, payload: dict) -> dict:
        assets = payload.get("assets") or {}
        headers = {images.IMAGES_HEADER: "true"} if images.needs_images_header(payload["questions"], assets) else None
        with _sdk_errors():
            # The SDK uploads each image as a multipart file part, the transport TypeSafe recommends.
            response = self._sdk_client().system_one(
                payload["state"],
                payload["questions"],
                model=payload["model"],
                assets={ref: Image(entry["data"]) for ref, entry in assets.items()} or None,
                extra_headers=headers,
                response_model=_SystemOneResponse,
                **Batch.options(self.timeout),
            )
            return response.raw_http_response.json()


@contextmanager
def _sdk_errors() -> Iterator[None]:
    """Turn the SDK's exceptions into JevError, which carries the model's error status."""
    try:
        yield
    except TypeSafeAPIError as err:
        raise JevError(_error_message(err.status, err.body), status=err.status, body=err.body) from err
    except TypeSafeAPIConnectionError as err:
        raise JevError("Could not reach TypeSafe: %s" % err) from err
    except TypeSafeError as err:
        raise JevError(str(err)) from err


def _error_message(status: int, body: Any) -> str:
    detail = body.get("detail") if isinstance(body, dict) else None
    if isinstance(detail, dict) and detail.get("message"):
        text = detail["message"]
    elif detail:
        text = json.dumps(detail)[:400]
    else:
        text = str(body)[:400]
    if status in (401, 403):
        return "TypeSafe rejected the API key (%s): %s" % (status, text)
    if status == 422:
        return "TypeSafe could not validate the request (422): %s" % text
    if status == 429:
        return "TypeSafe rate limit (429): %s" % text
    return "TypeSafe error %s: %s" % (status, text)


# --- small helpers for building questions ----------------------------------------------


def noul(instructions: Any, yes: Any = None, no: Any = None) -> dict:
    q: dict = {"type": "noul", "instructions": instructions}
    if yes is not None or no is not None:
        q["criteria"] = {"true": yes, "false": no}
    return q


def choice(instructions: Any, criteria: Dict[str, Any]) -> dict:
    return {"type": "choice", "instructions": instructions, "criteria": criteria}


def score(instructions: Any, levels: list) -> dict:
    return {"type": "score", "instructions": instructions, "criteria": levels}


def box(instructions: Any) -> dict:
    """Where something is in an image: four edges as fractions of its width and height (Jev 1.14+)."""
    return {"type": "box", "instructions": instructions}


def chosen(answer: dict) -> tuple:
    """(value, probability of that value) for a Choice answer."""
    value = answer["choice"]
    return value, float(answer.get("probabilities", {}).get(value, answer.get("confidence", 0.0)))


def ranked(answer: dict, limit: int = 3) -> list:
    probs = answer.get("probabilities", {})
    return [
        {"value": k, "prob": float(v)} for k, v in sorted(probs.items(), key=lambda kv: kv[1], reverse=True)[:limit]
    ]
