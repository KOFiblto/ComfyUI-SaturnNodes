import os
import sys
import json
import time
import shutil
import inspect
import tempfile
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import test_helper

import nodes.lora_loader as lora_loader
from nodes.lora_loader import (
    FolderLoraLoader,
    FolderLoraLoaderPretty,
    VisualLoraLoader,
    get_api_keys,
    get_file_sha256_cached,
    increment_lora_usage,
    flush_lora_usage,
    load_lora_cycle_state,
    load_lora_for_models_with_metadata,
    load_usage_data,
    reset_lora_usage_file,
    save_lora_cycle_state,
    select_a_lora,
)


class TestLoraSelection(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.mkdtemp()
        self.old_state_file = lora_loader.LORA_STATE_FILE
        self.old_user_dir = lora_loader.USER_DIR
        self.old_usage_cache = lora_loader._USAGE_CACHE
        self.old_usage_dirty = lora_loader._USAGE_DIRTY
        self.old_usage_timer = lora_loader._USAGE_TIMER
        self.old_flush_delay = lora_loader._USAGE_FLUSH_DELAY
        self.old_hash_cache = lora_loader._HASH_CACHE
        self.old_hash_cache_file = lora_loader.HASH_CACHE_FILE

        lora_loader.LORA_STATE_FILE = os.path.join(self.temp_dir, "lora_loader_state.json")
        lora_loader.HASH_CACHE_FILE = os.path.join(self.temp_dir, "lora_hash_cache.json")
        lora_loader.USER_DIR = self.temp_dir
        lora_loader._USAGE_CACHE = None
        lora_loader._USAGE_DIRTY = False
        lora_loader._USAGE_TIMER = None
        lora_loader._USAGE_FLUSH_DELAY = 60.0
        lora_loader._HASH_CACHE = None

    def tearDown(self):
        if lora_loader._USAGE_TIMER is not None:
            lora_loader._USAGE_TIMER.cancel()
        lora_loader.LORA_STATE_FILE = self.old_state_file
        lora_loader.USER_DIR = self.old_user_dir
        lora_loader._USAGE_CACHE = self.old_usage_cache
        lora_loader._USAGE_DIRTY = self.old_usage_dirty
        lora_loader._USAGE_TIMER = self.old_usage_timer
        lora_loader._USAGE_FLUSH_DELAY = self.old_flush_delay
        lora_loader._HASH_CACHE = self.old_hash_cache
        lora_loader.HASH_CACHE_FILE = self.old_hash_cache_file
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def test_sequential_advances_and_retry_does_not_advance(self):
        choices = ["A", "B", "C"]
        self.assertEqual(select_a_lora("Sequential", "node1", choices, "p1"), "A")
        self.assertEqual(select_a_lora("Sequential", "node1", choices, "p2"), "B")
        # Crash recovery / retry returns the assigned item without double-advancing.
        self.assertEqual(select_a_lora("Sequential", "node1", choices, "p1"), "A")
        self.assertEqual(select_a_lora("Sequential", "node1", choices, "p3"), "C")
        self.assertEqual(select_a_lora("Sequential", "node1", choices, "p4"), "A")

    def test_sequential_reorder_keeps_cycle_position(self):
        # The state bucket is keyed by the selected set, so a different
        # click/toggle order must not shift the index onto another LoRA.
        self.assertEqual(select_a_lora("Sequential", "node_order", ["A", "B", "C"], "o1"), "A")
        self.assertEqual(select_a_lora("Sequential", "node_order", ["A", "B", "C"], "o2"), "B")

        # Reordering after a reselect must continue the same cycle (C next),
        # never repeat B and never skip C.
        self.assertEqual(select_a_lora("Sequential", "node_order", ["C", "A", "B"], "o3"), "C")
        self.assertEqual(select_a_lora("Sequential", "node_order", ["B", "C", "A"], "o4"), "A")
        # Retrying a reordered prompt still replays its original assignment.
        self.assertEqual(select_a_lora("Sequential", "node_order", ["A", "C", "B"], "o3"), "C")

    def test_sequential_changed_selection_starts_fresh_cycle(self):
        self.assertEqual(select_a_lora("Sequential", "node_set", ["A", "B"], "s1"), "A")
        self.assertEqual(select_a_lora("Sequential", "node_set", ["A", "B"], "s2"), "B")
        # A different selection set is a different state bucket.
        self.assertEqual(select_a_lora("Sequential", "node_set", ["A", "B", "C"], "s3"), "A")

    def test_missing_selection_mode_defaults_to_sequential(self):
        params = inspect.signature(VisualLoraLoader.load_lora).parameters
        self.assertEqual(params["_selection_mode"].default, "Sequential")
        self.assertEqual(
            VisualLoraLoader.INPUT_TYPES()["hidden"]["_selection_mode"][1]["default"],
            "Sequential",
        )
        # IS_CHANGED must invalidate for the same fallback mode, otherwise a
        # prompt without _selection_mode would be treated as cacheable "All".
        self.assertIsInstance(VisualLoraLoader.IS_CHANGED(), float)

    def test_no_replace_cycles_all_items_and_avoids_immediate_repeat(self):
        choices = ["A", "B", "C"]
        first_cycle = [
            select_a_lora("Random (No Replace)", "node2", choices, f"c1-{i}")
            for i in range(3)
        ]
        self.assertEqual(set(first_cycle), {"A", "B", "C"})

        second_cycle = [
            select_a_lora("Random (No Replace)", "node2", choices, f"c2-{i}")
            for i in range(3)
        ]
        self.assertEqual(set(second_cycle), {"A", "B", "C"})
        # The first pick of a new cycle must not repeat the final pick of the
        # previous cycle back-to-back.
        self.assertNotEqual(second_cycle[0], first_cycle[-1])

    def test_no_replace_retry_does_not_consume_pool(self):
        choices = ["A", "B", "C", "D"]
        first = select_a_lora("Random (No Replace)", "node3", choices, "retry-1")
        state_before = load_lora_cycle_state()
        key = list(state_before.keys())[0]
        pool_before = list(state_before[key]["pool"])

        retried = select_a_lora("Random (No Replace)", "node3", choices, "retry-1")
        state_after = load_lora_cycle_state()
        self.assertEqual(first, retried)
        self.assertEqual(state_after[key]["pool"], pool_before)

    def test_assigned_map_is_pruned_but_recent_retry_survives(self):
        choices = ["A", "B", "C"]
        for i in range(60):
            select_a_lora("Sequential", "node4", choices, f"prompt-{i}")

        state = load_lora_cycle_state()
        key = list(state.keys())[0]
        assigned = state[key]["assigned"]
        self.assertLessEqual(len(assigned), 50)
        self.assertNotIn("prompt-0", assigned)
        self.assertIn("prompt-59", assigned)

        # Retrying an old prompt that is no longer tracked simply picks a new
        # item instead of crashing, and the map stays bounded.
        select_a_lora("Sequential", "node4", choices, "prompt-0")
        state = load_lora_cycle_state()
        self.assertLessEqual(len(state[key]["assigned"]), 50)

    def test_global_state_prune_keeps_recent_entries(self):
        state = {}
        for i in range(105):
            state[f"seq_node_{i}"] = {"index": 0, "assigned": {}, "last_updated": i}

        save_lora_cycle_state(state)

        self.assertEqual(len(state), 100)
        self.assertNotIn("seq_node_0", state)
        self.assertNotIn("seq_node_4", state)
        self.assertIn("seq_node_5", state)
        self.assertIn("seq_node_104", state)

    def test_usage_increments_are_batched_until_flush(self):
        self.assertEqual(load_usage_data(), {})
        with patch("nodes.lora_loader.get_env_setting", return_value="true"):
            increment_lora_usage("folder/alpha_one.safetensors")
            increment_lora_usage("folder/alpha_one.safetensors")
            increment_lora_usage("folder/beta_two.safetensors")
            # Nothing written yet, but the in-memory view is already current.
            self.assertEqual(load_usage_data().get("One"), 2)
            flush_lora_usage()

        usage_file = os.path.join(self.temp_dir, "lora_usage.json")
        self.assertTrue(os.path.exists(usage_file))
        with open(usage_file, "r", encoding="utf-8") as f:
            raw = json.load(f)
        self.assertEqual(raw.get("One"), 2)
        self.assertEqual(raw.get("Two"), 1)

        reset_lora_usage_file()
        self.assertEqual(load_usage_data(), {})

    def test_sha256_cache_reuses_unchanged_file(self):
        lora_file = os.path.join(self.temp_dir, "lora.safetensors")
        with open(lora_file, "wb") as f:
            f.write(b"weights-v1")

        with patch("nodes.lora_loader.get_file_sha256", return_value="HASH-1") as mock_hash:
            first = get_file_sha256_cached(lora_file)
            second = get_file_sha256_cached(lora_file)
            self.assertEqual((first, second), ("HASH-1", "HASH-1"))
            self.assertEqual(mock_hash.call_count, 1)

            # A changed mtime/size invalidates the cached hash.
            with open(lora_file, "ab") as f:
                f.write(b"-more")
            future = time.time() + 5
            os.utime(lora_file, (future, future))
            get_file_sha256_cached(lora_file)
            self.assertEqual(mock_hash.call_count, 2)

    def test_ssrf_blocks_private_dns_and_loopback(self):
        self.assertFalse(lora_loader.is_safe_external_image_url("http://127.0.0.1/a.jpg"))
        self.assertFalse(lora_loader.is_safe_external_image_url("http://169.254.169.254/latest/meta-data"))
        self.assertFalse(lora_loader.is_safe_external_image_url("file:///etc/passwd"))
        # Hostname resolving to a private IP must be blocked (DNS rebinding/internal host).
        with patch("nodes.lora_loader.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("10.0.0.5", 443))]):
            self.assertFalse(lora_loader.is_safe_external_image_url("https://internal.example/img.jpg"))
        # Hostname resolving to a public IP passes.
        with patch("nodes.lora_loader.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]):
            self.assertTrue(lora_loader.is_safe_external_image_url("https://example.com/img.jpg"))

    def test_redirect_handler_blocks_unsafe_redirect_and_strips_auth(self):
        import urllib.request
        import urllib.error
        handler = lora_loader._SafeImageRedirectHandler()
        req = urllib.request.Request(
            "https://example.com/img.jpg",
            headers={"Authorization": "Bearer secret-token", "Cookie": "sid=abc"},
        )
        with patch("nodes.lora_loader.is_safe_external_image_url", return_value=False):
            with self.assertRaises(urllib.error.URLError):
                handler.redirect_request(req, None, 302, "Found", {}, "http://127.0.0.1/secret")

        with patch("nodes.lora_loader.is_safe_external_image_url", return_value=True):
            redirected = handler.redirect_request(req, None, 302, "Found", {}, "https://cdn.example.com/img.jpg")
            self.assertIsNotNone(redirected)
            self.assertFalse(redirected.has_header("Authorization"))
            self.assertFalse(redirected.has_header("Cookie"))

    def test_download_image_bytes_sends_no_auth_and_checks_content_type(self):
        captured = {}
        jpeg_bytes = b"\xff\xd8\xff\xe0" + b"0" * 16

        class _FakeResp:
            headers = {"Content-Type": "image/jpeg", "Content-Length": str(len(jpeg_bytes))}
            def __init__(self):
                self._sent = False
            def read(self, _n=-1):
                if self._sent:
                    return b""
                self._sent = True
                return jpeg_bytes
            def __enter__(self):
                return self
            def __exit__(self, *args):
                return False

        class _FakeOpener:
            def open(self, req, timeout=15):
                captured["req"] = req
                return _FakeResp()

        with patch("nodes.lora_loader.is_safe_external_image_url", return_value=True), \
             patch("nodes.lora_loader.urllib.request.build_opener", return_value=_FakeOpener()):
            data = lora_loader._download_image_bytes("https://cdn.example.com/preview.jpg")
        self.assertEqual(data, jpeg_bytes)
        self.assertFalse(captured["req"].has_header("Authorization"))

    def test_download_image_bytes_rejects_svg_and_bad_magic(self):
        class _SvgResp:
            headers = {"Content-Type": "image/svg+xml"}
            def read(self, _n=-1):
                return b"<svg xmlns='http://www.w3.org/2000/svg'></svg>"
            def __enter__(self):
                return self
            def __exit__(self, *args):
                return False

        class _FakeOpener:
            def open(self, req, timeout=15):
                return _SvgResp()

        with patch("nodes.lora_loader.is_safe_external_image_url", return_value=True), \
             patch("nodes.lora_loader.urllib.request.build_opener", return_value=_FakeOpener()):
            self.assertIsNone(lora_loader._download_image_bytes("https://cdn.example.com/evil.svg"))

    def test_resolve_preview_fails_closed_when_lora_roots_empty(self):
        preview = os.path.join(self.temp_dir, "demo.jpg")
        with open(preview, "wb") as f:
            f.write(b"\xff\xd8\xff\xe0" + b"0" * 16)
        with patch("nodes.lora_loader.find_preview_image", return_value=preview), \
             patch("folder_paths.get_folder_paths", create=True, return_value=[]):
            self.assertIsNone(lora_loader._resolve_preview_for_request("demo.safetensors", "", "", False))

    def test_load_lora_with_metadata_passes_metadata_and_caches(self):
        lora_file = os.path.join(self.temp_dir, "demo.safetensors")
        with open(lora_file, "wb") as f:
            f.write(b"fake-weights")

        state_dict = {"layer.weight": 1}
        metadata = {"ss_network_module": "networks.lora", "modelspec.title": "Demo"}
        mock_load_torch = MagicMock(return_value=(state_dict, metadata))
        mock_apply = MagicMock(return_value=("M_OUT", "C_OUT"))
        holder = FolderLoraLoader()

        m1, c1 = load_lora_for_models_with_metadata(
            "M", "C", lora_file, 0.8, 0.5,
            load_torch_fn=mock_load_torch,
            apply_lora_fn=mock_apply,
            cache_holder=holder,
        )
        m2, c2 = load_lora_for_models_with_metadata(
            "M", "C", lora_file, 0.4, 0.2,
            load_torch_fn=mock_load_torch,
            apply_lora_fn=mock_apply,
            cache_holder=holder,
        )

        self.assertEqual((m1, c1), ("M_OUT", "C_OUT"))
        self.assertEqual((m2, c2), ("M_OUT", "C_OUT"))
        # Second call reuses cached (lora, metadata) without re-reading disk.
        self.assertEqual(mock_load_torch.call_count, 1)
        mock_load_torch.assert_called_once_with(lora_file, safe_load=True, return_metadata=True)
        self.assertEqual(mock_apply.call_count, 2)
        for call in mock_apply.call_args_list:
            self.assertEqual(call.kwargs.get("lora_metadata"), metadata)

    def test_load_lora_with_metadata_fallbacks_for_legacy_mocks(self):
        lora_file = os.path.join(self.temp_dir, "legacy.safetensors")
        with open(lora_file, "wb") as f:
            f.write(b"fake")

        # 1. load_torch_file without return_metadata kwarg + plain dict return
        def legacy_load_torch(path, safe_load=False):
            return {"w": 1}

        apply_calls = []

        def legacy_apply(model, clip, lora, sm, sc):
            apply_calls.append((model, clip, lora, sm, sc))
            return ("M1", "C1")

        out = load_lora_for_models_with_metadata(
            "M", "C", lora_file, 1.0, 1.0,
            load_torch_fn=legacy_load_torch,
            apply_lora_fn=legacy_apply,
        )
        self.assertEqual(out, ("M1", "C1"))
        self.assertEqual(len(apply_calls), 1)

        # 2. load_torch_file returns (sd, metadata), but apply_lora_fn rejects lora_metadata kwarg
        out2 = load_lora_for_models_with_metadata(
            "M", "C", lora_file, 1.0, 1.0,
            load_torch_fn=lambda path, safe_load=False, return_metadata=False: ({"w": 2}, {"k": "v"}),
            apply_lora_fn=legacy_apply,
        )
        self.assertEqual(out2, ("M1", "C1"))
        self.assertEqual(len(apply_calls), 2)

    def test_all_lora_loader_nodes_forward_lora_metadata(self):
        lora_file = os.path.join(self.temp_dir, "char_alice_v1.safetensors")
        with open(lora_file, "wb") as f:
            f.write(b"weights")
        rel_name = "chars/char_alice_v1.safetensors"
        metadata = {"ss_output_name": "alice"}

        mock_torch = MagicMock(return_value=({"w": 1}, metadata))
        mock_apply = MagicMock(return_value=("M_LORA", "C_LORA"))

        with patch("nodes.lora_loader.folder_paths.get_filename_list", return_value=[rel_name]), \
             patch("nodes.lora_loader.folder_paths.get_full_path", return_value=lora_file), \
             patch("nodes.lora_loader.load_torch_file", mock_torch), \
             patch("nodes.lora_loader.comfy.sd.load_lora_for_models", mock_apply):
            m, c, _ = FolderLoraLoader().load_lora("M", "C", "", rel_name, 0.9, 0.8)
            self.assertEqual((m, c), ("M_LORA", "C_LORA"))

            m, c, _ = FolderLoraLoaderPretty().load_lora("M", "C", "", "chars - Alice V1", 0.9, 0.8)
            self.assertEqual((m, c), ("M_LORA", "C_LORA"))

            m, c, _ = VisualLoraLoader().load_lora(
                "M", "C", "", 0.9, 0.8,
                _selected_lora=json.dumps(["chars - Alice V1"]),
                _selection_mode="All",
            )
            self.assertEqual((m, c), ("M_LORA", "C_LORA"))

        self.assertEqual(mock_apply.call_count, 3)
        for call in mock_apply.call_args_list:
            self.assertEqual(call.kwargs.get("lora_metadata"), metadata)

    def test_get_api_keys_prefers_env_file_over_os_environ(self):
        from nodes.utils import invalidate_env_settings_cache
        env_path = os.path.join(self.temp_dir, ".env")
        with open(env_path, "w", encoding="utf-8") as f:
            f.write("CIVITAI_API_KEY=from_dotenv_civitai\nTMDB_API_KEY=from_dotenv_tmdb\n")
        with patch("nodes.utils.get_saturnnodes_user_dir", return_value=self.temp_dir), \
             patch.dict(os.environ, {"CIVITAI_API_KEY": "from_os_civitai", "TMDB_API_KEY": "from_os_tmdb"}):
            invalidate_env_settings_cache()
            try:
                civitai, tmdb = get_api_keys()
                self.assertEqual(civitai, "from_dotenv_civitai")
                self.assertEqual(tmdb, "from_dotenv_tmdb")
            finally:
                invalidate_env_settings_cache()

    def test_increment_lora_usage_uses_parse_env_bool(self):
        with patch("nodes.lora_loader.get_env_setting", return_value="off"):
            increment_lora_usage("folder/alpha_one.safetensors")
            self.assertEqual(load_usage_data(), {})
        with patch("nodes.lora_loader.get_env_setting", return_value="on"):
            increment_lora_usage("folder/alpha_one.safetensors")
            self.assertEqual(load_usage_data().get("One"), 1)


if __name__ == "__main__":
    unittest.main()
