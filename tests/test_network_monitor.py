import os
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)
TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
if TESTS_DIR not in sys.path:
    sys.path.insert(0, TESTS_DIR)
import test_helper  # noqa: F401  (redirects SaturnNodes state to a temp dir)

from nodes.network_monitor import RemoteConnectionMonitor, extract_client_ip


def _make_request(remote="192.168.1.42", method="GET", path="/", ua="Mozilla/5.0 (iPhone) Safari/604.1", upgrade="", query=None):
    headers = {"User-Agent": ua}
    if upgrade:
        headers["Upgrade"] = upgrade
    return SimpleNamespace(remote=remote, method=method, path=path, headers=headers, transport=None, query=query or {})


class TestRemoteConnectionMonitor(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = tempfile.mkdtemp(prefix="saturn_netmon_")
        self.log_file = os.path.join(self.tmp_dir, "remote_connections.jsonl")
        self.monitor = RemoteConnectionMonitor(log_file=self.log_file, cooldown_sec=60.0)
        self.server = MagicMock()
        self.tray = MagicMock()
        self.monitor.attach_runtime(prompt_server=self.server, tray_manager=self.tray)

    def tearDown(self):
        try:
            if os.path.exists(self.log_file):
                os.remove(self.log_file)
            os.rmdir(self.tmp_dir)
        except OSError:
            pass

    def test_extract_client_ip_normalizes_ipv4_mapped_ipv6(self):
        self.assertEqual(extract_client_ip(_make_request("::ffff:192.168.1.55")), "192.168.1.55")
        self.assertEqual(extract_client_ip(_make_request("192.168.1.55:54321")), "192.168.1.55")
        self.assertEqual(extract_client_ip(_make_request("127.0.0.1")), "127.0.0.1")

    def test_localhost_requests_are_ignored(self):
        for ip in ("127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"):
            res = self.monitor.record_request(_make_request(remote=ip))
            self.assertIsNone(res)
        self.assertFalse(os.path.exists(self.log_file))
        self.server.send_sync.assert_not_called()
        self.tray.notify.assert_not_called()

    @patch.object(RemoteConnectionMonitor, "_schedule_dns_lookup", lambda self, ip: None)
    def test_remote_request_logs_and_notifies_with_cooldown(self):
        self.server.sockets = {"loopback-tab": object(), "remote-tab": object()}
        self.monitor.record_request(_make_request(remote="127.0.0.1", path="/ws", upgrade="websocket", query={"clientId": "loopback-tab"}))

        with patch("nodes.network_monitor.is_monitor_enabled", return_value=True), \
             patch("nodes.network_monitor.is_notify_enabled", return_value=True):
            # First hit from LAN IP -> logs & notifies ONLY loopback sid
            e1 = self.monitor.record_request(_make_request(remote="192.168.1.77", path="/"))
            self.assertIsNotNone(e1)
            self.assertEqual(e1["ip"], "192.168.1.77")
            self.assertEqual(self.server.send_sync.call_count, 1)
            self.assertEqual(self.server.send_sync.call_args.kwargs.get("sid"), "loopback-tab")
            self.assertEqual(self.tray.notify.call_count, 1)

            # Second hit within 60s cooldown -> counted in summary, NO duplicate alert
            e2 = self.monitor.record_request(_make_request(remote="::ffff:192.168.1.77", path="/api/queue"))
            self.assertIsNotNone(e2)
            self.assertEqual(self.server.send_sync.call_count, 1)
            self.assertEqual(self.tray.notify.call_count, 1)

            # Different LAN IP -> notifies immediately
            e3 = self.monitor.record_request(_make_request(remote="192.168.1.88", path="/ws", upgrade="websocket"))
            self.assertTrue(e3["is_ws"])
            self.assertEqual(self.server.send_sync.call_count, 2)
            self.assertEqual(self.tray.notify.call_count, 2)

            snap = self.monitor.get_snapshot()
            self.assertEqual(len(snap["unique_ips"]), 2)
            by_ip = {x["ip"]: x for x in snap["unique_ips"]}
            self.assertEqual(by_ip["192.168.1.77"]["request_count"], 2)
            self.assertEqual(by_ip["192.168.1.88"]["request_count"], 1)

            # Clear removes log file & memory
            cleared = self.monitor.clear_log()
            self.assertEqual(cleared, 3)
            self.assertFalse(os.path.exists(self.log_file))
            self.assertEqual(self.monitor.get_snapshot()["unique_ips"], [])

    def test_disabled_monitor_records_nothing(self):
        with patch("nodes.network_monitor.is_monitor_enabled", return_value=False):
            self.assertIsNone(self.monitor.record_request(_make_request(remote="192.168.1.99")))
            self.assertFalse(os.path.exists(self.log_file))

    @patch.object(RemoteConnectionMonitor, "_schedule_dns_lookup", lambda self, ip: None)
    def test_remote_ws_takeover_revokes_loopback_sid_and_clientid_less_ws_notified(self):
        loopback_ws = SimpleNamespace(_req=_make_request(remote="127.0.0.1", path="/ws"))
        remote_ws = SimpleNamespace(_req=_make_request(remote="192.168.1.77", path="/ws"))
        self.server.sockets = {
            "hijacked-sid": remote_ws,
            "anon-loopback": loopback_ws,
        }
        # Register hijacked-sid as loopback first, then remote client takes it over
        self.monitor.register_loopback_sid("hijacked-sid")
        with patch("nodes.network_monitor.is_monitor_enabled", return_value=True), \
             patch("nodes.network_monitor.is_notify_enabled", return_value=True):
            self.monitor.record_request(
                _make_request(remote="192.168.1.77", path="/ws", upgrade="websocket", query={"clientId": "hijacked-sid"})
            )
            sent_sids = [c.kwargs.get("sid") for c in self.server.send_sync.call_args_list]
            self.assertNotIn("hijacked-sid", sent_sids)
            self.assertIn("anon-loopback", sent_sids)


if __name__ == "__main__":
    unittest.main()
