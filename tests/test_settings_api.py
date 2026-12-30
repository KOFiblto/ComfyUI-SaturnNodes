import asyncio
import importlib.util
import json
import os
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import test_helper  # noqa: F401

from nodes.utils import get_csrf_token, invalidate_env_settings_cache


def _load_root_module():
    mod_name = "saturnnodes_root_under_test"
    if mod_name in sys.modules:
        return sys.modules[mod_name]
    init_path = os.path.join(test_helper.SATURNNODES_ROOT, "__init__.py")
    spec = importlib.util.spec_from_file_location(
        mod_name,
        init_path,
        submodule_search_locations=[test_helper.SATURNNODES_ROOT],
    )
    module = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = module

    class _PassThroughRoutes:
        def get(self, _path):
            return lambda fn: fn

        def post(self, _path):
            return lambda fn: fn

    import server
    orig_routes = server.PromptServer.instance.routes
    server.PromptServer.instance.routes = _PassThroughRoutes()
    try:
        with patch("nodes.tray_icon.is_tray_icon_enabled", return_value=False), \
             patch("nodes.tray_icon.is_queue_counter_tray_enabled", return_value=False), \
             patch("nodes.assets_restore.is_assets_restore_enabled", return_value=False):
            spec.loader.exec_module(module)
    finally:
        server.PromptServer.instance.routes = orig_routes
    return module


class _FakeRequest:
    def __init__(self, body=None, remote="127.0.0.1", csrf_token=None):
        self._body = body
        self.remote = remote
        self.headers = {"Sec-Fetch-Site": "same-origin"}
        if csrf_token is not None:
            self.headers["X-SaturnNodes-CSRF-Token"] = csrf_token

    async def json(self):
        if isinstance(self._body, Exception):
            raise self._body
        return self._body


def _response_payload(resp):
    if hasattr(resp, "text"):
        return resp.status, json.loads(resp.text)
    if hasattr(resp, "body") and resp.body is not None:
        return resp.status, json.loads(resp.body.decode("utf-8"))
    raise AssertionError(f"Unexpected response object: {resp!r}")


class TestSettingsApi(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root_mod = _load_root_module()
        cls.utils_mod = sys.modules["saturnnodes_root_under_test.nodes.utils"]

    def _req(self, body=None, authenticated=True):
        token = self.root_mod.get_csrf_token() if authenticated else None
        return _FakeRequest(body=body, csrf_token=token)

    def setUp(self):
        self.tmp_dir = tempfile.mkdtemp(prefix="saturn_settings_api_")
        self.env_file = os.path.join(self.tmp_dir, ".env")
        self._orig_env_file = self.root_mod.ENV_FILE
        self._orig_user_dir = self.root_mod.USER_DIR
        self.root_mod.ENV_FILE = self.env_file
        self.root_mod.USER_DIR = self.tmp_dir
        self._saved_environ = dict(os.environ)
        for key in list(self.root_mod._SETTINGS_SCHEMA.values()):
            os.environ.pop(key, None)
        invalidate_env_settings_cache()
        self.utils_mod.invalidate_env_settings_cache()

    def tearDown(self):
        self.root_mod.ENV_FILE = self._orig_env_file
        self.root_mod.USER_DIR = self._orig_user_dir
        os.environ.clear()
        os.environ.update(self._saved_environ)
        invalidate_env_settings_cache()
        self.utils_mod.invalidate_env_settings_cache()
        import shutil
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def test_get_settings_never_exposes_plaintext_api_keys_and_reveal_requires_auth(self):
        with open(self.env_file, "w", encoding="utf-8") as f:
            f.write("CIVITAI_API_KEY=supersecretkey9876\nTMDB_API_KEY=short\n")
        self.utils_mod.invalidate_env_settings_cache()

        with patch.object(self.utils_mod, "get_saturnnodes_user_dir", return_value=self.tmp_dir), \
             patch.object(self.root_mod, "get_saturnnodes_user_dir", return_value=self.tmp_dir):
            # Unauthenticated GET must be rejected
            status, _ = _response_payload(
                asyncio.run(self.root_mod.get_settings(self._req(authenticated=False)))
            )
            self.assertEqual(status, 403)

            status, payload = _response_payload(
                asyncio.run(self.root_mod.get_settings(self._req(authenticated=True)))
            )
            self.assertEqual(status, 200)
            self.assertNotIn("civitai_api_key", payload)
            self.assertNotIn("tmdb_api_key", payload)
            self.assertTrue(payload["civitai_api_key_configured"])
            self.assertEqual(payload["civitai_api_key_hint"], "\u2022\u2022\u2022\u20229876")
            self.assertTrue(payload["tmdb_api_key_configured"])
            self.assertEqual(payload["tmdb_api_key_hint"], "")
            self.assertEqual(payload["version"], self.root_mod.__version__)

            # Reveal endpoint returns exact key for allowed names only
            status, rev = _response_payload(
                asyncio.run(
                    self.root_mod.reveal_api_key(
                        self._req(body={"key": "civitai_api_key"}, authenticated=True)
                    )
                )
            )
            self.assertEqual(status, 200)
            self.assertEqual(rev["value"], "supersecretkey9876")

            status, _ = _response_payload(
                asyncio.run(
                    self.root_mod.reveal_api_key(
                        self._req(body={"key": "ENABLE_TRAY_ICON"}, authenticated=True)
                    )
                )
            )
            self.assertEqual(status, 400)

    def test_save_settings_clamps_validates_dedupes_and_syncs_tray_colors(self):
        with open(self.env_file, "w", encoding="utf-8") as f:
            f.write(
                "RESTORE_ASSETS_COUNT=10\n"
                "RESTORE_ASSETS_COUNT=20\n"
                "PAUSE_BUTTON_UNPAUSED_COLOR=#111111\n"
            )
        self.utils_mod.invalidate_env_settings_cache()

        with patch.object(self.utils_mod, "get_saturnnodes_user_dir", return_value=self.tmp_dir), \
             patch.object(self.root_mod, "get_saturnnodes_user_dir", return_value=self.tmp_dir), \
             patch.object(self.root_mod.tray_manager, "update_status") as mock_tray_update:
            status, payload = _response_payload(
                asyncio.run(
                    self.root_mod.save_settings(
                        self._req(
                            body={
                                "restore_assets_count": 99999,
                                "persistent_queue_max_retries": -5,
                                "pause_button_unpaused_color": "AAbbCC",
                                "pause_button_paused_color": "not-a-color",
                                "default_pause_state": "InvalidState",
                            },
                            authenticated=True,
                        )
                    )
                )
            )
            self.assertEqual(status, 200)
            self.assertEqual(payload["status"], "ok")
            mock_tray_update.assert_called_once()

            with open(self.env_file, "r", encoding="utf-8") as f:
                lines = [line.strip() for line in f if line.strip()]
            self.assertEqual(lines.count("RESTORE_ASSETS_COUNT=1000"), 1)
            self.assertNotIn("RESTORE_ASSETS_COUNT=10", lines)
            self.assertIn("PERSISTENT_QUEUE_MAX_RETRIES=0", lines)
            self.assertIn("PAUSE_BUTTON_UNPAUSED_COLOR=#aabbcc", lines)
            self.assertFalse(any(l.startswith("PAUSE_BUTTON_PAUSED_COLOR=") for l in lines))
            self.assertFalse(any(l.startswith("DEFAULT_PAUSE_STATE=") for l in lines))

    def test_disabled_nodes_atomic_patch_preserves_other_entries(self):
        node_a = self.root_mod.ALL_SATURN_NODE_KEYS[0]
        node_b = self.root_mod.ALL_SATURN_NODE_KEYS[1]

        with patch.object(self.utils_mod, "get_saturnnodes_user_dir", return_value=self.tmp_dir), \
             patch.object(self.root_mod, "get_saturnnodes_user_dir", return_value=self.tmp_dir):
            status, res1 = _response_payload(
                asyncio.run(
                    self.root_mod.save_disabled_nodes_endpoint(
                        self._req(body={"node": node_a, "enabled": False}, authenticated=True)
                    )
                )
            )
            self.assertEqual(status, 200)
            self.assertEqual(res1["disabled_nodes"], [node_a])

            status, res2 = _response_payload(
                asyncio.run(
                    self.root_mod.save_disabled_nodes_endpoint(
                        self._req(body={"node": node_b, "enabled": False}, authenticated=True)
                    )
                )
            )
            self.assertEqual(status, 200)
            self.assertEqual(res2["disabled_nodes"], sorted([node_a, node_b]))

            status, res3 = _response_payload(
                asyncio.run(
                    self.root_mod.save_disabled_nodes_endpoint(
                        self._req(body={"node": node_a, "enabled": True}, authenticated=True)
                    )
                )
            )
            self.assertEqual(status, 200)
            self.assertEqual(res3["disabled_nodes"], [node_b])

    def test_save_settings_aborts_on_env_read_error_and_hides_api_keys_from_environ(self):
        env_path = os.path.join(self.tmp_dir, ".env")
        with open(env_path, "w", encoding="utf-8") as f:
            f.write("CIVITAI_API_KEY=keep_me_safe\nENABLE_TRAY_ICON=false\n")

        with patch.object(self.root_mod, "ENV_FILE", env_path), \
             patch.object(self.utils_mod, "get_saturnnodes_user_dir", return_value=self.tmp_dir), \
             patch("builtins.open", side_effect=OSError("transient antivirus lock")):
            status, payload = _response_payload(
                asyncio.run(
                    self.root_mod.save_settings(
                        self._req(body={"enable_tray_icon": True}, authenticated=True)
                    )
                )
            )
            self.assertEqual(status, 500)
            self.assertEqual(payload.get("status"), "error")

        # Existing .env must remain completely intact
        with open(env_path, "r", encoding="utf-8") as f:
            raw = f.read()
        self.assertIn("CIVITAI_API_KEY=keep_me_safe", raw)

        # Saving an API key must NOT populate os.environ (AUD-082)
        with patch.object(self.root_mod, "ENV_FILE", env_path), \
             patch.object(self.utils_mod, "get_saturnnodes_user_dir", return_value=self.tmp_dir):
            status, _ = _response_payload(
                asyncio.run(
                    self.root_mod.save_settings(
                        self._req(body={"civitai_api_key": "new_secret_token_999"}, authenticated=True)
                    )
                )
            )
            self.assertEqual(status, 200)
            self.assertNotIn("CIVITAI_API_KEY", os.environ)


if __name__ == "__main__":
    unittest.main()
