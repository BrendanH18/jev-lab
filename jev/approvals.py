"""Dispatch approvals: the plan each open page was shown, and the only action that page may run.

The page shows a plan before anything happens, then asks for it by its preview ID. The server runs nothing but the
tool and arguments it planned itself, checked again against the world as it is now. An approval ends when it is used,
when the same page sends a newer command, or when the world is reset.
"""

from __future__ import annotations

import json
import threading
from dataclasses import dataclass, field
from typing import Any, Dict, Optional

from . import dispatch, security
from .client import JevClient
from .world import MeetingSlotChanged, World

MAX_PAGES = 256
_NOT_APPROVED = "This action was not approved by the current preview. Run the command again."
_REPLACED = "This command was replaced by a newer one."


class ApprovalError(ValueError):
    """The command or approval is out of date, or asks for something the preview did not show."""


@dataclass
class _Preview:
    """One page's latest command. It can be run once `plan` is set, under its current `id`."""

    sequence: int
    id: str
    text: str
    meeting_slots: Dict[str, tuple]
    answers: Dict[str, dict] = field(default_factory=dict)
    plan: Optional[dict] = None
    spent: bool = False


class Approvals:
    def __init__(self, world: World):
        self.world = world
        self._lock = threading.Lock()
        self._generation = security.new_token()
        self._previews: Dict[str, _Preview] = {}  # editor (one open page) -> its latest command

    def reset(self) -> dict:
        with self._lock:
            self._generation = security.new_token()
            self.world.reset()
            self._previews.clear()
            return self.world.snapshot()

    def command(self, client: JevClient, text: str, editor: Any, sequence: Any, execute: bool = False) -> dict:
        """Ask Jev about `text` and plan it. With `execute`, a plan that needs no confirmation runs at once."""
        cands = dispatch.candidates(text)
        editor = _editor(editor)
        if type(sequence) is not int or sequence < 0:
            raise ApprovalError("Invalid Dispatch request sequence.")
        with self._lock:
            preview, world = self._start(editor, sequence, text)
            generation = self._generation
            questions = dispatch.questions(world, cands, source="command")
        try:
            result = client.system_one(dispatch.state_for_command(text), questions)
        except Exception:
            with self._lock:
                if self._previews.get(editor) is preview:
                    self._discard(editor, preview)
            raise
        with self._lock:
            self._require_current(generation)
            if self._previews.get(editor) is not preview:
                raise ApprovalError(_REPLACED)
            preview.answers = result.answers
            preview.plan = plan = dispatch.plan(result.answers, cands, self.world, "command", text)
            out = {
                "meta": result.meta(),
                "trace": result.trace(),
                "answers": result.answers,
                "candidates": cands,
                "plan": plan,
                "generation": generation,
                "preview": preview.id,
            }
            if execute and plan["decision"] == "execute":
                out["executed"] = self._run(editor, preview, plan["tool"], plan["exec_args"])
                out["world"] = self.world.snapshot()
            return out

    def replan(self, generation: Any, editor: Any, preview_id: Any, override: Any) -> dict:
        """Re-plan from answers Jev already gave, e.g. after the user picks a clarification. No Jev call."""
        override = _override(override)
        with self._lock:
            _, preview = self._current(generation, editor, preview_id)
            cands = dispatch.candidates(preview.text)
            try:
                plan = dispatch.plan(preview.answers, cands, self.world, "command", preview.text, override=override)
            except KeyError as err:  # an order, meeting, vendor or customer this world does not have
                raise ApprovalError("The override names %s, which this world does not have." % err) from err
            preview.id, preview.plan = security.new_token(), plan
            return {"plan": plan, "preview": preview.id}

    def execute(self, generation: Any, editor: Any, preview_id: Any, tool: Any, exec_args: Any) -> dict:
        with self._lock:
            editor, preview = self._current(generation, editor, preview_id)
            entry = self._run(editor, preview, tool, exec_args)
            return {"executed": entry, "world": self.world.snapshot()}

    # The methods below are called with the lock held.

    def _start(self, editor: str, sequence: int, text: str) -> tuple[_Preview, dict]:
        """Replace the page's preview with a new command, and the world it is planned against."""
        previous = self._previews.get(editor)
        if previous and previous.sequence and sequence <= previous.sequence:
            raise ApprovalError(_REPLACED)
        self._previews.pop(editor, None)
        if len(self._previews) >= MAX_PAGES:
            # Evict spent sequence records before living previews or in-flight plans.
            spent = next((key for key, value in self._previews.items() if value.spent), None)
            del self._previews[spent if spent is not None else next(iter(self._previews))]
        world = self.world.snapshot()
        slots = {mid: (m["day"], m["time"]) for mid, m in world["meetings"].items()}
        preview = self._previews[editor] = _Preview(sequence, security.new_token(), text, slots)
        return preview, world

    def _require_current(self, generation: Any) -> None:
        if generation != self._generation:
            raise ApprovalError("The world was reset. Run the command again.")

    def _current(self, generation: Any, editor: Any, preview_id: Any) -> tuple[str, _Preview]:
        self._require_current(generation)
        editor = _editor(editor)
        preview = self._previews.get(editor)
        if not preview or preview.spent or preview.plan is None or preview.id != preview_id:
            raise ApprovalError(_NOT_APPROVED)
        return editor, preview

    def _discard(self, editor: str, preview: _Preview) -> None:
        # Keep the last sequence after approval ends so a delayed request still cannot replace it.
        if preview.sequence:
            preview.spent = True
        else:
            del self._previews[editor]

    def _run(self, editor: str, preview: _Preview, tool: Any, exec_args: Any) -> dict:
        plan = preview.plan
        args = plan["exec_args"]
        if (
            plan["decision"] not in ("execute", "confirm")
            or not isinstance(tool, str)
            or not isinstance(exec_args, dict)
            or _action_key(tool, exec_args) != _action_key(plan["tool"], args)
        ):
            raise ApprovalError(_NOT_APPROVED)
        context: Dict[str, Any] = {"via": "dispatch"}
        if tool == "reschedule_meeting" and (args["day"] is None or args["time"] is None):
            context["expected_meeting_slot"] = preview.meeting_slots[args["meeting"]]
        reason = dispatch.recheck(plan, self.world)
        if reason:
            raise ApprovalError(reason)
        try:
            entry = self.world.execute(plan["tool"], args, context)
        except MeetingSlotChanged as err:
            self._discard(editor, preview)
            raise ApprovalError(str(err)) from err
        except (KeyError, ValueError) as err:
            raise ApprovalError(str(err)) from err
        self._discard(editor, preview)
        return entry


def _editor(value: Any) -> str:
    if not isinstance(value, str) or not 1 <= len(value) <= 100:
        raise ApprovalError("Invalid Dispatch editor.")
    return value


def _override(value: Any) -> Optional[dict]:
    """The clarification the page picked: a tool, argument values by name, or both. Each value is one of the options
    the page was shown, so it is text; anything else would reach the world as an argument."""
    if value is None:
        return None
    args = value.get("args", {}) if isinstance(value, dict) else None
    if (
        not isinstance(args, dict)
        or not isinstance(value.get("tool") or "", str)
        or not all(isinstance(arg, str) for arg in args.values())
    ):
        raise ApprovalError("override must be an object with a tool name and text args.")
    return value


def _action_key(tool: str, exec_args: dict) -> str:
    """Stable identity for a call, so JSON numbers match the floats the plan stored."""
    args = {}
    for key, value in exec_args.items():
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            try:
                number = float(value)
            except OverflowError:
                pass  # a JSON integer too large for a float stays as it is, and no plan holds one
            else:
                value = int(number) if number.is_integer() else round(number, 2)
        args[key] = value
    return json.dumps({"tool": tool, "args": args}, sort_keys=True, separators=(",", ":"))
