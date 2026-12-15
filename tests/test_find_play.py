import sys
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from helpers import FakeClient  # noqa: E402
from jev import find, play  # noqa: E402

DOC = "Section A: Pets\nDogs are not allowed inside.\nService animals are always welcome.\nSection B: Pay\nPayday is every other Friday.\n"


class FindTests(unittest.TestCase):
    def test_questions_and_tagging(self):
        lines = find.split_lines(DOC)
        self.assertEqual(len(lines), 5)
        self.assertTrue(find.tagged_document(lines).startswith("L000| Section A: Pets\nL001| Dogs"))
        qs = find.questions(["dogs?", "pay?"], 5)
        self.assertEqual(set(qs), {"q0.where", "q0.exists", "q1.where", "q1.exists"})
        self.assertEqual(len(qs["q0.where"]["criteria"]), 5)

    def test_search_ranks_and_judges(self):
        def picker(state, questions):
            return {"q0.where": "L001", "q0.exists": 0.95, "q1.where": "L004", "q1.exists": 0.1}

        out = find.search(FakeClient(picker), DOC, ["can I bring my dog?", "is there a bonus?"], top=2)
        self.assertEqual(out["results"][0]["hits"][0]["id"], "L001")
        self.assertEqual(out["results"][0]["verdict"], "answered")
        self.assertEqual(out["results"][1]["verdict"], "absent")
        self.assertEqual(out["lines"], 5)
        self.assertEqual(find.verdict(0.5), "partial")

    def test_limits(self):
        with self.assertRaises(ValueError):
            find.search(FakeClient(), "x" * 70_000, ["q"])
        with self.assertRaises(ValueError):
            find.search(FakeClient(), DOC, [""])
        many = "\n".join("line %d" % i for i in range(300))
        out = find.search(FakeClient(lambda s, q: {}), many, ["q"])
        self.assertTrue(out["truncated"])
        self.assertEqual(out["lines"], 255)

    def test_sample_document_fits_one_request(self):
        self.assertLessEqual(len(find.split_lines(find.load_sample())), find.MAX_LINES)


class PlayTests(unittest.TestCase):
    def test_same_turn_retry_and_reveal_serialize_per_game(self):
        entered, release = threading.Event(), threading.Event()

        def picker(state, _questions):
            if state["player_question"] == "Is it alive?":
                entered.set()
                self.assertTrue(release.wait(5))
            return {}

        client = FakeClient(picker)
        games = play.Games(client)
        first, second = games.new()["id"], games.new()["id"]
        with ThreadPoolExecutor(max_workers=4) as pool:
            ask = pool.submit(games.ask, first, "Is it alive?", 1)
            try:
                self.assertTrue(entered.wait(5))
                replay = pool.submit(games.ask, first, "Is it alive?", 1)
                reveal = pool.submit(games.give_up, first)
                other = pool.submit(games.ask, second, "An object?", 1)
                self.assertEqual(other.result(timeout=3)["turns_left"], 19)
                self.assertFalse(reveal.done())
            finally:
                release.set()
            self.assertFalse(ask.result()["over"])
            self.assertEqual(len(replay.result()["turns"]), 1)
            self.assertEqual(len(reveal.result()["traces"]), 1)
        self.assertEqual(len(client.calls), 2)

    def test_question_and_turn_validation_precedes_model_call(self):
        client = FakeClient()
        games = play.Games(client)
        game_id = games.new()["id"]
        for turn in (0, -1, 1.0, True, "1", 21, 2):
            with self.subTest(turn=turn), self.assertRaises(ValueError):
                games.ask(game_id, "Ready?", turn)
        for text in (42, None, "☕" * 201, " \x85\x1c "):
            with self.subTest(text=text), self.assertRaises(ValueError):
                games.ask(game_id, text, 1)
        first = games.ask(game_id, "\x1eIs\x85it\u00a0red?\x1f", 1)
        self.assertEqual(first["turns"][0]["text"], "Is it red?")
        self.assertEqual(games.ask(game_id, "Is it red?", 1), first)
        with self.assertRaisesRegex(play.TurnConflict, "out of date") as conflict:
            games.ask(game_id, "Different?", 1)
        self.assertEqual(conflict.exception.game, first)
        self.assertNotIn("secret", conflict.exception.game)
        self.assertNotIn("traces", conflict.exception.game)
        self.assertEqual(len(client.calls), 1)
        second = games.ask(game_id, "\ufeff" + "🌱" * 199, 2)
        self.assertEqual(len(second["turns"][1]["text"]), 200)
        self.assertEqual(len(first["turns"]), 1)

    def test_reply_thresholds(self):
        self.assertEqual(
            [play.reply_for(p) for p in (0.99, 0.7, 0.5, 0.3, 0.05)],
            ["Yes", "Probably", "Hard to say", "Probably not", "No"],
        )

    def test_game_flow(self):
        script = {}

        def picker(state, questions):
            return script.get(state["player_question"], {})

        games = play.Games(FakeClient(picker), words=[{"word": "giraffe", "category": "animal"}])
        g = games.new()
        self.assertNotIn("secret", g)
        script["Is it alive?"] = {"answer_is_yes": 0.97, "is_yes_no_question": 0.99, "names_a_guess": 0.02}
        g = games.ask(g["id"], "Is it alive?")
        self.assertEqual(g["turns"][-1]["reply"], "Yes")
        script["what is it"] = {"is_yes_no_question": 0.05, "names_a_guess": 0.1}
        g = games.ask(g["id"], "what is it")
        self.assertEqual(g["turns"][-1]["kind"], "invalid")
        script["Is it a zebra?"] = {"is_yes_no_question": 0.9, "names_a_guess": 0.95, "guess_matches": 0.03}
        g = games.ask(g["id"], "Is it a zebra?")
        self.assertEqual(g["turns"][-1]["kind"], "guess")
        self.assertFalse(g["over"])
        script["giraffe!"] = {"is_yes_no_question": 0.4, "names_a_guess": 0.97, "guess_matches": 0.96}
        g = games.ask(g["id"], "giraffe!")
        self.assertTrue(g["won"] and g["over"])
        self.assertEqual(g["secret"], "giraffe")
        self.assertEqual(len(g["traces"]), 4)
        with self.assertRaises(ValueError):
            games.ask(g["id"], "again?")

    def test_turn_limit_and_give_up(self):
        games = play.Games(
            FakeClient(lambda s, q: {"is_yes_no_question": 0.9, "answer_is_yes": 0.5}),
            words=[{"word": "owl", "category": "animal"}],
        )
        g = games.new()
        for i in range(play.MAX_TURNS):
            g = games.ask(g["id"], "question %d" % i)
        self.assertTrue(g["over"])
        self.assertIn("last question", g["turns"][-1]["reply"])
        g2 = games.give_up(games.new()["id"])
        self.assertEqual(g2["secret"], "owl")

    def test_last_question_note_follows_a_full_stop(self):
        cases = {
            "an answer": ({"is_yes_no_question": 0.9, "answer_is_yes": 0.05}, "No"),
            "a wrong guess": ({"names_a_guess": 0.9, "guess_matches": 0.05}, "No, it isn't that."),
        }
        for label, (picks, reply) in cases.items():
            with self.subTest(label):
                games = play.Games(
                    FakeClient(lambda s, q, picks=picks: picks), words=[{"word": "owl", "category": "animal"}]
                )
                g = games.new()
                for i in range(play.MAX_TURNS):
                    g = games.ask(g["id"], "question %d" % i)
                self.assertEqual(g["turns"][-2]["reply"], reply)
                self.assertEqual(g["turns"][-1]["reply"], reply.rstrip(".") + ". That was your last question.")

    def test_word_list_loads(self):
        words = play.load_words()
        self.assertGreater(len(words), 50)
        self.assertTrue(all(w["word"] and w["category"] for w in words))


if __name__ == "__main__":
    unittest.main()
