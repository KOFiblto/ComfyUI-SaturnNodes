import os
import sys
import types
import unittest
import threading
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import test_helper

import nodes.decision_node as decision_mod
from nodes.decision_node import DecisionManager, SaturnDecision


class TestDecisionNode(unittest.TestCase):
    def setUp(self):
        self.node = SaturnDecision()
        with DecisionManager._lock:
            DecisionManager._waiting_events.clear()
            DecisionManager._actions.clear()

    def test_decision_manager_register_and_trigger(self):
        uid = "test_decision_123"
        event = threading.Event()
        DecisionManager.register_wait(uid, event, prompt_id="p1")
        self.assertIn(("p1", uid), DecisionManager._waiting_events)

        self.assertFalse(DecisionManager.trigger_action(uid, "invalid_action", prompt_id="p1"))
        triggered = DecisionManager.trigger_action(uid, "cancel", prompt_id="p1")
        self.assertTrue(triggered)
        self.assertTrue(event.is_set())

        action = DecisionManager.get_action(uid, prompt_id="p1")
        self.assertEqual(action, "cancel")
        self.assertNotIn(("p1", uid), DecisionManager._waiting_events)

    def test_decision_disabled_mode(self):
        res = self.node.decide(disable=True, send_os_notification=False, timeout=-1, unique_id="disabled_node")
        self.assertEqual(res, (False,))

    def test_decision_manager_unknown_id_default(self):
        action = DecisionManager.get_action("non_existent_id")
        self.assertEqual(action, "continue")

    def test_stop_passes_prompt_id_to_interrupt_if_running(self):
        received = []

        class StrictQueue:
            def interrupt_if_running(self, prompt_id):
                received.append(prompt_id)
                return True

        fake_server = SimpleNamespace(
            last_prompt_id="prompt-abc-123",
            prompt_queue=StrictQueue(),
            send_sync=MagicMock(),
        )
        fake_nodes_mod = types.ModuleType("nodes")
        fake_nodes_mod.interrupt_processing = MagicMock()

        def trigger_stop():
            for _ in range(50):
                if DecisionManager.trigger_action("node-stop-1", "stop", prompt_id="prompt-abc-123"):
                    return
                threading.Event().wait(0.01)

        t = threading.Thread(target=trigger_stop, daemon=True)
        t.start()

        with patch.object(decision_mod.PromptServer, "instance", fake_server), \
             patch.dict(sys.modules, {"nodes": fake_nodes_mod}), \
             patch.object(decision_mod.comfy.model_management, "interrupt_current_processing", MagicMock(), create=True):
            with self.assertRaises(Exception):
                self.node.decide(disable=False, send_os_notification=False, timeout=5, unique_id="node-stop-1")
        t.join(timeout=2)

        self.assertEqual(received, ["prompt-abc-123"])

    def test_stop_without_prompt_id_falls_back_to_nodes_interrupt(self):
        called_interrupt_if_running = []

        class StrictQueue:
            def interrupt_if_running(self, prompt_id):
                called_interrupt_if_running.append(prompt_id)
                return True

        fake_server = SimpleNamespace(
            last_prompt_id=None,
            prompt_queue=StrictQueue(),
            send_sync=MagicMock(),
        )
        fake_nodes_mod = types.ModuleType("nodes")
        fake_nodes_mod.interrupt_processing = MagicMock()

        def trigger_stop():
            for _ in range(50):
                if DecisionManager.trigger_action("node-stop-2", "stop", prompt_id=None):
                    return
                threading.Event().wait(0.01)

        t = threading.Thread(target=trigger_stop, daemon=True)
        t.start()

        with patch.object(decision_mod.PromptServer, "instance", fake_server), \
             patch.dict(sys.modules, {"nodes": fake_nodes_mod}), \
             patch.object(decision_mod.comfy.model_management, "interrupt_current_processing", MagicMock(), create=True):
            with self.assertRaises(Exception):
                self.node.decide(disable=False, send_os_notification=False, timeout=5, unique_id="node-stop-2")
        t.join(timeout=2)

        self.assertEqual(called_interrupt_if_running, [])
        fake_nodes_mod.interrupt_processing.assert_called_once()


if __name__ == "__main__":
    unittest.main()
