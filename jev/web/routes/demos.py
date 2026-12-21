"""The demos: the homepage playground, Shield, Dispatch, Autopilot, Claims, Counter, Reviews, Find and Play."""

from __future__ import annotations

import math

from ... import claims, counter, find, hello, images, reviews, shield
from ...autopilot import find_message
from ...client import JevError
from ...play import TurnConflict
from ...scenarios import COMMANDS, INBOX
from ...world import TEMPLATES
from ..app import App, BadRequest
from ..fields import bad_request, optional_object, timed

MAX_SHIELD_BATCH = 50


def image_samples(_app: App, _body: dict) -> dict:
    return {
        "samples": [
            {"name": name, "about": about, "url": "/img/samples/%s.png" % name}
            for name, about in images.SAMPLES.items()
        ],
        "limits": {"min_side": images.MIN_SIDE, "max_side": images.MAX_SIDE, "max_images": images.MAX_IMAGES},
    }


def scenarios(_app: App, _body: dict) -> dict:
    return {
        "inbox": [dict(m) for m in INBOX],
        "commands": COMMANDS,
        "templates": TEMPLATES,
        "hello_examples": hello.EXAMPLES,
    }


def _text(body: dict) -> str:
    text = body.get("text") or ""
    if not isinstance(text, str):
        raise BadRequest("text must be a string")
    return text.strip()


def ask_hello(app: App, body: dict) -> dict:
    text = _text(body)
    if not text:
        raise BadRequest("text is required")
    return hello.ask(app.client, text[:4000])


# --- Shield --------------------------------------------------------------------------------


def shield_check(app: App, body: dict) -> dict:
    vendors = app.world.state["vendors"]
    return shield.check(app.client, body.get("message") or {}, vendors, body.get("weights"), body.get("policy"))


def shield_rescore(_app: App, body: dict) -> dict:
    """Re-weight existing judgments. Pure code: no Jev call."""
    answers, fact = body.get("answers"), body.get("fact")
    if not isinstance(answers, dict) or not isinstance(fact, dict):
        raise BadRequest("answers and fact must be objects")
    weights = shield.check_numbers("weights", body.get("weights"))
    policy = shield.check_numbers("policy", body.get("policy"))
    with bad_request(KeyError, TypeError, ValueError, OverflowError, prefix="Invalid Shield answers: "):
        return timed(lambda: {"verdict": shield.verdict(answers, fact, weights, policy)})


def shield_batch(app: App, body: dict) -> dict:
    messages = body.get("messages")
    if messages is None:
        messages = [dict(m) for m in INBOX]
    if not isinstance(messages, list):
        raise BadRequest("messages must be a list")
    vendors = app.world.state["vendors"]
    return shield.check_batch(app.client, messages[:MAX_SHIELD_BATCH], vendors, body.get("weights"), body.get("policy"))


# --- Dispatch ------------------------------------------------------------------------------


def dispatch_command(app: App, body: dict) -> dict:
    text = _text(body)[:1000]
    if not text:
        raise BadRequest("text is required")
    return app.approvals.command(
        app.client, text, body.get("editor", "default"), body.get("sequence", 0), bool(body.get("execute"))
    )


def dispatch_replan(app: App, body: dict) -> dict:
    return app.approvals.replan(
        body.get("generation"), body.get("editor", "default"), body.get("preview"), body.get("override")
    )


def dispatch_execute(app: App, body: dict) -> dict:
    return app.approvals.execute(
        body.get("generation"),
        body.get("editor", "default"),
        body.get("preview"),
        body.get("tool"),
        body.get("exec_args"),
    )


def dispatch_world(app: App, _body: dict) -> dict:
    return app.world.snapshot()


def dispatch_reset(app: App, _body: dict) -> dict:
    return app.approvals.reset()


# --- Autopilot -----------------------------------------------------------------------------


def autopilot_process(app: App, body: dict) -> dict:
    message = find_message(INBOX, body.get("id")) if body.get("id") else body.get("message")
    if not message:
        raise BadRequest("Unknown message")
    return app.autopilot.process_with_worlds(message, body.get("generation"))


def autopilot_resolve(app: App, body: dict) -> dict:
    return app.autopilot.resolve_with_worlds(body.get("id"), bool(body.get("approve")), body.get("generation"))


def autopilot_state(app: App, _body: dict) -> dict:
    return app.autopilot.snapshot()


def autopilot_reset(app: App, _body: dict) -> dict:
    return app.autopilot.reset()


def autopilot_benchmark(app: App, body: dict) -> dict:
    if not app.client.configured:
        raise JevError("The benchmark measures live calls, so it needs an API key.", status=401)
    return app.autopilot.benchmark(find_message(INBOX, body.get("id")) or INBOX[1])


# --- Claims --------------------------------------------------------------------------------


def claims_setup(app: App, _body: dict) -> dict:
    return {
        "orders": [dict(claims.order_facts(app.world, oid), id=oid) for oid in app.world.snapshot()["orders"]],
        "policy": claims.DEFAULT_POLICY,
        "samples": image_samples(app, {})["samples"],
        "examples": claims.EXAMPLES,
    }


def claims_check(app: App, body: dict) -> dict:
    order = str(body.get("order") or "")
    if order not in app.world.state["orders"]:
        raise BadRequest("Choose an order.")
    policy = optional_object(body, "policy")
    image = images.parse_upload(body.get("image") or {})
    return claims.check(app.client, app.world, order, str(body.get("note") or ""), image, policy)


def claims_decide(_app: App, body: dict) -> dict:
    """Re-apply a changed policy to existing answers. Pure code: no Jev call."""
    answers, facts = body.get("answers"), body.get("facts")
    if not isinstance(answers, dict) or not isinstance(facts, dict):
        raise BadRequest("answers and facts must be objects")
    policy = optional_object(body, "policy")
    with bad_request(KeyError, TypeError, ValueError, OverflowError, prefix="Invalid claim answers: "):
        return timed(lambda: claims.redecide(answers, facts, policy))


# --- Counter -------------------------------------------------------------------------------


def counter_setup(_app: App, _body: dict) -> dict:
    return {"examples": counter.EXAMPLES, "policy": counter.DEFAULT_POLICY}


def counter_turn(app: App, body: dict) -> dict:
    with bad_request(ValueError):
        return counter.turn(app.client, body.get("transcript"), body.get("turn_answers", []), body.get("policy"))


def counter_decide(_app: App, body: dict) -> dict:
    def replay() -> dict:
        policy = counter.full_policy(body.get("policy"))
        return {"decisions": counter.decide(body.get("turn_answers"), policy), "policy": policy}

    with bad_request(ValueError):
        return timed(replay)


# --- Reviews -------------------------------------------------------------------------------


def reviews_setup(_app: App, _body: dict) -> dict:
    return {
        "examples": reviews.EXAMPLES,
        "policy": reviews.DEFAULT_POLICY,
        "teams": reviews.TEAMS,
        "topic_teams": reviews.TOPIC_TEAM,
        "channels": reviews.CHANNELS,
        "actions": reviews.ACTIONS,
    }


def reviews_check(app: App, body: dict) -> dict:
    with bad_request(ValueError):
        review, policy = reviews.clean_review(body.get("review")), reviews.check_policy(body.get("policy"))
    return reviews.check(app.client, review, policy)


def reviews_decide(_app: App, body: dict) -> dict:
    """Re-apply a changed policy to existing answers. Pure code: no Jev call."""
    with bad_request(ValueError):
        return timed(lambda: reviews.redecide(body.get("answers"), body.get("review"), body.get("policy")))


# --- Find ----------------------------------------------------------------------------------


def find_sample(_app: App, _body: dict) -> dict:
    return {"text": find.load_sample(), "queries": find.SAMPLE_QUERIES}


def find_search(app: App, body: dict) -> dict:
    text = body["text"] if "text" in body else find.load_sample()
    if not isinstance(text, str):
        raise BadRequest("Document text must be a string.")
    queries = body.get("queries", [])
    if isinstance(queries, str):
        queries = [queries]
    if not isinstance(queries, list) or not all(isinstance(q, str) for q in queries):
        raise BadRequest("Queries must be a string or a list of strings.")
    with bad_request(ValueError):
        return find.search(app.client, text, queries)


# --- Play ----------------------------------------------------------------------------------


def play_new(app: App, body: dict) -> dict:
    seed = body.get("seed")
    if isinstance(seed, bool) or (seed is not None and not isinstance(seed, (int, float, str))):
        raise BadRequest("Game seed must be a number or text.")
    if isinstance(seed, float) and not math.isfinite(seed):
        raise BadRequest("Game seed must be finite.")
    return app.games.new(seed)


def play_ask(app: App, body: dict) -> dict:
    text = body.get("text", "")
    if not isinstance(text, str):
        raise BadRequest("The question must be text.")
    try:
        return app.games.ask(str(body.get("id", "")), text, body.get("expected_turn"))
    except TurnConflict:  # a ValueError that carries the game the page needs
        raise
    except ValueError as err:
        raise BadRequest(str(err)) from err


def play_giveup(app: App, body: dict) -> dict:
    return app.games.give_up(str(body.get("id", "")))


ROUTES = {
    ("GET", "/api/images/samples"): image_samples,
    ("GET", "/api/scenarios"): scenarios,
    ("POST", "/api/hello"): ask_hello,
    ("POST", "/api/shield"): shield_check,
    ("POST", "/api/shield/rescore"): shield_rescore,
    ("POST", "/api/shield/batch"): shield_batch,
    ("POST", "/api/dispatch"): dispatch_command,
    ("POST", "/api/dispatch/replan"): dispatch_replan,
    ("POST", "/api/dispatch/execute"): dispatch_execute,
    ("GET", "/api/dispatch/world"): dispatch_world,
    ("POST", "/api/dispatch/reset"): dispatch_reset,
    ("POST", "/api/autopilot/process"): autopilot_process,
    ("POST", "/api/autopilot/resolve"): autopilot_resolve,
    ("GET", "/api/autopilot/state"): autopilot_state,
    ("POST", "/api/autopilot/reset"): autopilot_reset,
    ("POST", "/api/autopilot/benchmark"): autopilot_benchmark,
    ("GET", "/api/claims/setup"): claims_setup,
    ("POST", "/api/claims/check"): claims_check,
    ("POST", "/api/claims/decide"): claims_decide,
    ("GET", "/api/counter/setup"): counter_setup,
    ("POST", "/api/counter/turn"): counter_turn,
    ("POST", "/api/counter/decide"): counter_decide,
    ("GET", "/api/reviews/setup"): reviews_setup,
    ("POST", "/api/reviews/check"): reviews_check,
    ("POST", "/api/reviews/decide"): reviews_decide,
    ("GET", "/api/find/sample"): find_sample,
    ("POST", "/api/find"): find_search,
    ("POST", "/api/play/new"): play_new,
    ("POST", "/api/play/ask"): play_ask,
    ("POST", "/api/play/giveup"): play_giveup,
}
