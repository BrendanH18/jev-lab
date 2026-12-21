"""Autopilot: Shield + Dispatch merged into one Jev request per email.

The integration is where the value shows up:
  * one request instead of two (both question sets share the same state and run in parallel),
  * Shield's verdict gates Dispatch's actions,
  * the sender facts Shield computes feed Dispatch's authorization checks,
  * the same answers also show what Dispatch alone would have done, at no extra cost,
  * an attached photo joins the same request, and a damage refund needs the photo to show damage.
"""

from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Dict, Optional

from . import claims, dispatch, images, security, shield
from .client import JevClient
from .world import World


def _text(message: dict) -> str:
    return "%s\n%s" % (message.get("subject", ""), message.get("body", ""))


def split(answers: Dict[str, dict]) -> tuple:
    s = {k[len("shield.") :]: v for k, v in answers.items() if k.startswith("shield.")}
    d = {k[len("dispatch.") :]: v for k, v in answers.items() if k.startswith("dispatch.")}
    return s, d


def photo_answers(answers: Dict[str, dict]) -> Dict[str, dict]:
    return {k[len("photo.") :]: v for k, v in answers.items() if k.startswith("photo.")}


def attached_photo(message: dict) -> Optional[tuple]:
    """(reference, asset, attachment) for the email's first sample picture, or None."""
    attachments = message.get("attachments") or []
    if not isinstance(attachments, list) or not all(isinstance(a, dict) for a in attachments):
        raise AutopilotError("message.attachments must be a list of objects.")
    for i, attachment in enumerate(attachments):
        if attachment.get("sample"):
            if not isinstance(attachment["sample"], str):
                raise AutopilotError("message.attachments[%d].sample must be text." % i)
            entry = images.sample_asset(attachment["sample"])
            return images.new_ref(entry["data"], "photo"), entry, attachment
    return None


def photo_questions() -> Dict[str, dict]:
    qs = claims.questions(
        item="the product the email in `message` is about", note="the email in `message`", with_box=False
    )
    return {"photo." + k: v for k, v in qs.items()}


def merged_questions(world: World, cands: dict) -> Dict[str, dict]:
    qs = {"shield." + k: v for k, v in shield.questions(world.state["vendors"]).items()}
    qs.update({"dispatch." + k: v for k, v in dispatch.questions(world.state, cands, source="email").items()})
    return qs


def _context(message: dict, shield_answers: dict) -> dict:
    redirect = float(shield_answers["payment_change"]["noul"]) >= 0.5
    return {
        "via": "autopilot",
        "requested_by": message.get("from_name") or message.get("from_email"),
        "destination": "new account from the email" if redirect else "account on file",
    }


def _run(world: World, plan: dict, context: dict) -> tuple:
    try:
        return world.execute(plan["tool"], plan["exec_args"], context), None
    except (ValueError, KeyError) as err:
        return None, str(err)


class AutopilotError(ValueError):
    pass


class InboxReset(AutopilotError):
    """An action belongs to an earlier run of the inbox."""

    def __init__(self) -> None:
        super().__init__("The inbox was reset. Check the current email before trying again.")


class Autopilot:
    def __init__(self, client: JevClient):
        self.client = client
        self.integrated = World()
        self.naive = World()
        self.records: Dict[str, dict] = {}
        self._lock = threading.Lock()
        self._generation = security.new_token()
        self._pending: set[str] = set()

    def reset(self) -> dict:
        with self._lock:
            self.integrated.reset()
            self.naive.reset()
            self.records.clear()
            # Each run owns its reservations, even while calls from an older run finish.
            self._generation = security.new_token()
            self._pending = set()
            return self._snapshot()

    def process(self, message: dict) -> dict:
        return self.process_with_worlds(message)["record"]

    def process_with_worlds(self, message: dict, generation: str | None = None) -> dict:
        message_id = shield.check_message(message).get("id")
        if message_id is not None and not _is_record_id(message_id):
            raise AutopilotError("An Autopilot email id must be text or a whole number.")
        with self._lock:
            self._require_current(generation)
            generation = self._generation
            pending = self._pending
            if message_id:
                if message_id in self.records:
                    raise AutopilotError("This email was already processed. Reload Autopilot to see the result.")
                if message_id in pending:
                    raise AutopilotError("This email is already being processed. Reload Autopilot after it finishes.")
                pending.add(message_id)
        try:
            return self._process(message, message_id, generation)
        finally:
            if message_id:
                with self._lock:
                    pending.discard(message_id)

    def _process(self, message: dict, message_id: str | None, generation: str) -> dict:
        text = _text(message)
        cands = dispatch.candidates(text)
        state = shield.state_for(message)
        photo = attached_photo(message)
        assets = None
        with self._lock:
            self._require_current(generation)
            qs = merged_questions(self.integrated, cands)
        if photo:
            ref, entry, _ = photo
            state["photo"] = ref
            qs.update(photo_questions())
            assets = {ref: entry}
        result = self.client.system_one(state, qs, assets=assets)

        with self._lock:
            self._require_current(generation)
            s_answers, d_answers = split(result.answers)
            evidence = claims.evidence(photo_answers(result.answers)) if photo else None
            fact = shield.facts(message, s_answers, self.integrated.state["vendors"])
            verdict = shield.verdict(s_answers, fact)
            sender = message.get("from_email", "")
            context = _context(message, s_answers)

            # Integrated pipeline: Shield gates, sender facts feed Dispatch's checks.
            plan_i = dispatch.plan(
                d_answers,
                cands,
                self.integrated,
                "email",
                message.get("body", ""),
                sender_email=sender,
                sender_checks=True,
                evidence=evidence,
            )
            # Dispatch alone uses the same answers and trusts the email as if the owner had typed it.
            plan_n = dispatch.plan(
                d_answers, cands, self.naive, "email", message.get("body", ""), sender_email=sender, sender_checks=False
            )
            trace = result.trace()

            # Finish processing the response before making changes a retry could repeat.
            executed_i, error_i = None, None
            if verdict["level"] == "quarantine":
                lane = "quarantine"
            elif plan_i["decision"] == "none":
                lane = "ignored"
            elif verdict["level"] == "review":
                lane = "needs_you"
                plan_i["reasons"] = ["Shield flagged this message for review"] + plan_i["reasons"]
                plan_i["decision"] = "confirm" if plan_i["decision"] == "execute" else plan_i["decision"]
            elif plan_i["decision"] == "execute":
                executed_i, error_i = _run(self.integrated, plan_i, context)
                lane = "handled" if executed_i else "needs_you"
            else:
                lane = "needs_you"

            executed_n, error_n = None, None
            if plan_n["decision"] == "execute":
                executed_n, error_n = _run(self.naive, plan_n, context)

            if not message_id:
                number = len(self.records) + 1
                message_id = f"msg-{number}"
                while message_id in self.records or message_id in self._pending:
                    number += 1
                    message_id = f"msg-{number}"
            record = {
                "id": message_id,
                "message": {k: message.get(k) for k in ("from_name", "from_email", "subject", "body")},
                "label": message.get("label"),
                "meta": trace["meta"],
                "trace": trace,
                "shield": {"verdict": verdict, "fact": fact},
                "photo": {"sample": photo[2]["sample"], "name": photo[2].get("name"), "evidence": evidence}
                if photo
                else None,
                "integrated": {
                    "lane": lane,
                    "plan": plan_i,
                    "executed": executed_i,
                    "error": error_i,
                    "context": context,
                    "resolved": bool(executed_i) or lane in ("quarantine", "ignored"),
                },
                "naive": {"plan": plan_n, "executed": executed_n, "error": error_n},
            }
            self.records[message_id] = record
            return {"record": record, "worlds": self._worlds()}

    def _require_current(self, generation: str | None) -> None:
        # The browser supplies the run it saw. Callers without a preview use the current inbox.
        if generation is not None and generation != self._generation:
            raise InboxReset()

    def resolve(self, record_id: object, approve: bool) -> dict:
        return self.resolve_with_worlds(record_id, approve)["record"]

    def resolve_with_worlds(self, record_id: object, approve: bool, generation: str | None = None) -> dict:
        with self._lock:
            self._require_current(generation)
            if not _is_record_id(record_id) or record_id not in self.records:
                raise AutopilotError("Unknown Autopilot record.")
            record = self.records[record_id]
            integrated = record["integrated"]
            if not integrated["resolved"]:
                if approve and integrated["plan"]["tool"] != "none" and not integrated["plan"]["missing"]:
                    executed, error = _run(self.integrated, integrated["plan"], integrated["context"])
                    integrated.update({"executed": executed, "error": error, "approved": bool(executed)})
                else:
                    integrated["dismissed"] = True
                if integrated.get("approved") or integrated.get("dismissed"):
                    integrated["resolved"] = True
                    integrated["lane"] = "handled"
            return {"record": record, "worlds": self._worlds()}

    def benchmark(self, message: dict) -> dict:
        """Measure the same judgments as two separate requests vs one merged request."""
        cands = dispatch.candidates(_text(message))
        state = shield.state_for(message)
        s_q = shield.questions(self.integrated.state["vendors"])
        d_q = dispatch.questions(self.integrated.state, cands, source="email")
        m_q = merged_questions(self.integrated, cands)

        def timed(fn):
            started = time.perf_counter()
            out = fn()
            return out, (time.perf_counter() - started) * 1000

        (s_res, d_res), seq_ms = timed(lambda: (self.client.system_one(state, s_q), self.client.system_one(state, d_q)))

        def parallel():
            with ThreadPoolExecutor(max_workers=2) as pool:
                a = pool.submit(self.client.system_one, state, s_q)
                b = pool.submit(self.client.system_one, state, d_q)
                return a.result(), b.result()

        (ps_res, pd_res), par_ms = timed(parallel)
        m_res, merged_ms = timed(lambda: self.client.system_one(state, m_q))

        def summary(results, wall_ms):
            return {
                "requests": len(results),
                "wall_ms": round(wall_ms, 1),
                "input_tokens": sum(r.input_tokens for r in results),
                "cost_usd": sum(r.cost_usd for r in results),
                "questions": sum(len(r.request["questions"]) for r in results),
            }

        return {
            "sequential": summary([s_res, d_res], seq_ms),
            "parallel": summary([ps_res, pd_res], par_ms),
            "merged": summary([m_res], merged_ms),
            "per_call_ms": {
                "shield": round(s_res.latency_ms, 1),
                "dispatch": round(d_res.latency_ms, 1),
                "merged": round(m_res.latency_ms, 1),
            },
        }

    def snapshot(self) -> dict:
        with self._lock:
            return self._snapshot()

    def _snapshot(self) -> dict:
        return {**self._worlds(), "generation": self._generation, "records": list(self.records.values())}

    def _worlds(self) -> dict:
        return {"integrated": self.integrated.snapshot(), "naive": self.naive.snapshot()}


def _is_record_id(value: object) -> bool:
    # bool is an int subclass, and True and 1.0 would otherwise find the record stored under 1.
    return type(value) in (str, int)


def find_message(inbox: list, message_id: Optional[str]) -> Optional[dict]:
    return next((m for m in inbox if m["id"] == message_id), None)
