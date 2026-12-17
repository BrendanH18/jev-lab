"""Shared fakes for the offline tests. No API key, no network."""

from __future__ import annotations

import sys
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from jev.client import JevResult, SpendGuard  # noqa: E402


def fake_answers(questions, picks=None):
    """API-shaped answers. `picks` maps question id -> choice key, noul float, score float, or box edges."""
    picks = picks or {}
    out = {}
    for qid, q in questions.items():
        pick = picks.get(qid)
        if q["type"] == "choice":
            keys = list(q["criteria"])
            chosen = pick if pick is not None else keys[-1]
            rest = 0.05 / max(1, len(keys) - 1)
            probs = {k: (0.95 if k == chosen else rest) for k in keys}
            out[qid] = {"type": "choice", "choice": chosen, "probabilities": probs, "confidence": 0.9}
        elif q["type"] == "score":
            n = len(q["criteria"])
            out[qid] = {
                "type": "score",
                "score": pick if pick is not None else 0.0,
                "legend": {str(i): c for i, c in enumerate(q["criteria"])},
                "probabilities": {str(i): 1 / n for i in range(n)},
                "confidence": 0.8,
            }
        elif q["type"] == "box":
            edges = pick if pick is not None else {"left": 0.4, "top": 0.3, "right": 0.6, "bottom": 0.5}
            out[qid] = {"type": "box", "box": dict(edges), "confidence": edges.get("confidence", 0.85)}
            out[qid]["box"].pop("confidence", None)
        else:
            out[qid] = {"type": "noul", "noul": pick if pick is not None else 0.02}
    return out


class FakeClient:
    """Stands in for JevClient. `picker(state, questions)` returns the picks for that request."""

    def __init__(self, picker=None, input_tokens=1000):
        self.picker = picker or (lambda state, questions: {})
        self.input_tokens = input_tokens
        self.calls = []
        self.models = []  # the model each call asked for; None means the current model
        self.model = "jev-fake"

    def system_one(self, state, questions, assets=None, model=None):
        self.calls.append((state, questions))
        self.models.append(model)
        self.assets = assets
        answers = fake_answers(questions, self.picker(state, questions))
        return JevResult(
            {"state": state, "model": model or self.model, "questions": questions},
            {"model": self.model, "answers": answers, "usage": {"input_tokens": self.input_tokens}},
            12.0,
        )


def stub_server_client(test, server):
    """Answer the server's model calls with fake answers for one test, below the real JevClient. Returns the list that
    collects each request as it would have been sent."""
    sent = []

    def post(payload):
        sent.append(payload)
        return {
            "model": "jev-1.14.0",
            "answers": fake_answers(payload["questions"]),
            "usage": {"input_tokens": 100},
        }

    for attr, value in (
        ("_post_system_one", post),
        ("_memory_key", "sk-test"),
        ("guard", SpendGuard(budget_usd=100, rpm=1000)),
    ):
        patcher = patch.object(server.client, attr, value)
        patcher.start()
        test.addCleanup(patcher.stop)
    test.addCleanup(server.autopilot.reset)
    return sent
