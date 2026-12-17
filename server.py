#!/usr/bin/env python3
"""Jev Lab: a local server for the demos, the Workbench, and the API-key onboarding.

    uv run --locked server.py
    open http://127.0.0.1:8321

The TypeSafe API key stays on this server. The browser never sees it, and every request is checked
by jev/security.py so that other websites cannot drive this server or spend your credits.
"""

from __future__ import annotations

import base64
import functools
import hashlib
import json
import math
import mimetypes
import os
import re
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

from jev import (
    agreement,
    agreementsession,
    answersets,
    bundles,
    calibrate,
    checks,
    claims,
    compare,
    compare_workflows,
    cost,
    csvimport,
    dataset_changes,
    dataset_edits,
    decisions,
    dispatch,
    drift,
    driftsession,
    envfile,
    estimate,
    examples,
    find,
    gate,
    guidelines,
    health,
    hello,
    history,
    holdout,
    images,
    counter,
    lint,
    policy,
    preflight,
    prelabel,
    prelabel_drafts,
    prune,
    recalibrate,
    review,
    reviews,
    reviewsession,
    rules,
    security,
    shield,
    slices,
    testsplit,
    upgrade,
    workbench,
)
from jev.autopilot import Autopilot, AutopilotError, InboxReset, find_message
from jev.client import JevClient, JevError, is_versioned, price_per_input_token, supports_box
from jev.config import PROJECT_ROOT, SAMPLES_DIR, Settings
from jev.play import GameNotFound, Games, TurnConflict
from jev.scenarios import COMMANDS, INBOX
from jev.world import TEMPLATES, MeetingSlotChanged, World

VERSION = "0.3.0"
STATIC = PROJECT_ROOT / "static"
PAGES = {
    "/": "index.html",
    "/shield": "shield.html",
    "/dispatch": "dispatch.html",
    "/autopilot": "autopilot.html",
    "/claims": "claims.html",
    "/reviews": "reviews.html",
    "/counter": "counter.html",
    "/find": "find.html",
    "/play": "play.html",
    "/workbench": "workbench.html",
}
MAX_BODY_BYTES = 12 * 1024 * 1024  # room for a few base64 photos
COMPARE_RETRY_OVERHEAD = 128 * 1024  # receipt and selection for up to four calls on each of 200 rows
COMPARE_SCORE_OVERHEAD = 4 * 1024 * 1024  # up to two vectors of 255 indexed Choice probabilities per row

settings = Settings()
client = JevClient(settings)
dispatch_world = World()
autopilot = Autopilot(client)
games = Games(client)
SESSION_TOKEN = security.new_token()
_approved_lock = threading.RLock()
_dispatch_generation = security.new_token()
_approved_plans: dict = {}
GIT_CHECK_SECONDS = 60
_git_checked: tuple | None = None


class BadRequest(Exception):
    pass


# --- status and key management ------------------------------------------------------------


def _git_checks() -> tuple[list, bool]:
    """The `.env` preflight and whether this is a git checkout, for display. Each takes several git processes, and every
    page and every POST asks for the status, so the answer is kept until a file git reads here changes, for at most
    GIT_CHECK_SECONDS. Saving a key runs its own preflight (jev/envfile.py) and never trusts this one."""
    global _git_checked
    stamps = []
    for name in ("", ".gitignore", ".git", ".git/index", ".git/info/exclude"):
        try:
            stamps.append(os.stat(PROJECT_ROOT / name).st_mtime_ns)
        except OSError:
            stamps.append(None)
    key = (PROJECT_ROOT, *stamps)
    known = _git_checked
    if known and known[0] == key and time.monotonic() - known[1] < GIT_CHECK_SECONDS:
        return known[2]
    result = (envfile.preflight(PROJECT_ROOT), envfile.in_git_repo(PROJECT_ROOT))
    _git_checked = (key, time.monotonic(), result)
    return result


def env_status() -> dict:
    problems, git_repo = _git_checks()
    return {
        "path": ".env",
        "exists": settings.env_file.exists(),
        "perms_ok": envfile.permissions_ok(settings.env_file),
        "git_repo": git_repo,
        "problems": problems,
        "can_save": not problems,
    }


def api_status(_body):
    return {
        "version": VERSION,
        "configured": client.configured,
        "key_source": client.key_source,
        "model": client.model,
        "model_source": client.model_source,
        "default_model": client.settings.model,
        "supports_box": supports_box(client.model),
        "backend": client.backend,
        "price_per_mtok_input": price_per_input_token(client.model) * 1_000_000,
        "spend": client.guard.snapshot(),
        "env": env_status(),
    }


def api_key(body):
    key = (body.get("key") or "").strip()
    if not key:
        raise BadRequest("Paste an API key first.")
    previous = client.set_api_key(key)
    try:
        models = client.models().get("models", [])
    except JevError:
        client.set_api_key(previous)
        raise
    status = {"saved": False, "save_error": None, "models": models}
    if body.get("save"):
        client.reload_settings()
        existing = client.settings.file_values.get("TYPESAFE_API_KEY")
        if existing and existing != key and not body.get("replace"):
            status["save_error"] = (
                "A different key is already saved in .env. Use “Forget key” first "
                "(or send replace: true). The new key is active for this run only."
            )
        else:
            try:
                envfile.write_key(PROJECT_ROOT, key)
                client.reload_settings()
                # Environment settings still take precedence over .env. Keep the validated key
                # active for this run when the launching shell supplied a different one.
                client.set_api_key(key if client.settings.api_key != key else None)
                status["saved"] = True
            except envfile.EnvFileError as err:
                status["save_error"] = str(err)  # key stays in memory for this run
    status.update(api_status({}))
    return status


def api_key_forget(_body):
    client.set_api_key(None)
    removed = envfile.forget_key(PROJECT_ROOT)
    client.reload_settings()
    if client.settings.key_source == "env":
        client.settings.environ.pop("TYPESAFE_API_KEY", None)  # ignore the process env key for this run
    status = api_status({})
    status["removed_from_file"] = removed
    return status


def api_models(_body):
    return client.models()


def check_model(model: str) -> None:
    """BadRequest unless this key can use `model`: the configured or current model, a listed name, or a versioned id.

    GET /v1/models currently lists only the aliases; versioned ids are accepted whether or not they appear in the
    list (https://docs.typesafe.ai/models#list-models)."""
    if not model or model in (client.settings.model, client.model) or is_versioned(model):
        return
    names = [m.get("name") for m in client.models().get("models", [])]
    if model not in names:
        raise BadRequest(
            "%s is not available to this key. Choose one of: %s, or a versioned id such as "
            "jev-1.14.0." % (model, ", ".join(names))
        )


def api_model(body):
    """Choose the model for this server run. An empty value returns to TYPESAFE_DEFAULT_MODEL."""
    model = str(body.get("model") or "").strip()
    check_model(model)
    client.set_model(model if model != client.settings.model else None)
    return api_status({})


def api_image_samples(_body):
    return {
        "samples": [
            {"name": name, "about": about, "url": "/img/samples/%s.png" % name}
            for name, about in images.SAMPLES.items()
        ],
        "limits": {"min_side": images.MIN_SIDE, "max_side": images.MAX_SIDE, "max_images": images.MAX_IMAGES},
    }


# --- demos ---------------------------------------------------------------------------------


def api_scenarios(_body):
    return {
        "inbox": [dict(m) for m in INBOX],
        "commands": COMMANDS,
        "templates": TEMPLATES,
        "hello_examples": hello.EXAMPLES,
    }


def api_hello(body):
    text = (body.get("text") or "").strip()
    if not text:
        raise BadRequest("text is required")
    return hello.ask(client, text[:4000])


class _IncompleteShieldResponse(JevError):
    def __init__(self, missing: list[str], meta: dict):
        super().__init__("TypeSafe did not return required Shield answers for %s." % ", ".join(missing), status=502)
        self.meta = meta


def _shield_numbers(body: dict, name: str):
    """Shield's weights or policy as sent: absent, or an object of finite numbers. Checked before any call."""
    value = body.get(name)
    if value is None:
        return None
    if not isinstance(value, dict):
        raise BadRequest("%s must be an object" % name)
    for key, number in value.items():
        if isinstance(number, bool) or not isinstance(number, (int, float)) or not math.isfinite(number):
            raise BadRequest("%s.%s must be a number" % (name, key))
    return value


def api_shield(body):
    message = body.get("message") or {}
    if not (message.get("body") or message.get("subject")):
        raise BadRequest("message.body is required")
    policy = _shield_numbers(body, "policy")
    weights = _shield_numbers(body, "weights")
    vendors = dispatch_world.state["vendors"]
    questions = shield.questions(vendors)
    result = client.system_one(shield.state_for(message), questions)
    answers = result.answers
    missing = [qid for qid in questions if not isinstance(answers, dict) or answers.get(qid) is None]
    if missing:
        raise _IncompleteShieldResponse(missing, result.meta())
    fact = shield.facts(message, answers, vendors)
    return {
        "meta": result.meta(),
        "trace": result.trace(),
        "answers": answers,
        "fact": fact,
        "verdict": shield.verdict(answers, fact, weights, policy),
    }


def api_shield_rescore(body):
    """Re-weight existing judgments. Pure code: no Jev call."""
    started = time.perf_counter()
    answers, fact = body.get("answers"), body.get("fact")
    if not isinstance(answers, dict) or not isinstance(fact, dict):
        raise BadRequest("answers and fact must be objects")
    try:
        verdict = shield.verdict(answers, fact, body.get("weights"), body.get("policy"))
    except (KeyError, TypeError, ValueError) as err:
        raise BadRequest("Invalid Shield answers: %s" % err) from err
    return {"verdict": verdict, "compute_ms": round((time.perf_counter() - started) * 1000, 3)}


def api_shield_batch(body):
    messages = body.get("messages")
    if messages is None:
        messages = [dict(m) for m in INBOX]
    if not isinstance(messages, list):
        raise BadRequest("messages must be a list")
    messages = messages[:50]
    started = time.perf_counter()
    stop = threading.Event()
    weights = body.get("weights")
    policy = body.get("policy")

    def one(message):
        try:
            return dict(api_shield({"message": message, "weights": weights, "policy": policy}), id=message.get("id"))
        except _IncompleteShieldResponse as err:
            return {"id": message.get("id"), "error": str(err), "status": err.status, "meta": err.meta}
        except JevError as err:
            if err.status in (401, 402):
                stop.set()
            return {"id": message.get("id"), "error": str(err), "status": err.status}
        except BadRequest as err:
            return {"id": message.get("id"), "error": str(err), "status": 400}

    def skipped(message):
        return {"id": message.get("id"), "skipped": True}

    results = workbench.map_until_stopped(one, messages, min(16, len(messages)) or 1, stop, skipped)
    billed = [r["meta"] for r in results if "meta" in r]
    stopped = next((r["error"] for r in results if r.get("status") in (401, 402)), None)
    return {
        "results": results,
        "wall_ms": round((time.perf_counter() - started) * 1000, 1),
        "completed": sum("verdict" in r for r in results),
        "stopped": stopped,
        "total_cost_usd": sum(meta["cost_usd"] for meta in billed),
        "total_input_tokens": sum(meta["input_tokens"] for meta in billed),
    }


def _action_key(tool, exec_args) -> str:
    """Stable identity for a call, so JSON numbers match the floats the plan stored."""
    args = {}
    for key in sorted(exec_args or {}):
        value = exec_args[key]
        if isinstance(value, bool) or value is None or isinstance(value, str):
            args[key] = value
        elif isinstance(value, (int, float)):
            number = float(value)
            args[key] = int(number) if number.is_integer() else round(number, 2)
        else:
            args[key] = value
    return json.dumps({"tool": tool, "args": args}, sort_keys=True, separators=(",", ":"))


def _dispatch_editor(body: dict) -> str:
    editor = body.get("editor", "default")
    if not isinstance(editor, str) or not 1 <= len(editor) <= 100:
        raise BadRequest("Invalid Dispatch editor.")
    return editor


def _current_preview(body: dict) -> tuple[str, dict]:
    _require_current_dispatch(body.get("generation"))
    editor = _dispatch_editor(body)
    preview = _approved_plans.get(editor)
    if not preview or "plan" not in preview or preview["id"] != body.get("preview"):
        raise BadRequest("This action was not approved by the current preview. Run the command again.")
    return editor, preview


def _discard_dispatch_preview(editor: str, preview: dict) -> None:
    # Keep the last sequence after approval ends so a delayed request still cannot replace it.
    if preview["sequence"]:
        _approved_plans[editor] = {"sequence": preview["sequence"]}
    else:
        del _approved_plans[editor]


def _run_approved(editor: str, preview: dict, tool, exec_args):
    plan = preview["plan"]
    args = plan["exec_args"]
    if (
        plan["decision"] not in ("execute", "confirm")
        or not isinstance(tool, str)
        or not isinstance(exec_args, dict)
        or _action_key(tool, exec_args) != _action_key(plan["tool"], args)
    ):
        raise BadRequest("This action was not approved by the current preview. Run the command again.")
    context = {"via": "dispatch"}
    if tool == "reschedule_meeting" and (args["day"] is None or args["time"] is None):
        context["expected_meeting_slot"] = preview["meeting_slots"][args["meeting"]]
    reason = dispatch.recheck(plan, dispatch_world)
    if reason:
        raise BadRequest(reason)
    try:
        entry = dispatch_world.execute(plan["tool"], args, context)
    except MeetingSlotChanged as err:
        _discard_dispatch_preview(editor, preview)
        raise BadRequest(str(err)) from err
    except (KeyError, ValueError) as err:
        raise BadRequest(str(err)) from err
    _discard_dispatch_preview(editor, preview)
    return entry


def _dispatch_plan(text, answers, override=None):
    cands = dispatch.candidates(text)
    return cands, dispatch.plan(answers, cands, dispatch_world, "command", text, override=override)


def _require_current_dispatch(generation: str | None) -> None:
    if generation != _dispatch_generation:
        raise BadRequest("The world was reset. Run the command again.")


def api_dispatch(body):
    text = (body.get("text") or "").strip()[:1000]
    if not text:
        raise BadRequest("text is required")
    cands = dispatch.candidates(text)
    editor = _dispatch_editor(body)
    sequence = body.get("sequence", 0)
    if type(sequence) is not int or sequence < 0:
        raise BadRequest("Invalid Dispatch request sequence.")
    with _approved_lock:
        previous_sequence = _approved_plans.get(editor, {}).get("sequence", 0)
        if previous_sequence and sequence <= previous_sequence:
            raise BadRequest("This command was replaced by a newer one.")
        _approved_plans.pop(editor, None)
        if len(_approved_plans) >= 256:
            # Evict spent sequence records before living previews or in-flight plans.
            spent = next((key for key, value in _approved_plans.items() if "id" not in value), None)
            del _approved_plans[spent if spent is not None else next(iter(_approved_plans))]
        world = dispatch_world.snapshot()
        preview = {
            "id": security.new_token(),
            "text": text,
            "sequence": sequence,
            "meeting_slots": {mid: (m["day"], m["time"]) for mid, m in world["meetings"].items()},
        }
        _approved_plans[editor] = preview
        generation = _dispatch_generation
        questions = dispatch.questions(world, cands, source="command")
    try:
        result = client.system_one(dispatch.state_for_command(text), questions)
    except Exception:
        with _approved_lock:
            if _approved_plans.get(editor) is preview:
                _discard_dispatch_preview(editor, preview)
        raise
    with _approved_lock:
        _require_current_dispatch(generation)
        if _approved_plans.get(editor) is not preview:
            raise BadRequest("This command was replaced by a newer one.")
        _, plan = _dispatch_plan(text, result.answers)
        preview.update(answers=result.answers, plan=plan)
        out = {
            "meta": result.meta(),
            "trace": result.trace(),
            "answers": result.answers,
            "candidates": cands,
            "plan": plan,
            "generation": generation,
            "preview": preview["id"],
        }
        if body.get("execute") and plan["decision"] == "execute":
            out["executed"] = _run_approved(editor, preview, plan["tool"], plan["exec_args"])
            out["world"] = dispatch_world.snapshot()
        return out


def api_dispatch_replan(body):
    """Re-plan from answers Jev already gave (e.g. after the user picks a clarification). No Jev call."""
    with _approved_lock:
        _, preview = _current_preview(body)
        _, plan = _dispatch_plan(preview["text"], preview["answers"], body.get("override"))
        preview.update(id=security.new_token(), plan=plan)
        return {"plan": plan, "preview": preview["id"]}


def api_dispatch_execute(body):
    with _approved_lock:
        editor, preview = _current_preview(body)
        entry = _run_approved(editor, preview, body.get("tool"), body.get("exec_args"))
        return {"executed": entry, "world": dispatch_world.snapshot()}


def api_dispatch_world(_body):
    return dispatch_world.snapshot()


def api_dispatch_reset(_body):
    global _dispatch_generation
    with _approved_lock:
        _dispatch_generation = security.new_token()
        dispatch_world.reset()
        _approved_plans.clear()
        return dispatch_world.snapshot()


def api_autopilot_process(body):
    message = find_message(INBOX, body.get("id")) if body.get("id") else body.get("message")
    if not message:
        raise BadRequest("Unknown message")
    return autopilot.process_with_worlds(message, body.get("generation"))


def api_autopilot_resolve(body):
    return autopilot.resolve_with_worlds(body.get("id"), bool(body.get("approve")), body.get("generation"))


def api_autopilot_state(_body):
    return autopilot.snapshot()


def api_autopilot_reset(_body):
    return autopilot.reset()


def api_autopilot_benchmark(body):
    if not client.configured:
        raise JevError("The benchmark measures live calls, so it needs an API key.", status=401)
    return autopilot.benchmark(find_message(INBOX, body.get("id")) or INBOX[1])


# --- find / play / workbench ---------------------------------------------------------------


def api_claims_setup(_body):
    world = dispatch_world.snapshot()
    orders = [dict(claims.order_facts(dispatch_world, oid), id=oid) for oid in world["orders"]]
    return {
        "orders": orders,
        "policy": claims.DEFAULT_POLICY,
        "samples": api_image_samples({})["samples"],
        "examples": claims.EXAMPLES,
    }


def _claims_policy(body: dict):
    """Claims coerces each policy value, but the policy itself must be an object. Checked before any call."""
    policy = body.get("policy")
    if policy is not None and not isinstance(policy, dict):
        raise BadRequest("policy must be an object")
    return policy


def api_claims_check(body):
    order = str(body.get("order") or "")
    if order not in dispatch_world.state["orders"]:
        raise BadRequest("Choose an order.")
    policy = _claims_policy(body)
    image = images.parse_upload(body.get("image") or {})
    return claims.check(client, dispatch_world, order, str(body.get("note") or ""), image, policy)


def api_claims_decide(body):
    """Re-apply a changed policy to existing answers. Pure code: no Jev call."""
    started = time.perf_counter()
    answers, facts = body.get("answers"), body.get("facts")
    if not isinstance(answers, dict) or not isinstance(facts, dict):
        raise BadRequest("answers and facts must be objects")
    policy = _claims_policy(body)
    try:
        out = claims.redecide(answers, facts, policy)
    except (KeyError, TypeError, ValueError) as err:
        raise BadRequest("Invalid claim answers: %s" % err) from err
    out["compute_ms"] = round((time.perf_counter() - started) * 1000, 3)
    return out


def api_counter_setup(_body):
    return {"examples": counter.EXAMPLES, "policy": counter.DEFAULT_POLICY}


def api_counter_turn(body):
    try:
        return counter.turn(client, body.get("transcript"), body.get("turn_answers", []), body.get("policy"))
    except ValueError as err:
        raise BadRequest(str(err))


def api_counter_decide(body):
    started = time.perf_counter()
    try:
        p = counter.full_policy(body.get("policy"))
        decisions = counter.decide(body.get("turn_answers"), p)
    except ValueError as err:
        raise BadRequest(str(err))
    return {"decisions": decisions, "policy": p, "compute_ms": round((time.perf_counter() - started) * 1000, 3)}


def api_reviews_setup(_body):
    return {
        "examples": reviews.EXAMPLES,
        "policy": reviews.DEFAULT_POLICY,
        "teams": reviews.TEAMS,
        "topic_teams": reviews.TOPIC_TEAM,
        "channels": reviews.CHANNELS,
        "actions": reviews.ACTIONS,
    }


def api_reviews_check(body):
    try:
        review, policy = reviews.clean_review(body.get("review")), reviews.check_policy(body.get("policy"))
    except ValueError as err:
        raise BadRequest(str(err))
    return reviews.check(client, review, policy)


def api_reviews_decide(body):
    """Re-apply a changed policy to existing answers. Pure code: no Jev call."""
    started = time.perf_counter()
    try:
        out = reviews.redecide(body.get("answers"), body.get("review"), body.get("policy"))
    except ValueError as err:
        raise BadRequest(str(err))
    out["compute_ms"] = round((time.perf_counter() - started) * 1000, 3)
    return out


def api_find_sample(_body):
    return {"text": find.load_sample(), "queries": find.SAMPLE_QUERIES}


def api_find(body):
    text = body["text"] if "text" in body else find.load_sample()
    if not isinstance(text, str):
        raise BadRequest("Document text must be a string.")
    queries = body.get("queries", [])
    if isinstance(queries, str):
        queries = [queries]
    if not isinstance(queries, list) or not all(isinstance(q, str) for q in queries):
        raise BadRequest("Queries must be a string or a list of strings.")
    try:
        return find.search(client, text, queries)
    except ValueError as err:
        raise BadRequest(str(err))


def api_play_new(body):
    seed = body.get("seed")
    if isinstance(seed, bool) or (seed is not None and not isinstance(seed, (int, float, str))):
        raise BadRequest("Game seed must be a number or text.")
    if isinstance(seed, float) and not math.isfinite(seed):
        raise BadRequest("Game seed must be finite.")
    return games.new(seed)


def api_play_ask(body):
    text = body.get("text", "")
    if not isinstance(text, str):
        raise BadRequest("The question must be text.")
    try:
        return games.ask(str(body.get("id", "")), text, body.get("expected_turn"))
    except TurnConflict:
        raise
    except ValueError as err:
        raise BadRequest(str(err))


def api_play_giveup(body):
    return games.give_up(str(body.get("id", "")))


def api_wb_examples(_body):
    return {"examples": examples.public_examples()}


def wb_build_model(body: dict) -> str:
    model = client.model
    expected = body.get("expected_model")
    if expected is not None and expected != model:
        raise BadRequest("The selected model changed. Review the current model and try again.")
    return model


def api_wb_run(body):
    return workbench.run(
        client, body.get("state"), body.get("questions"), body.get("images"), model=wb_build_model(body)
    )


def api_wb_export(body):
    return workbench.export(body.get("state"), body.get("questions"), wb_build_model(body), body.get("images"))


def api_wb_lint(body):
    state, questions = workbench.validate_state(body.get("state")), workbench.validate_questions(body.get("questions"))
    refs = body.get("images")  # the Build tab's pictures, keyed by reference, as Export takes them
    return lint.check(state, questions, refs if isinstance(refs, dict) else {})


def api_wb_draft_validate(body):
    state = workbench.validate_state(body.get("state"))
    questions = workbench.validate_questions(body.get("questions"))
    assets = workbench.request_images(state, questions, body.get("images"))
    return {"questions": len(questions), "pictures": len(assets)}


def api_wb_preflight(body):
    return preflight.check(body.get("rows"), body.get("questions"))


def api_wb_dataset_edits_prepare(body):
    return dataset_edits.prepare(body.get("rows"), body.get("questions"))


def api_wb_dataset_edits_preview(body):
    return dataset_edits.preview(
        body.get("rows"), body.get("questions"), body.get("context"), body.get("action"), body.get("items")
    )


def api_wb_dataset_edits_apply(body):
    return dataset_edits.apply(
        body.get("rows"),
        body.get("questions"),
        body.get("context"),
        body.get("action"),
        body.get("items"),
        body.get("token"),
    )


def api_wb_items(_body):
    return {"items": [workbench.item_for_browser(item) for item in workbench.list_items()]}


def api_wb_save(body):
    item = workbench.save_item(body, expected_revision=_expected_revision(body))
    return {"item": dict(item, revision=workbench.items_revision([item]))}


def api_wb_item_images(body):
    item = workbench.load_item(str(body.get("id", "")), expected_revision=_expected_revision(body))
    return {"images": workbench.item_images_for_browser(item)}


def api_wb_delete(body):
    deleted = workbench.delete_item(str(body.get("id", "")), expected_revision=_expected_revision(body))
    return {"deleted": deleted}


def selected_items(body):
    ids = body.get("ids")
    if "expected_revisions" in body:
        if body.get("item"):
            raise BadRequest("Choose saved tests or an unsaved request.")
        return workbench.load_selected_items(ids, body["expected_revisions"])
    items = workbench.list_items()
    if ids:
        items = [it for it in items if it["id"] in set(ids)]
    if body.get("item"):  # run an unsaved item
        items = [dict(body["item"], questions=workbench.validate_questions(body["item"].get("questions")))]
    if not items:
        raise BadRequest("No saved tests yet. Save one from the Workbench first.")
    return items


def api_wb_run_items(body):
    items = selected_items(body)
    if "preview_revision" in body and body["preview_revision"] != workbench.items_revision(items):
        raise BadRequest("The saved tests changed after the spend preview. Run again for a fresh preview.")
    return workbench.run_items(client, items)


def bulk_rows(body, fallback=True):
    rows = body.get("rows")
    if isinstance(rows, str):
        rows = workbench.parse_rows(rows)
    return rows or (workbench.load_sample_rows() if fallback else [])


def api_wb_health(body):
    return health.analyze(body.get("rows"), body.get("questions"), body.get("field"))


def api_wb_prelabel(body):
    return prelabel.prepare(body.get("rows"), body.get("questions"), body.get("field"), body.get("value"))


def api_wb_prelabel_csv_export(body):
    return prelabel.export_labels(body.get("rows"), body.get("questions"), body.get("field"), body.get("value"))


def api_wb_prelabel_csv_import(body):
    return prelabel.import_labels(body.get("rows"), body.get("questions"), body.get("text"))


def api_wb_prelabel_draft_export(body):
    return prelabel_drafts.export_draft(body.get("rows"), body.get("questions"), body.get("items"))


def api_wb_prelabel_draft_import(body):
    return prelabel_drafts.import_draft(body.get("rows"), body.get("questions"), body.get("text"))


def api_wb_prelabel_apply(body):
    return prelabel.apply(body.get("rows"), body.get("questions"), body.get("items"))


def api_wb_bulk(body):
    model = bulk_model(body)
    if model:
        check_model(model)
    return workbench.run_bulk(
        client,
        bulk_rows(body, body.get("indices") is None),
        body.get("questions"),
        str(body.get("field") or "text"),
        model,
        body.get("indices"),
    )


def bulk_model(body):
    model = body.get("model")
    if model is not None and not isinstance(model, str):
        raise BadRequest("model must be a string")
    return (model or "").strip() or None


def api_wb_compare(body):
    variants = workbench.validate_variants(body.get("variants"))
    for variant in variants:
        check_model(variant["model"] or "")
    return workbench.run_compare(client, bulk_rows(body), variants, str(body.get("field") or "text"))


def api_wb_compare_retry(body):
    return workbench.retry_compare(
        client,
        bulk_rows(body),
        body.get("variants"),
        body.get("retry"),
        str(body.get("field") or "text"),
        check_model,
        positions=body.get("positions", workbench.ALL_COMPARE_RETRY_POSITIONS),
    )


def api_wb_compare_score(body):
    return compare.evaluate(
        compare_workflows.score_rows(body.get("rows"), body.get("option_keys")),
        str(body.get("signal") or "confidence"),
        str(body.get("first") or "A"),
        str(body.get("bound") or "estimate"),
    )


def api_wb_compare_slices(body):
    return compare_workflows.by_slice(
        compare_workflows.score_rows(body.get("rows"), body.get("option_keys")),
        body.get("field"),
        str(body.get("signal") or "confidence"),
        str(body.get("first") or "A"),
        str(body.get("bound") or "estimate"),
    )


def api_wb_compare_labeling(body):
    return compare_workflows.labeling(body.get("rows"), body.get("questions"), body.get("indices"), body.get("qid"))


def api_wb_agreement_session_export(body):
    return agreementsession.export_session(
        str(body.get("id", "")),
        body.get("context"),
        body.get("rows"),
        body.get("seed"),
        body.get("items"),
        body.get("settlements"),
    )


def api_wb_agreement_session_import(body):
    return agreementsession.import_session(str(body.get("id", "")), body.get("session"))


def api_wb_recalibrate(body):
    return recalibrate.evaluate(body.get("rows"), str(body.get("signal") or "confidence"))


def api_wb_calibrate(body):
    return calibrate.evaluate(
        body.get("rows"), str(body.get("signal") or "confidence"), str(body.get("bound") or "estimate")
    )


def api_wb_policy(body):
    return policy.evaluate(
        body.get("rows"), body.get("gates"), str(body.get("signal") or "confidence"), body.get("rules")
    )


def api_wb_policy_tune(body):
    return policy.tune(
        body.get("rows"),
        body.get("questions"),
        str(body.get("signal") or "confidence"),
        str(body.get("bound") or "estimate"),
        body.get("rules"),
    )


def api_wb_policy_prune(body):
    return prune.prune(
        body.get("rows"),
        body.get("questions"),
        str(body.get("signal") or "confidence"),
        str(body.get("bound") or "estimate"),
        body.get("target", 0.95),
        body.get("rules"),
        body.get("request"),
    )


def api_wb_holdout(body):
    return holdout.evaluate(
        body.get("rows"),
        body.get("questions"),
        str(body.get("signal") or "confidence"),
        str(body.get("bound") or "estimate"),
        body.get("folds", holdout.FOLDS),
        body.get("costs"),
        body.get("rules"),
    )


def api_wb_answersets(body):
    return answersets.evaluate(
        body.get("rows"), body.get("coverage", 0.9), body.get("folds", holdout.FOLDS), body.get("field")
    )


def api_wb_cost(body):
    return cost.evaluate(
        body.get("rows"),
        body.get("questions"),
        str(body.get("signal") or "confidence"),
        body.get("costs"),
        body.get("gates"),
        body.get("tune") is not False,
        body.get("rules"),
    )


def api_wb_rules(body):
    return rules.report(body.get("rules"), body.get("rows"), body.get("questions"))


def api_wb_review(body):
    return review.evaluate(
        body.get("rows"), body.get("question"), body.get("threshold", 0.5), str(body.get("signal") or "confidence")
    )


def api_wb_slices(body):
    return slices.evaluate(body.get("rows"), body.get("field"))


def api_wb_datasets(_body):
    return {"datasets": workbench.list_datasets()}


def _saved_dataset(dataset: dict) -> dict:
    # Return warnings separately so the revision describes only the data that was written.
    notes = {key: dataset.pop(key) for key in history.NOTES if key in dataset}
    return {"dataset": workbench.dataset_summary(dataset), **notes}


def _expected_revision(body: dict) -> str | None:
    # Older API clients can omit the guard. An explicit null must fail the comparison.
    return str(body["expected_revision"]) if "expected_revision" in body else None


def api_wb_dataset_save(body):
    dataset = (
        dataset_changes.save(body, body["preview_revision"])
        if "preview_revision" in body
        else workbench.save_dataset(body)
    )
    return _saved_dataset(dataset)


def api_wb_dataset_preview(body):
    return dataset_changes.preview(body)


def api_wb_dataset_load(body):
    dataset = workbench.load_dataset(str(body.get("id", "")))
    return {"dataset": dataset, "summary": workbench.dataset_summary(dataset)}


def api_wb_guidelines(body):
    return guidelines.load(str(body.get("id", "")))


def api_wb_guidelines_save(body):
    return guidelines.save(str(body.get("id", "")), body.get("guidelines"), expected_revision=_expected_revision(body))


def api_wb_dataset_delete(body):
    deleted = workbench.delete_dataset(str(body.get("id", "")), expected_revision=_expected_revision(body))
    return {"deleted": deleted}


def api_wb_dataset_history(body):
    return history.revisions(str(body.get("id", "")))


def api_wb_dataset_history_deleted(_body):
    return history.recovery_list()


def api_wb_dataset_history_preview(body):
    return history.preview(str(body.get("id", "")), body.get("revision"))


def api_wb_dataset_history_restore(body):
    dataset = history.restore(str(body.get("id", "")), body.get("revision"), body.get("preview_revision"))
    return _saved_dataset(dataset)


def api_wb_bundle_export(body):
    return bundles.export_bundle(str(body.get("id", "")))


def api_wb_bundle_preview(body):
    return bundles.preview_bundle(body.get("data"), body.get("name"))


def api_wb_bundle_import(body):
    dataset = bundles.import_bundle(
        body.get("data"), body.get("name"), body.get("replace", False), body.get("preview_revision")
    )
    return {"dataset": workbench.dataset_summary(dataset)}


def api_wb_check_save(body):
    spec = body.get("check")
    if isinstance(spec, dict) and not str(spec.get("model") or "").strip():
        spec = dict(spec, model=client.model)  # a blank model is the one this server asks now
    if isinstance(spec, dict):
        check_model(str(spec.get("model")).strip())
    revision = str(body["upgrade_revision"]) if "upgrade_revision" in body else None
    dataset = checks.save_check(
        str(body.get("id", "")), spec, expected_revision=_expected_revision(body), upgrade_revision=revision
    )
    return {"dataset": workbench.dataset_summary(dataset)}


def api_wb_estimate(body):
    """What a paid Workbench run would send and hold against the budget (jev/estimate.py). Takes the run's own body
    plus its kind; makes no model call and reserves nothing. Model names are not checked against the key here, since
    that would call GET /v1/models; the run checks them."""
    kind = body.get("kind")
    field = str(body.get("field") or "text")
    model = str(body.get("model") or "").strip() or None
    if kind == "bulk":
        return estimate.for_bulk(
            client,
            bulk_rows(body, body.get("indices") is None),
            body.get("questions"),
            field,
            bulk_model(body),
            body.get("indices"),
        )
    if kind == "compare":
        return estimate.for_compare(client, bulk_rows(body), body.get("variants"), field)
    if kind == "compare_retry":
        return estimate.for_compare_retry(
            client,
            bulk_rows(body),
            body.get("variants"),
            body.get("retry"),
            field,
            positions=body.get("positions", workbench.ALL_COMPARE_RETRY_POSITIONS),
        )
    if kind == "check":
        return estimate.for_check(client, str(body.get("id", "")), model)
    if kind == "drift":
        return estimate.for_drift(client, str(body.get("id", "")), body.get("rows"), model)
    if kind == "upgrade":
        return estimate.for_upgrade(client, str(body.get("id", "")), model)
    if kind == "items":
        return estimate.for_items(client, selected_items(body))
    raise BadRequest("kind must be one of: %s" % ", ".join(estimate.KINDS))


def api_wb_check_delete(body):
    dataset = checks.remove_check(str(body.get("id", "")), expected_revision=_expected_revision(body))
    return {"removed": dataset is not None, "dataset": workbench.dataset_summary(dataset) if dataset else None}


def api_wb_check_run(body):
    model = str(body.get("model") or "").strip()
    if model:
        check_model(model)
    return checks.run(client, str(body.get("id", "")), model or None, preview_revision=body.get("preview_revision"))


def api_wb_check_drift(body):
    model = str(body.get("model") or "").strip()
    if model:
        check_model(model)
    return drift.run(
        client, str(body.get("id", "")), body.get("rows"), model or None, preview_revision=body.get("preview_revision")
    )


def api_wb_drift_add(body):
    return drift.append_labels(str(body.get("id", "")), body.get("items"), body.get("questions"))


def api_wb_drift_session_export(body):
    return driftsession.export_session(
        str(body.get("id", "")), body.get("context"), body.get("members"), body.get("items")
    )


def api_wb_drift_session_import(body):
    return driftsession.import_session(str(body.get("id", "")), body.get("session"))


def api_wb_test_lock(body):
    share = body.get("share", testsplit.DEFAULT_SHARE)
    dataset = testsplit.lock(str(body.get("id", "")), share, expected_revision=_expected_revision(body))
    return {"dataset": workbench.dataset_summary(dataset)}


def api_wb_test_remove(body):
    return {"removed": testsplit.remove(str(body.get("id", "")), expected_revision=_expected_revision(body))}


def api_wb_test_score(body):
    return testsplit.score(
        str(body.get("id", "")),
        body.get("rows"),
        body.get("gates"),
        str(body.get("signal") or "confidence"),
        body.get("rules"),
        body.get("model"),
        expected_revision=_expected_revision(body),
    )


def api_wb_check_upgrade(body):
    model = str(body.get("model") or "").strip()
    check_model(model)
    return upgrade.run(client, str(body.get("id", "")), model, preview_revision=body.get("preview_revision"))


def api_wb_decisions(body):
    return decisions.queue(str(body.get("id", "")), body.get("text"), body.get("audit", 0), body.get("seed", 0))


def api_wb_decisions_export(body):
    return {"csv": decisions.export_labels(str(body.get("id", "")), body.get("items"))}


def api_wb_decisions_import(body):
    return decisions.import_labels(str(body.get("id", "")), body.get("items"), body.get("text"))


def api_wb_decisions_add(body):
    return decisions.append(str(body.get("id", "")), body.get("items"))


def api_wb_decisions_session_export(body):
    return reviewsession.export_session(
        str(body.get("id", "")),
        body.get("text"),
        body.get("seed"),
        body.get("audit"),
        body.get("context"),
        body.get("items"),
    )


def api_wb_decisions_session_import(body):
    return reviewsession.import_session(str(body.get("id", "")), body.get("text"), body.get("session"))


def api_wb_agreement_sample(body):
    return agreement.sample(str(body.get("id", "")), body.get("rows", 30), body.get("seed", 0))


def api_wb_agreement(body):
    return agreement.compare(str(body.get("id", "")), body.get("items"), body.get("text"))


def api_wb_agreement_settle(body):
    return agreement.settle(str(body.get("id", "")), body.get("items"), expected_revision=_expected_revision(body))


def api_wb_gate_export(body):
    if body.get("dataset"):
        return gate.export_check(str(body["dataset"]))
    return gate.export(
        body.get("questions"),
        body.get("gates"),
        body.get("signal", "confidence"),
        body.get("model") or client.model,
        rules=body.get("rules"),
        answer_sets=body.get("answer_sets"),
    )


def api_wb_import(body):
    return csvimport.convert(body.get("text"), body.get("questions"), body.get("columns"))


def api_wb_bulk_sample(_body):
    return {
        "rows": workbench.load_sample_rows(),
        "questions": examples.BULK_QUESTIONS,
        "terse_questions": examples.TERSE_BULK_QUESTIONS,
    }


def api_wb_reviews_sample(_body):
    return {"rows": workbench.parse_rows((SAMPLES_DIR / "reviews.jsonl").read_text(encoding="utf-8"))}


def api_wb_pictures_save(body):
    return {"names": workbench.save_pictures(body.get("pictures"))}


def api_wb_pictures_load(body):
    return {"pictures": workbench.load_pictures(body.get("names"))}


ROUTES = {
    ("GET", "/api/status"): api_status,
    ("POST", "/api/key"): api_key,
    ("POST", "/api/key/forget"): api_key_forget,
    ("GET", "/api/models"): api_models,
    ("POST", "/api/model"): api_model,
    ("GET", "/api/images/samples"): api_image_samples,
    ("GET", "/api/scenarios"): api_scenarios,
    ("POST", "/api/hello"): api_hello,
    ("POST", "/api/shield"): api_shield,
    ("POST", "/api/shield/rescore"): api_shield_rescore,
    ("POST", "/api/shield/batch"): api_shield_batch,
    ("POST", "/api/dispatch"): api_dispatch,
    ("POST", "/api/dispatch/replan"): api_dispatch_replan,
    ("POST", "/api/dispatch/execute"): api_dispatch_execute,
    ("GET", "/api/dispatch/world"): api_dispatch_world,
    ("POST", "/api/dispatch/reset"): api_dispatch_reset,
    ("POST", "/api/autopilot/process"): api_autopilot_process,
    ("POST", "/api/autopilot/resolve"): api_autopilot_resolve,
    ("GET", "/api/autopilot/state"): api_autopilot_state,
    ("POST", "/api/autopilot/reset"): api_autopilot_reset,
    ("POST", "/api/autopilot/benchmark"): api_autopilot_benchmark,
    ("GET", "/api/claims/setup"): api_claims_setup,
    ("POST", "/api/claims/check"): api_claims_check,
    ("POST", "/api/claims/decide"): api_claims_decide,
    ("GET", "/api/counter/setup"): api_counter_setup,
    ("POST", "/api/counter/turn"): api_counter_turn,
    ("POST", "/api/counter/decide"): api_counter_decide,
    ("GET", "/api/reviews/setup"): api_reviews_setup,
    ("POST", "/api/reviews/check"): api_reviews_check,
    ("POST", "/api/reviews/decide"): api_reviews_decide,
    ("GET", "/api/find/sample"): api_find_sample,
    ("POST", "/api/find"): api_find,
    ("POST", "/api/play/new"): api_play_new,
    ("POST", "/api/play/ask"): api_play_ask,
    ("POST", "/api/play/giveup"): api_play_giveup,
    ("GET", "/api/workbench/examples"): api_wb_examples,
    ("POST", "/api/workbench/run"): api_wb_run,
    ("POST", "/api/workbench/export"): api_wb_export,
    ("POST", "/api/workbench/lint"): api_wb_lint,
    ("POST", "/api/workbench/gate/export"): api_wb_gate_export,
    ("GET", "/api/workbench/items"): api_wb_items,
    ("POST", "/api/workbench/items"): api_wb_save,
    ("POST", "/api/workbench/items/delete"): api_wb_delete,
    ("POST", "/api/workbench/items/images"): api_wb_item_images,
    ("POST", "/api/workbench/items/run"): api_wb_run_items,
    ("POST", "/api/workbench/bulk"): api_wb_bulk,
    ("POST", "/api/workbench/estimate"): api_wb_estimate,
    ("GET", "/api/workbench/bulk/sample"): api_wb_bulk_sample,
    ("GET", "/api/workbench/bulk/sample/reviews"): api_wb_reviews_sample,
    ("POST", "/api/workbench/pictures"): api_wb_pictures_save,
    ("POST", "/api/workbench/pictures/load"): api_wb_pictures_load,
    ("POST", "/api/workbench/import"): api_wb_import,
    ("GET", "/api/workbench/datasets"): api_wb_datasets,
    ("POST", "/api/workbench/datasets"): api_wb_dataset_save,
    ("POST", "/api/workbench/datasets/preview"): api_wb_dataset_preview,
    ("POST", "/api/workbench/draft/validate"): api_wb_draft_validate,
    ("POST", "/api/workbench/preflight"): api_wb_preflight,
    ("POST", "/api/workbench/dataset-edits/prepare"): api_wb_dataset_edits_prepare,
    ("POST", "/api/workbench/dataset-edits/preview"): api_wb_dataset_edits_preview,
    ("POST", "/api/workbench/dataset-edits/apply"): api_wb_dataset_edits_apply,
    ("POST", "/api/workbench/health"): api_wb_health,
    ("POST", "/api/workbench/prelabel"): api_wb_prelabel,
    ("POST", "/api/workbench/prelabel/draft/export"): api_wb_prelabel_draft_export,
    ("POST", "/api/workbench/prelabel/draft/import"): api_wb_prelabel_draft_import,
    ("POST", "/api/workbench/prelabel/apply"): api_wb_prelabel_apply,
    ("POST", "/api/workbench/prelabel/csv/export"): api_wb_prelabel_csv_export,
    ("POST", "/api/workbench/prelabel/csv/import"): api_wb_prelabel_csv_import,
    ("POST", "/api/workbench/datasets/load"): api_wb_dataset_load,
    ("POST", "/api/workbench/datasets/delete"): api_wb_dataset_delete,
    ("POST", "/api/workbench/datasets/history"): api_wb_dataset_history,
    ("GET", "/api/workbench/datasets/history/deleted"): api_wb_dataset_history_deleted,
    ("POST", "/api/workbench/datasets/history/preview"): api_wb_dataset_history_preview,
    ("POST", "/api/workbench/datasets/history/restore"): api_wb_dataset_history_restore,
    ("POST", "/api/workbench/datasets/guidelines"): api_wb_guidelines,
    ("POST", "/api/workbench/datasets/guidelines/save"): api_wb_guidelines_save,
    ("POST", "/api/workbench/datasets/bundle/export"): api_wb_bundle_export,
    ("POST", "/api/workbench/datasets/bundle/preview"): api_wb_bundle_preview,
    ("POST", "/api/workbench/datasets/bundle/import"): api_wb_bundle_import,
    ("POST", "/api/workbench/datasets/test/lock"): api_wb_test_lock,
    ("POST", "/api/workbench/datasets/test/remove"): api_wb_test_remove,
    ("POST", "/api/workbench/datasets/test/score"): api_wb_test_score,
    ("POST", "/api/workbench/datasets/agreement/sample"): api_wb_agreement_sample,
    ("POST", "/api/workbench/datasets/agreement"): api_wb_agreement,
    ("POST", "/api/workbench/datasets/agreement/settle"): api_wb_agreement_settle,
    ("POST", "/api/workbench/checks"): api_wb_check_save,
    ("POST", "/api/workbench/checks/delete"): api_wb_check_delete,
    ("POST", "/api/workbench/checks/run"): api_wb_check_run,
    ("POST", "/api/workbench/checks/drift"): api_wb_check_drift,
    ("POST", "/api/workbench/checks/drift/add"): api_wb_drift_add,
    ("POST", "/api/workbench/checks/drift/session/export"): api_wb_drift_session_export,
    ("POST", "/api/workbench/checks/drift/session/import"): api_wb_drift_session_import,
    ("POST", "/api/workbench/checks/upgrade"): api_wb_check_upgrade,
    ("POST", "/api/workbench/checks/decisions"): api_wb_decisions,
    ("POST", "/api/workbench/checks/decisions/add"): api_wb_decisions_add,
    ("POST", "/api/workbench/checks/decisions/export"): api_wb_decisions_export,
    ("POST", "/api/workbench/checks/decisions/import"): api_wb_decisions_import,
    ("POST", "/api/workbench/checks/decisions/session/export"): api_wb_decisions_session_export,
    ("POST", "/api/workbench/checks/decisions/session/import"): api_wb_decisions_session_import,
    ("POST", "/api/workbench/recalibrate"): api_wb_recalibrate,
    ("POST", "/api/workbench/calibrate"): api_wb_calibrate,
    ("POST", "/api/workbench/policy"): api_wb_policy,
    ("POST", "/api/workbench/rules"): api_wb_rules,
    ("POST", "/api/workbench/policy/tune"): api_wb_policy_tune,
    ("POST", "/api/workbench/policy/prune"): api_wb_policy_prune,
    ("POST", "/api/workbench/holdout"): api_wb_holdout,
    ("POST", "/api/workbench/answersets"): api_wb_answersets,
    ("POST", "/api/workbench/review"): api_wb_review,
    ("POST", "/api/workbench/slices"): api_wb_slices,
    ("POST", "/api/workbench/cost"): api_wb_cost,
    ("POST", "/api/workbench/compare"): api_wb_compare,
    ("POST", "/api/workbench/compare/retry"): api_wb_compare_retry,
    ("POST", "/api/workbench/compare/slices"): api_wb_compare_slices,
    ("POST", "/api/workbench/compare/labeling"): api_wb_compare_labeling,
    ("POST", "/api/workbench/datasets/agreement/session/export"): api_wb_agreement_session_export,
    ("POST", "/api/workbench/datasets/agreement/session/import"): api_wb_agreement_session_import,
    ("POST", "/api/workbench/compare/score"): api_wb_compare_score,
}

# Shows a stored light or dark choice before the first paint; static/js/chrome.js (THEME_KEY) owns it from there. It is
# the only inline script, and the policy below names it by its hash.
THEME_SCRIPT = (
    'try{const t=localStorage.getItem("jev:theme");'
    'if(t==="light"||t==="dark")document.documentElement.setAttribute("data-theme",t)}catch{}'
)
CSP = (
    "default-src 'self'; script-src 'self' 'sha256-%s'; connect-src 'self'; img-src 'self' data:; "
    "style-src 'self' 'unsafe-inline'; font-src 'none'; "
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
) % base64.b64encode(hashlib.sha256(THEME_SCRIPT.encode()).digest()).decode()

# Scripts and styles are requested under /v/<asset version>/, so a browser keeps them without asking again. Modules
# import each other by relative path, which keeps a page's whole import graph on the version the page was served with.
VERSIONED_ASSET = re.compile(r"/v/([0-9a-f]{16})(/(?:js|css)/.+)")


def asset_version() -> str:
    """Changes whenever a file in static/js or static/css is added, removed or edited."""
    files = []
    for folder in ("css", "js"):
        with os.scandir(STATIC / folder) as entries:
            files += [(folder, e.name, e.stat().st_mtime_ns, e.stat().st_size) for e in entries if e.is_file()]
    return hashlib.sha256(repr(sorted(files)).encode()).hexdigest()[:16]


STATIC_IMPORT = re.compile(r'^(?:import|export)\b[^;"]*"\./([\w-]+\.js)";', re.MULTILINE)


@functools.lru_cache(maxsize=32)
def module_graph(folder: Path, entry: str, _version: str) -> tuple:
    """Every module `entry` imports at load, directly or not, so the page can ask for all of them at once instead of
    finding each level after parsing the one above."""
    found = [entry]
    for name in found:
        found += [m for m in STATIC_IMPORT.findall((folder / name).read_text(encoding="utf-8")) if m not in found]
    return tuple(dict.fromkeys(found[1:]))


def render_page(path: str) -> bytes:
    """A page with everything its first paint needs: the top bar, the stored theme, the session token and the status."""
    html = (STATIC / PAGES[path]).read_text(encoding="utf-8")
    bar = (STATIC / "partials" / "topbar.html").read_text(encoding="utf-8")
    bar = bar.replace('<a href="%s"' % path, '<a href="%s" aria-current="page"' % path)
    demo = re.search(r'<a href="%s" aria-current="page" class="demo"><b>(.*?)</b>' % re.escape(path), bar)
    if demo:
        bar = bar.replace(">Demos</button>", ' class="current"><span>Demos / </span>%s</button>' % demo[1])
    version = asset_version()
    entry = re.search(r'<script type="module" src="/js/([\w-]+\.js)"', html)
    modules = module_graph(STATIC / "js", entry[1], version) if entry else ()
    head = (
        '<meta name="jev-csrf" content="%s">\n<script type="application/json" id="jev-status">%s</script>\n%s</head>'
    ) % (
        SESSION_TOKEN,
        json.dumps(api_status({})).replace("<", "\\u003c"),
        "".join('<link rel="modulepreload" href="/js/%s">\n' % name for name in modules),
    )
    # The theme script goes ahead of the stylesheet, because a script after one waits for it.
    html = html.replace("<head>", "<head>\n<script>%s</script>" % THEME_SCRIPT, 1)
    html = html.replace("</head>", head, 1).replace("<body>", "<body>\n" + bar, 1)
    return re.sub(r'\b(href|src)="/(css|js)/', r'\1="/v/%s/\2/' % version, html).encode()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    # Headers and body are two small writes. On a kept-alive connection Nagle's algorithm holds the second until the
    # browser's delayed acknowledgement of the first, which added about 40 ms to every request.
    disable_nagle_algorithm = True
    server_version = "JevLab/" + VERSION
    port = 8321

    def log_message(self, fmt, *args):
        if os.environ.get("JEV_LAB_QUIET"):
            return
        sys.stderr.write("  %s  %s\n" % (time.strftime("%H:%M:%S"), fmt % args))

    def _send(self, status, payload, content_type="application/json", *, etag=None, immutable=False):
        data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        self.send_response(status)
        if status != 304:
            # Header values must stay on one line, including MIME types inferred from static paths.
            content_type = content_type.replace("\r", "").replace("\n", "")
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
        if etag:
            self.send_header("ETag", etag)
        cache = "private, max-age=31536000, immutable" if immutable else "no-cache" if etag else "no-store"
        self.send_header("Cache-Control", cache)
        if self.close_connection:
            self.send_header("Connection", "close")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", CSP)
        self.end_headers()
        if status != 304:
            self.wfile.write(data)

    def _handle(self, method):
        path = urlparse(self.path).path.rstrip("/") or "/"
        # Reuse a connection only after a request with unambiguous framing has been fully read.
        if self.headers.defects:
            self.close_connection = True
            return self._send(400, {"error": "Invalid request headers"})
        if self.headers.get_all("Transfer-Encoding"):
            self.close_connection = True
            return self._send(400, {"error": "Transfer-Encoding is not supported"})
        try:
            values = self.headers.get_all("Content-Length", ["0"])
            (raw_length,) = values
            raw_length = raw_length.strip(" \t")
            if not raw_length.isascii() or not raw_length.isdecimal():
                raise ValueError
            length = int(raw_length)
        except ValueError:
            self.close_connection = True
            return self._send(400, {"error": "Content-Length must be a non-negative integer"})
        reason = security.check_request(method, self.headers, SESSION_TOKEN, self.port, has_body=length > 0)
        if reason:
            if length:
                self.close_connection = True
            return self._send(403, {"error": security.REASONS[reason], "reason": reason})
        route = ROUTES.get((method, path))
        if route:
            try:
                retry_route = path in ("/api/workbench/compare/retry", "/api/workbench/estimate")
                score_route = path in ("/api/workbench/compare/score", "/api/workbench/compare/slices")
                allowance = COMPARE_RETRY_OVERHEAD if retry_route else COMPARE_SCORE_OVERHEAD if score_route else 0
                if length > MAX_BODY_BYTES + allowance:
                    self.close_connection = True
                    raise BadRequest("Request body too large")
                raw_body = self.rfile.read(length) if length else b""
                if len(raw_body) != length:
                    self.close_connection = True
                    raise BadRequest("Incomplete request body")
                try:
                    body = json.loads(raw_body.decode()) if length else {}
                except (ValueError, RecursionError) as err:
                    raise BadRequest("Body must be valid JSON: %s" % err) from err
                if not isinstance(body, dict):
                    raise BadRequest("Body must be a JSON object")
                if length > MAX_BODY_BYTES and not (
                    path == "/api/workbench/compare/retry"
                    or (retry_route and body.get("kind") == "compare_retry")
                    or (score_route and isinstance(body.get("option_keys"), list))
                ):
                    raise BadRequest("Request body too large")
                self._send(200, route(body))
            except TurnConflict as err:
                self._send(400, {"error": str(err), "reason": "turn_conflict", "game": err.game})
            except InboxReset as err:
                self._send(400, {"error": str(err), "reason": "inbox_reset"})
            except GameNotFound as err:
                self._send(404, {"error": str(err), "reason": "game_missing"})
            except workbench.SavedTestChanged as err:
                self._send(400, {"error": str(err), "reason": "saved_test_changed"})
            except workbench.DatasetChanged as err:
                self._send(400, {"error": str(err), "reason": "dataset_changed"})
            except (
                BadRequest,
                AutopilotError,
                workbench.WorkbenchError,
                calibrate.CalibrationError,
                envfile.EnvFileError,
                images.ImageError,
            ) as err:
                self._send(400, {"error": str(err)})
            except JevError as err:
                status = err.status if err.status in (400, 401, 402, 403, 413, 422, 429) else 502
                self._send(status, {"error": str(err), "jev_status": err.status})
            except Exception as err:  # noqa: BLE001
                traceback.print_exc()
                self._send(500, {"error": "Server error: %s" % err})
            return
        if length:
            self.close_connection = True
        if method != "GET":
            return self._send(404, {"error": "Not found"})
        if path in PAGES:
            return self._send(200, render_page(path), "text/html; charset=utf-8")
        versioned = VERSIONED_ASSET.fullmatch(path)
        # A page older than the last edit gets today's file, which its browser must not keep under the old version.
        immutable = bool(versioned) and versioned[1] == asset_version()
        if versioned:
            path = versioned[2]
        static_root = os.path.realpath(STATIC)
        file = os.path.realpath(os.path.join(static_root, path.lstrip("/")))
        # Resolve symlinks before checking containment; the separator excludes sibling prefixes.
        if not file.startswith(static_root + os.sep):
            return self._send(404, {"error": "Not found"})
        if not os.path.isfile(file):
            return self._send(404, {"error": "Not found"})
        ctype = mimetypes.guess_type(file)[0] or "application/octet-stream"
        is_api = path == "/api" or path.startswith("/api/")
        is_html = ctype in ("text/html", "application/xhtml+xml")
        if ctype.startswith("text/") or ctype.endswith("javascript"):
            ctype += "; charset=utf-8"
        with open(file, "rb") as asset:
            data = asset.read()
        if is_api or is_html:
            return self._send(200, data, ctype)
        etag = '"%s"' % hashlib.sha256(data).hexdigest()
        condition = ",".join(self.headers.get_all("If-None-Match", ()))
        tags = (tag.strip().removeprefix("W/") for tag in condition.split(","))
        if condition.strip() == "*" or etag in tags:
            return self._send(304, b"", etag=etag, immutable=immutable)
        self._send(200, data, ctype, etag=etag, immutable=immutable)

    def do_GET(self):
        self._handle("GET")

    def do_POST(self):
        self._handle("POST")


def main():
    port = settings.port
    Handler.port = port
    try:
        httpd = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    except OSError as err:
        print("Could not listen on 127.0.0.1:%d (%s). Set PORT=<other port> and try again." % (port, err))
        return 1
    key_note = (
        ("API key from %s" % client.key_source) if client.configured else "no API key yet: connect one in the app"
    )
    print("\n  Jev Lab %s  →  http://127.0.0.1:%d" % (VERSION, port))
    print("  model %s via %s · %s" % (client.model, client.backend, key_note))
    print("  every call is live · spend guard $%.2f per run (JEV_LAB_BUDGET_USD)\n" % client.guard.budget_usd)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n  bye")
    return 0


if __name__ == "__main__":
    sys.exit(main())
