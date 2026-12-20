"""Open in Workbench: every demo's request, as its trace shows it, must run in the Workbench.

The Inspect drawer (static/js/handoff.js) turns a trace's request into Workbench Build input: the state and
questions as they are, each sample picture by name, and each uploaded picture by the bytes the page sent,
found by the server's content-hash reference. These tests make each demo's call through the real
JevClient, with the network stubbed, and feed the trace through the same mapping into the Workbench's
validation, so a demo that grows a request the Workbench refuses fails here.
"""

import base64
import hashlib
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from helpers import call, stub_app  # noqa: E402
from jev import images, reviews, workbench  # noqa: E402
from jev.scenarios import INBOX  # noqa: E402


def workbench_input(trace, uploads=()):
    """What handoff.js hands the Workbench for `trace` (see handoffFromTrace)."""
    request = trace["request"]
    by_hash = {hashlib.sha256(base64.b64decode(b64)).hexdigest()[:12]: b64 for b64 in uploads}
    specs = {}
    for ref, asset in (request.get("assets") or {}).items():
        if asset.get("sample"):
            specs[ref] = {"sample": asset["sample"]}
        else:
            specs[ref] = {"format": asset["format"], "data_base64": by_hash[ref.rsplit("-", 1)[1]]}
    return request["state"], request["questions"], specs


class OpenInWorkbenchTests(unittest.TestCase):
    def setUp(self):
        self.app, self.sent = stub_app(self)

    def assertRunsInWorkbench(self, trace, uploads=()):
        state, questions, specs = workbench_input(trace, uploads)
        sent = self.sent[-1]
        self.assertEqual((state, questions), (sent["state"], sent["questions"]), "the trace shows the request as sent")
        state, questions = workbench.validate_state(state), workbench.validate_questions(questions)
        self.assertEqual(questions, sent["questions"], "Workbench validation keeps the questions as they are")
        assets = workbench.request_images(state, questions, specs)
        self.assertEqual(
            {ref: a["data"] for ref, a in assets.items()},
            {ref: a["data"] for ref, a in (sent.get("assets") or {}).items()},
        )
        return assets

    def test_playground_shield_dispatch_find_play_and_reviews(self):
        def play():
            game = call(self.app, "/api/play/new", {"seed": 1})
            call(self.app, "/api/play/ask", {"id": game["id"], "text": "Is it alive?"})
            return call(self.app, "/api/play/giveup", {"id": game["id"]})["traces"][-1]  # traces are released at reveal

        demos = {
            "counter": lambda: call(
                self.app, "/api/counter/turn", {"transcript": [{"speaker": "customer", "text": "When will it ship?"}]}
            )["trace"],
            "playground": lambda: call(
                self.app, "/api/hello", {"text": "My order A-1041 arrived damaged. Refund please."}
            )["trace"],
            "shield": lambda: call(self.app, "/api/shield", {"message": dict(INBOX[0])})["trace"],
            "dispatch": lambda: call(self.app, "/api/dispatch", {"text": "Pay PackRight's open invoice"})["trace"],
            "find": lambda: call(self.app, "/api/find", {"queries": ["When do we roast?", "Who handles refunds?"]})[
                "trace"
            ],
            "play": play,
            "reviews": lambda: call(self.app, "/api/reviews/check", {"review": reviews.EXAMPLES[0]})["trace"],
        }
        for name, ask in demos.items():
            with self.subTest(demo=name):
                self.assertRunsInWorkbench(ask())

    def test_autopilot_with_its_sample_photo(self):
        message = next(m for m in INBOX if m.get("attachments"))
        record = call(self.app, "/api/autopilot/process", {"id": message["id"]})["record"]
        assets = self.assertRunsInWorkbench(record["trace"])
        self.assertEqual([a["sample"] for a in assets.values()], [message["attachments"][0]["sample"]])
        self.assertTrue(any(qid.startswith("shield.") for qid in record["trace"]["request"]["questions"]))

    def test_claims_with_a_sample_and_with_an_upload(self):
        order = next(iter(self.app.world.state["orders"]))
        sample = call(
            self.app, "/api/claims/check", {"order": order, "note": "The bag tore.", "image": {"sample": "torn-bag"}}
        )
        self.assertRunsInWorkbench(sample["trace"])

        upload = base64.b64encode(images.sample_bytes("crushed-box")).decode("ascii")
        result = call(
            self.app,
            "/api/claims/check",
            {"order": order, "note": "The box was crushed.", "image": {"data_base64": upload}},
        )
        trace = result["trace"]
        ((ref, shown),) = trace["request"]["assets"].items()
        self.assertNotIn("sample", shown)
        self.assertNotIn(upload, str(trace), "the trace leaves an upload's bytes out, so the page supplies them")
        self.assertEqual(
            ref,
            "photo-" + hashlib.sha256(base64.b64decode(upload)).hexdigest()[:12],
            "handoff.js finds an upload by this reference",
        )
        self.assertRunsInWorkbench(trace, uploads=[upload])


if __name__ == "__main__":
    unittest.main()
