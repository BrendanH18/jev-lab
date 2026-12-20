"""Shared fakes for the offline tests. No API key, no network."""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from jev.client import JevResult, SpendGuard  # noqa: E402
from jev.config import Settings  # noqa: E402
from jev.web.app import App  # noqa: E402
from jev.web.routes import ROUTES  # noqa: E402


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


def make_app(test, client=None, environ=None, **options):
    """An App for one test on a temporary folder: its own state, no key and never the project's .env. The Workbench
    folder is separate: a test that saves there redirects WORKBENCH_DIR itself."""
    folder = tempfile.TemporaryDirectory()
    test.addCleanup(folder.cleanup)
    settings = Settings(environ={"JEV_LAB_QUIET": "1", **(environ or {})}, env_file=Path(folder.name) / ".env")
    return App(settings, client, **options)


def call(app, path, body=None):
    """What a route answers, without HTTP: a GET, or a POST when there is a body. Raises what its handler raises."""
    return ROUTES[("GET" if body is None else "POST", path)](app, body or {})


def stub_app(test):
    """An App whose model calls get fake answers below the real JevClient, and the list that collects each request as
    it would have been sent."""
    app = make_app(test, environ={"TYPESAFE_API_KEY": "sk-test"})
    app.client.guard = SpendGuard(budget_usd=100, rpm=1000)
    sent = []

    def post(payload):
        sent.append(payload)
        return {
            "model": "jev-1.14.0",
            "answers": fake_answers(payload["questions"]),
            "usage": {"input_tokens": 100},
        }

    app.client._post_system_one = post
    return app, sent
