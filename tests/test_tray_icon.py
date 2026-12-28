import ctypes
import os
import sys
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import test_helper  # noqa: F401

import nodes.tray_icon as tray_mod
from nodes.tray_icon import (
    COUNTER_TRAY_GUID_SEED,
    COUNTER_TRAY_UID,
    PAUSE_TRAY_GUID_SEED,
    PAUSE_TRAY_UID,
    QueueCounterTrayManager,
    TrayIconManager,
    _deterministic_guid_uuid,
    _sanitize_hex_color,
    _uuid_to_win32_guid,
    is_queue_counter_tray_enabled,
    is_tray_icon_enabled,
)
from nodes.utils import invalidate_env_settings_cache


class TestTrayIcon(unittest.TestCase):
    def setUp(self):
        self._saved_env = dict(os.environ)
        os.environ.pop("ENABLE_TRAY_ICON", None)
        os.environ.pop("ENABLE_QUEUE_COUNTER_TRAY", None)
        invalidate_env_settings_cache()

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self._saved_env)
        invalidate_env_settings_cache()

    def test_sanitize_hex_color_normalizes_and_falls_back(self):
        self.assertEqual(_sanitize_hex_color("AABBCC"), "#aabbcc")
        self.assertEqual(_sanitize_hex_color("#16A34A"), "#16a34a")
        self.assertEqual(_sanitize_hex_color("not-a-color", "#123456"), "#123456")
        self.assertEqual(_sanitize_hex_color(None, "#123456"), "#123456")

    def test_tray_icons_have_distinct_deterministic_guids_and_uids(self):
        g_pause_1 = _deterministic_guid_uuid(PAUSE_TRAY_GUID_SEED)
        g_pause_2 = _deterministic_guid_uuid(PAUSE_TRAY_GUID_SEED)
        g_counter = _deterministic_guid_uuid(COUNTER_TRAY_GUID_SEED)

        self.assertEqual(g_pause_1, g_pause_2)
        self.assertNotEqual(g_pause_1, g_counter)
        self.assertNotEqual(PAUSE_TRAY_UID, COUNTER_TRAY_UID)

    def test_pause_and_counter_toggles_are_independent_and_default_false(self):
        with patch.object(tray_mod, "get_env_setting", side_effect=lambda k, d="": d):
            self.assertFalse(is_tray_icon_enabled())
            self.assertFalse(is_queue_counter_tray_enabled())

        fake_env = {"ENABLE_TRAY_ICON": "false", "ENABLE_QUEUE_COUNTER_TRAY": "true"}
        with patch.object(tray_mod, "get_env_setting", side_effect=lambda k, d="": fake_env.get(k, d)):
            self.assertFalse(is_tray_icon_enabled())
            self.assertTrue(is_queue_counter_tray_enabled())

        fake_env = {"ENABLE_TRAY_ICON": "true", "ENABLE_QUEUE_COUNTER_TRAY": "false"}
        with patch.object(tray_mod, "get_env_setting", side_effect=lambda k, d="": fake_env.get(k, d)):
            self.assertTrue(is_tray_icon_enabled())
            self.assertFalse(is_queue_counter_tray_enabled())

    def test_counter_format_and_transparent_rgba_rendering(self):
        self.assertEqual(QueueCounterTrayManager.format_count(0), "0")
        self.assertEqual(QueueCounterTrayManager.format_count(4), "4")
        self.assertEqual(QueueCounterTrayManager.format_count(24), "24")
        self.assertEqual(QueueCounterTrayManager.format_count(999), "999")
        self.assertEqual(QueueCounterTrayManager.format_count(1000), "999+")
        self.assertEqual(QueueCounterTrayManager.format_count(-5), "0")

        mgr = QueueCounterTrayManager(count_provider=lambda: 24)
        for sample in (0, 4, 24, 128, 1500):
            img = mgr.create_counter_icon_image(sample)
            self.assertEqual(img.mode, "RGBA")
            self.assertEqual(img.size, (64, 64))
            # Top-left corner stays fully transparent (no opaque background box)
            self.assertEqual(img.getpixel((0, 0)), (0, 0, 0, 0))
            # Image must contain visible non-transparent glyph pixels
            alpha_extrema = img.getchannel("A").getextrema()
            self.assertGreater(alpha_extrema[1], 100)

    def test_counter_reads_running_plus_pending_from_prompt_queue(self):
        mgr = QueueCounterTrayManager()

        # Prefer O(1) get_tasks_remaining() without invoking slow deepcopy get_current_queue()
        def _boom():
            raise AssertionError("get_current_queue must not be called when get_tasks_remaining exists")

        fast_queue = SimpleNamespace(
            get_tasks_remaining=lambda: 52,
            get_current_queue=_boom,
        )
        fake_server_fast = SimpleNamespace(prompt_queue=fast_queue)
        with patch("server.PromptServer.instance", fake_server_fast):
            self.assertEqual(mgr.get_remaining_count(), 52)

        # Fallback when only get_current_queue is present
        fake_queue = SimpleNamespace(
            get_current_queue=lambda: (["running_1"], ["pending_1", "pending_2", "pending_3"])
        )
        fake_server = SimpleNamespace(prompt_queue=fake_queue)
        with patch("server.PromptServer.instance", fake_server):
            self.assertEqual(mgr.get_remaining_count(), 4)

        # Fallback when get_current_queue is absent
        fallback_queue = SimpleNamespace(
            mutex=threading.Lock(),
            currently_running={"r1": ()},
            queue=[(), ()],
        )
        fake_server2 = SimpleNamespace(prompt_queue=fallback_queue)
        with patch("server.PromptServer.instance", fake_server2):
            self.assertEqual(mgr.get_remaining_count(), 3)

    def test_stealth_counter_creates_inert_no_menu_empty_title_icon(self):
        captured = {}

        class _FakeIcon:
            def __init__(self, **kwargs):
                captured.update(kwargs)
                self.icon = kwargs.get("icon")
                self._stop = threading.Event()

            def run(self):
                self._stop.wait(timeout=2)

            def stop(self):
                self._stop.set()

        def _fake_create(name, icon_img, title, menu, guid_seed, uid, interactive=True):
            return _FakeIcon(
                name=name,
                icon=icon_img,
                title=title,
                menu=menu,
                guid_seed=guid_seed,
                uid=uid,
                interactive=interactive,
            )

        mgr = QueueCounterTrayManager(count_provider=lambda: 7, poll_interval=0.5)
        with patch.object(tray_mod, "_create_pystray_icon", side_effect=_fake_create):
            mgr.start()
            # Give daemon thread a tiny moment to mark running
            threading.Event().wait(0.05)
            self.assertIsNone(captured["menu"])
            self.assertEqual(captured["title"], "")
            self.assertFalse(captured["interactive"])
            self.assertEqual(captured["guid_seed"], COUNTER_TRAY_GUID_SEED)
            self.assertEqual(captured["uid"], COUNTER_TRAY_UID)
            mgr.stop()

    @unittest.skipUnless(sys.platform == "win32", "Win32 NOTIFYICONDATAW struct test")
    def test_win32_pinned_icon_sets_nif_guid_uid_cleans_stale_and_blocks_stealth_clicks(self):
        try:
            import pystray
            from pystray._util import win32 as pystray_win32
        except ImportError:
            self.skipTest("pystray not installed")

        if not hasattr(pystray.Icon, "_message"):
            self.skipTest("mocked pystray without Win32 backend")

        guid_uuid = _deterministic_guid_uuid(COUNTER_TRAY_GUID_SEED)
        win32_guid = _uuid_to_win32_guid(pystray_win32.NOTIFYICONDATAW.GUID, guid_uuid)
        self.assertEqual(ctypes.string_at(ctypes.byref(win32_guid), 16), guid_uuid.bytes_le)

        mgr = QueueCounterTrayManager(count_provider=lambda: 4)
        img = mgr.create_counter_icon_image(4)
        icon = tray_mod._create_pystray_icon(
            name="SaturnQueueCounter",
            icon_img=img,
            title="",
            menu=None,
            guid_seed=COUNTER_TRAY_GUID_SEED,
            uid=COUNTER_TRAY_UID,
            interactive=False,
        )
        self.assertEqual(icon._saturn_fixed_uid, COUNTER_TRAY_UID)
        self.assertEqual(icon._saturn_guid_uuid, guid_uuid)
        self.assertFalse(icon._saturn_interactive)

        calls = []

        def _record_notify(code, data):
            calls.append((code, data.uID, data.uFlags, ctypes.string_at(ctypes.byref(data.guidItem), 16)))
            return 1

        icon._hwnd = 12345
        icon._icon_handle = 67890
        try:
            with patch.object(pystray_win32, "Shell_NotifyIcon", side_effect=_record_notify), \
                 patch.object(icon, "_assert_icon_handle", return_value=None):
                icon._show()
        finally:
            icon._icon_handle = None

        self.assertGreaterEqual(len(calls), 2)
        # First call cleans up any stale registration for the same GUID
        self.assertEqual(calls[0][0], pystray_win32.NIM_DELETE)
        self.assertEqual(calls[0][1], COUNTER_TRAY_UID)
        self.assertTrue(calls[0][2] & pystray_win32.NIF_GUID)
        self.assertEqual(calls[0][3], guid_uuid.bytes_le)
        # Second call adds the icon with NIF_GUID + fixed uID + deterministic GUID
        self.assertEqual(calls[1][0], pystray_win32.NIM_ADD)
        self.assertEqual(calls[1][1], COUNTER_TRAY_UID)
        self.assertTrue(calls[1][2] & pystray_win32.NIF_GUID)
        self.assertEqual(calls[1][3], guid_uuid.bytes_le)

        # Stealth icon ignores both left-click and right-click notifications
        with patch.object(icon, "__call__", side_effect=AssertionError("stealth icon must not activate")):
            icon._on_notify(0, pystray_win32.WM_LBUTTONUP)
            icon._on_notify(0, pystray_win32.WM_RBUTTONUP)


if __name__ == "__main__":
    unittest.main()
