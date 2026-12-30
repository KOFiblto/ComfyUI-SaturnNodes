import os
import sys
import time
import shutil
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import test_helper

from nodes.utils import (
    parse_pretty_name,
    parse_pretty_name_with_version,
    sanitize_folder_path,
    format_lora_output_name,
    is_local_request,
    is_safe_path,
    get_csrf_token,
    is_same_origin_or_direct,
    is_authenticated_local_request,
    get_env_setting,
    invalidate_env_settings_cache,
    atomic_write_json,
)

class TestUtils(unittest.TestCase):
    def test_user_state_is_isolated_from_live_comfyui(self):
        from nodes.utils import get_saturnnodes_user_dir

        expected_root = os.path.normpath(test_helper.TEST_USER_ROOT)
        actual = os.path.normpath(get_saturnnodes_user_dir())
        self.assertEqual(os.path.commonpath([expected_root, actual]), expected_root)
        self.assertNotEqual(actual, os.path.normpath(os.path.join(
            os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
            "..", "..", "user", "default", "SaturnNodes")))

    def test_is_local_request(self):
        class DummyReq:
            def __init__(self, ip):
                self.remote = ip
        self.assertTrue(is_local_request(DummyReq("127.0.0.1")))
        self.assertTrue(is_local_request(DummyReq("::1")))
        self.assertTrue(is_local_request(DummyReq("localhost")))
        self.assertTrue(is_local_request(DummyReq("::ffff:127.0.0.1")))
        self.assertTrue(is_local_request(DummyReq("[::ffff:127.0.0.1]")))
        self.assertFalse(is_local_request(DummyReq("192.168.1.50")))
        self.assertFalse(is_local_request(DummyReq("10.0.0.1")))
        self.assertFalse(is_local_request(DummyReq("8.8.8.8")))
        self.assertFalse(is_local_request(None))
        self.assertFalse(is_same_origin_or_direct(None))

    def test_csrf_token_generation(self):
        token = get_csrf_token()
        self.assertIsInstance(token, str)
        self.assertEqual(len(token), 64)
        # Session token is consistent across calls in same session
        self.assertEqual(get_csrf_token(), token)

    def test_is_same_origin_or_direct(self):
        class DummyReq:
            def __init__(self, headers=None):
                self.headers = headers or {}

        # 1. Direct or same-origin
        self.assertTrue(is_same_origin_or_direct(DummyReq()))
        self.assertTrue(is_same_origin_or_direct(DummyReq({"Origin": "http://127.0.0.1:8188"})))
        self.assertTrue(is_same_origin_or_direct(DummyReq({"Origin": "http://localhost:8188"})))

        # 2. Block cross-site via Sec-Fetch-Site
        self.assertFalse(is_same_origin_or_direct(DummyReq({"Sec-Fetch-Site": "cross-site"})))

        # 3. Block malicious cross-origin
        self.assertFalse(is_same_origin_or_direct(DummyReq({"Origin": "http://attacker-site.com"})))
        self.assertFalse(is_same_origin_or_direct(DummyReq({"Referer": "http://malicious.org/exploit.html"})))

    def test_is_authenticated_local_request(self):
        class DummyReq:
            def __init__(self, ip="127.0.0.1", headers=None):
                self.remote = ip
                self.headers = headers or {}

        valid_token = get_csrf_token()

        # Valid local request with matching token
        valid_req = DummyReq("127.0.0.1", {
            "Origin": "http://127.0.0.1:8188",
            "X-SaturnNodes-CSRF-Token": valid_token
        })
        self.assertTrue(is_authenticated_local_request(valid_req))

        # Missing token
        no_token_req = DummyReq("127.0.0.1", {"Origin": "http://127.0.0.1:8188"})
        self.assertFalse(is_authenticated_local_request(no_token_req))

        # Wrong token
        wrong_token_req = DummyReq("127.0.0.1", {
            "Origin": "http://127.0.0.1:8188",
            "X-SaturnNodes-CSRF-Token": "invalid_forged_token"
        })
        self.assertFalse(is_authenticated_local_request(wrong_token_req))

        # Remote IP attempting to forge or replay token
        remote_req = DummyReq("192.168.1.100", {
            "Origin": "http://127.0.0.1:8188",
            "X-SaturnNodes-CSRF-Token": valid_token
        })
        self.assertFalse(is_authenticated_local_request(remote_req))

        # Cross-site drive-by request (Sec-Fetch-Site: cross-site)
        drive_by_req = DummyReq("127.0.0.1", {
            "Sec-Fetch-Site": "cross-site",
            "X-SaturnNodes-CSRF-Token": valid_token
        })
        self.assertFalse(is_authenticated_local_request(drive_by_req))

    def test_is_safe_path(self):
        import tempfile
        base1 = tempfile.mkdtemp()
        sub = os.path.join(base1, "images", "test.png")
        escape = os.path.join(base1, "..", "passwords.txt")
        self.assertTrue(is_safe_path(sub, allowed_bases=[base1]))
        self.assertFalse(is_safe_path(escape, allowed_bases=[base1]))
        import shutil
        shutil.rmtree(base1, ignore_errors=True)

    def test_parse_pretty_name(self):
        name = parse_pretty_name("char_cyberpunk-character_v1.safetensors")
        self.assertEqual(name, "Cyberpunk Character")

    def test_parse_pretty_name_special_keywords(self):
        name = parse_pretty_name("tag_cyberpunk-nsfw-v2.safetensors")
        self.assertIn("NSFW", name)
        self.assertIn("V2", name)

    def test_parse_pretty_name_with_version(self):
        name_v = parse_pretty_name_with_version("char_cyberpunk-character_v1.safetensors")
        self.assertEqual(name_v, "Cyberpunk Character V1")

    def test_format_lora_output_name_modes(self):
        rel_path = os.path.join("characters", "cyberpunk_character.safetensors")
        
        parsed = format_lora_output_name(rel_path, "Cyberpunk Character", "Parsed Name")
        self.assertEqual(parsed, "Cyberpunk Character")

        filename = format_lora_output_name(rel_path, "Cyberpunk Character", "Filename")
        self.assertEqual(filename, "cyberpunk_character.safetensors")

        no_ext = format_lora_output_name(rel_path, "Cyberpunk Character", "Filename without extension")
        self.assertEqual(no_ext, "cyberpunk_character")

        custom_reg = format_lora_output_name(rel_path, "Cyberpunk Character", "Custom Regex", custom_regex=r"cyberpunk_([a-z]+)")
        self.assertEqual(custom_reg, "cyberpunk_character")

    def test_sanitize_folder_path_wildcard_stripping(self):
        clean = sanitize_folder_path("watch/*")
        self.assertNotIn("*", clean)

    def test_sanitize_folder_path_blocks_absolute_paths(self):
        import folder_paths
        inp = os.path.abspath(os.path.realpath(folder_paths.get_input_directory()))
        out = os.path.abspath(os.path.realpath(folder_paths.get_output_directory()))
        
        # Test Windows drive letters and root paths
        for bad_path in ["C:\\Windows\\System32", "D:\\SecretData", "/etc/passwd", "\\\\server\\share"]:
            res = sanitize_folder_path(bad_path)
            res_norm = os.path.abspath(os.path.realpath(res))
            # Must be confined strictly within input or output directory
            is_confined = (os.path.commonpath([inp, res_norm]) == inp) or (os.path.commonpath([out, res_norm]) == out)
            self.assertTrue(is_confined, f"Path '{bad_path}' escaped confinement! Got: '{res_norm}'")

    def test_sanitize_folder_path_blocks_directory_traversal(self):
        import folder_paths
        inp = os.path.abspath(os.path.realpath(folder_paths.get_input_directory()))
        out = os.path.abspath(os.path.realpath(folder_paths.get_output_directory()))

        for bad_traversal in ["../../etc", "watch/../../secret", "..\\..\\Windows", "sub/../../../root"]:
            res = sanitize_folder_path(bad_traversal)
            res_norm = os.path.abspath(os.path.realpath(res))
            is_confined = (os.path.commonpath([inp, res_norm]) == inp) or (os.path.commonpath([out, res_norm]) == out)
            self.assertTrue(is_confined, f"Traversal '{bad_traversal}' escaped confinement! Got: '{res_norm}'")

    def test_sanitize_folder_path_allows_safe_subfolders(self):
        import folder_paths
        inp = os.path.abspath(os.path.realpath(folder_paths.get_input_directory()))
        out = os.path.abspath(os.path.realpath(folder_paths.get_output_directory()))

        for safe_sub in ["watch", "my_images", "subfolder/nested"]:
            res = sanitize_folder_path(safe_sub)
            res_norm = os.path.abspath(os.path.realpath(res))
            is_confined = (os.path.commonpath([inp, res_norm]) == inp) or (os.path.commonpath([out, res_norm]) == out)
            self.assertTrue(is_confined, f"Safe subfolder '{safe_sub}' failed confinement! Got: '{res_norm}'")

    def test_is_safe_external_image_url(self):
        from nodes.lora_loader import is_safe_external_image_url
        self.assertTrue(is_safe_external_image_url("https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/test.jpg"))
        self.assertTrue(is_safe_external_image_url("https://image.tmdb.org/t/p/w500/sample.jpg"))
        self.assertFalse(is_safe_external_image_url("file:///etc/passwd"))
        self.assertFalse(is_safe_external_image_url("file:///C:/Windows/system32/cmd.exe"))
        self.assertFalse(is_safe_external_image_url("http://127.0.0.1:8188/secret"))
        self.assertFalse(is_safe_external_image_url("http://localhost:8080/admin"))
        self.assertFalse(is_safe_external_image_url("http://169.254.169.254/latest/meta-data/"))
        self.assertFalse(is_safe_external_image_url("ftp://server/image.png"))
        self.assertFalse(is_safe_external_image_url(""))
        self.assertFalse(is_safe_external_image_url(None))

    def test_edge_cases_empty_or_none(self):
        self.assertEqual(parse_pretty_name(""), "")
        self.assertEqual(parse_pretty_name(None), "")
        self.assertEqual(parse_pretty_name("[ NONE ]"), "")
        self.assertEqual(parse_pretty_name("[ RANDOM ]"), "")

    def test_localhost_trust_boundary_host_proxy_and_port(self):
        from types import SimpleNamespace
        from nodes.utils import is_local_request, is_same_origin_or_direct, is_authenticated_local_request, get_csrf_token
        from nodes.mobile_gallery import verify_session_cookie_value, _match_pairing_token

        # Normal local request passes
        ok_req = SimpleNamespace(
            remote="127.0.0.1",
            headers={"Host": "127.0.0.1:8188", "Origin": "http://127.0.0.1:8188", "Sec-Fetch-Site": "same-origin"},
        )
        self.assertTrue(is_local_request(ok_req))
        self.assertTrue(is_same_origin_or_direct(ok_req))

        # Spoofed Host (DNS rebinding) rejected
        rebind_req = SimpleNamespace(remote="127.0.0.1", headers={"Host": "evil.example.com:8188"})
        self.assertFalse(is_local_request(rebind_req))
        self.assertFalse(is_same_origin_or_direct(rebind_req))

        # Reverse proxy forwarding headers rejected as non-local
        proxied_req = SimpleNamespace(remote="127.0.0.1", headers={"Host": "127.0.0.1:8188", "X-Forwarded-For": "203.0.113.5"})
        self.assertFalse(is_local_request(proxied_req))

        # Cross-port Origin rejected
        cross_port = SimpleNamespace(
            remote="127.0.0.1",
            headers={"Host": "127.0.0.1:8188", "Origin": "http://127.0.0.1:3000", "Sec-Fetch-Site": "same-site"},
        )
        self.assertFalse(is_same_origin_or_direct(cross_port))

        # Non-ASCII CSRF / mobile tokens must return False/None instead of raising TypeError
        non_ascii_csrf = SimpleNamespace(
            remote="127.0.0.1",
            headers={"Host": "127.0.0.1:8188", "X-SaturnNodes-CSRF-Token": "töken-🪐"},
        )
        self.assertFalse(is_authenticated_local_request(non_ascii_csrf))
        self.assertFalse(verify_session_cookie_value("v1.9999999999.abc.töken🪐", "deadbeef"))
        self.assertIsNone(_match_pairing_token("töken-🪐"))
        self.assertTrue(bool(get_csrf_token()))

    def test_atomic_write_json(self):
        import json
        temp_dir = tempfile.mkdtemp()
        target = os.path.join(temp_dir, "data.json")
        try:
            atomic_write_json(target, {"hello": "world", "num": 42})
            with open(target, "r", encoding="utf-8") as f:
                self.assertEqual(json.load(f), {"hello": "world", "num": 42})
            self.assertEqual([n for n in os.listdir(temp_dir) if ".tmp" in n], [])
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

    def test_get_env_setting_cache_and_invalidation(self):
        temp_dir = tempfile.mkdtemp()
        env_file = os.path.join(temp_dir, ".env")
        try:
            with open(env_file, "w", encoding="utf-8") as f:
                f.write("# comment\nA=1\nB=\nMALFORMED_LINE\nC=hello world\n")

            with patch("nodes.utils.get_saturnnodes_user_dir", return_value=temp_dir):
                invalidate_env_settings_cache()
                self.assertEqual(get_env_setting("A", "fallback"), "1")
                self.assertEqual(get_env_setting("B", "fallback"), "")
                self.assertEqual(get_env_setting("C", "fallback"), "hello world")
                self.assertEqual(get_env_setting("MISSING", "fallback"), "fallback")

                # Cached value is returned until mtime changes.
                with open(env_file, "w", encoding="utf-8") as f:
                    f.write("A=2\n")
                future = time.time() + 5
                os.utime(env_file, (future, future))
                self.assertEqual(get_env_setting("A", "fallback"), "2")
                self.assertEqual(get_env_setting("B", "fallback"), "fallback")

                # Explicit invalidation forces a re-read even with a forced mtime.
                with open(env_file, "w", encoding="utf-8") as f:
                    f.write("A=3\n")
                invalidate_env_settings_cache()
                self.assertEqual(get_env_setting("A", "fallback"), "3")
        finally:
            invalidate_env_settings_cache()
            shutil.rmtree(temp_dir, ignore_errors=True)

    def test_prune_timestamped_state_ttl_and_lru(self):
        from nodes.utils import prune_timestamped_state, prune_state_file_on_disk
        now = 1_800_000_000
        day = 24 * 3600
        state = {
            "expired_old": {"last_updated": now - 40 * day},
            "fresh_1": {"last_updated": now - 2 * day},
            "fresh_2": {"last_updated": now - 1 * day},
            "fresh_3": {"last_updated": now - 5 * day},
            "legacy_no_ts": {"index": 3},
        }
        removed = prune_timestamped_state(state, max_entries=3, ttl_seconds=30 * day, now=now)
        self.assertEqual(removed, 2)
        self.assertNotIn("expired_old", state)
        self.assertNotIn("legacy_no_ts", state)
        self.assertEqual(set(state.keys()), {"fresh_1", "fresh_2", "fresh_3"})

        temp_dir = tempfile.mkdtemp()
        state_file = os.path.join(temp_dir, "cycle.json")
        try:
            atomic_write_json(state_file, {
                "stale": {"last_updated": now - 45 * day},
                "active": {"last_updated": now - 10},
            })
            self.assertEqual(prune_state_file_on_disk(state_file, max_entries=100, ttl_seconds=30 * day, now=now), 1)
            # Second pass is a no-op
            self.assertEqual(prune_state_file_on_disk(state_file, max_entries=100, ttl_seconds=30 * day, now=now), 0)
            import json
            with open(state_file, "r", encoding="utf-8") as fh:
                self.assertEqual(list(json.load(fh).keys()), ["active"])
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

if __name__ == "__main__":
    unittest.main()
