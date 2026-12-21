"""Dispatch approvals run only the action their preview planned; these tests pin how a request is matched to it."""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from helpers import FakeClient  # noqa: E402
from jev.approvals import ApprovalError, Approvals  # noqa: E402
from jev.world import World  # noqa: E402


class ExecuteTests(unittest.TestCase):
    def test_a_number_too_large_for_a_float_is_not_the_planned_action(self):
        # JSON allows an integer of any length, and 10**400 overflows a float.
        approvals = Approvals(World())
        client = FakeClient(lambda state, questions: {"tool": "create_task"})
        shown = approvals.command(client, "Create a task to restock coffee.", "tab", 1)
        tool, args = shown["plan"]["tool"], shown["plan"]["exec_args"]
        for value in (10**400, -(10**400)):
            with self.subTest(value=value), self.assertRaisesRegex(ApprovalError, "not approved"):
                approvals.execute(shown["generation"], "tab", shown["preview"], tool, dict(args, priority=value))
        done = approvals.execute(shown["generation"], "tab", shown["preview"], tool, args)
        self.assertEqual([task["text"] for task in done["world"]["tasks"]], ["Create a task to restock coffee."])


if __name__ == "__main__":
    unittest.main()
