import asyncio
import json
import os
import shutil
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from PIL import Image, PngImagePlugin

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)
if TESTS_DIR not in sys.path:
    sys.path.insert(0, TESTS_DIR)
import test_helper  # noqa: F401

from nodes import mobile_gallery as mg
from nodes.utils import get_csrf_token


def _make_request(
    remote="192.168.1.55",
    query=None,
    cookies=None,
    csrf_token=None,
    sec_fetch_site="same-origin",
):
    headers = {}
    if sec_fetch_site:
        headers["Sec-Fetch-Site"] = sec_fetch_site
    if csrf_token is not None:
        headers["X-SaturnNodes-CSRF-Token"] = csrf_token
    return SimpleNamespace(
        remote=remote,
        query=query or {},
        cookies=cookies or {},
        headers=headers,
        transport=None,
    )


def _json_body(resp):
    if hasattr(resp, "text") and resp.text is not None:
        return json.loads(resp.text)
    if hasattr(resp, "body") and resp.body is not None:
        return json.loads(resp.body.decode("utf-8"))
    return None


def _make_png(path, size=(120, 80), color=(200, 120, 40), prompt_text=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img = Image.new("RGB", size, color)
    if prompt_text is not None:
        pnginfo = PngImagePlugin.PngInfo()
        graph = {
            "1": {
                "class_type": "CLIPTextEncode",
                "inputs": {"text": prompt_text},
            },
            "2": {
                "class_type": "KSampler",
                "inputs": {"positive": ["1", 0]},
            },
        }
        pnginfo.add_text("prompt", json.dumps(graph))
        img.save(path, "PNG", pnginfo=pnginfo)
    else:
        img.save(path, "PNG")


class TestMobileGallery(unittest.TestCase):
    def setUp(self):
        self.tmp_root = tempfile.mkdtemp(prefix="saturn_mobile_test_")
        self.user_dir = os.path.join(self.tmp_root, "user")
        self.output_dir = os.path.join(self.tmp_root, "output")
        self.outside_dir = os.path.join(self.tmp_root, "outside")
        os.makedirs(self.user_dir, exist_ok=True)
        os.makedirs(self.output_dir, exist_ok=True)
        os.makedirs(self.outside_dir, exist_ok=True)
        mg.invalidate_output_cache()

        self._user_patch = patch("nodes.mobile_gallery.get_saturnnodes_user_dir", return_value=self.user_dir)
        self._out_patch = patch("nodes.mobile_gallery._get_output_directory", return_value=os.path.abspath(os.path.realpath(self.output_dir)))
        self._user_patch.start()
        self._out_patch.start()

    def tearDown(self):
        self._user_patch.stop()
        self._out_patch.stop()
        mg.invalidate_output_cache()
        shutil.rmtree(self.tmp_root, ignore_errors=True)

    def test_disabled_by_default_blocks_all_routes_except_pairing_info(self):
        with patch("nodes.mobile_gallery.is_mobile_gallery_enabled", return_value=False):
            local_auth = _make_request(remote="127.0.0.1", csrf_token=get_csrf_token())
            remote_req = _make_request(remote="192.168.1.10")

            for handler in (
                mg.handle_mobile_index,
                mg.handle_mobile_manifest,
                mg.handle_mobile_icon,
                mg.handle_mobile_status,
                mg.handle_mobile_outputs,
                mg.handle_mobile_thumb,
                mg.handle_mobile_image,
                mg.handle_mobile_prompt,
                mg.handle_mobile_regenerate_token,
            ):
                resp = asyncio.run(handler(local_auth))
                self.assertEqual(resp.status, 403, f"{handler.__name__} must return 403 when disabled")

            # Pairing info returns 403 without local+CSRF
            resp_unauth = asyncio.run(mg.handle_mobile_pairing_info(remote_req))
            self.assertEqual(resp_unauth.status, 403)
            resp_nocsrf = asyncio.run(mg.handle_mobile_pairing_info(_make_request(remote="127.0.0.1")))
            self.assertEqual(resp_nocsrf.status, 403)

            # Local CSRF-authenticated pairing info reports disabled without generating token file
            resp_info = asyncio.run(mg.handle_mobile_pairing_info(local_auth))
            self.assertEqual(resp_info.status, 200)
            payload = _json_body(resp_info)
            self.assertFalse(payload["enabled"])
            self.assertEqual(payload["token"], "")
            self.assertEqual(payload["pairing_urls"], [])
            self.assertFalse(os.path.exists(os.path.join(self.user_dir, "mobile_gallery_token.json")))

    def test_token_pairing_cookie_roundtrip_and_invalid_token(self):
        with patch("nodes.mobile_gallery.is_mobile_gallery_enabled", return_value=True):
            local_auth = _make_request(remote="127.0.0.1", csrf_token=get_csrf_token())
            info = _json_body(asyncio.run(mg.handle_mobile_pairing_info(local_auth)))
            self.assertTrue(info["enabled"])
            token = info["token"]
            self.assertEqual(len(token), 32)
            self.assertTrue(os.path.isfile(os.path.join(self.user_dir, "mobile_gallery_token.json")))

            # Unauthenticated remote request -> 401 pairing required page
            r_unauth = asyncio.run(mg.handle_mobile_index(_make_request(remote="192.168.1.90")))
            self.assertEqual(r_unauth.status, 401)
            self.assertIn("Scan the QR code in ComfyUI Settings", r_unauth.text)

            # Invalid token -> 401 even on loopback
            r_bad = asyncio.run(mg.handle_mobile_index(_make_request(remote="127.0.0.1", query={"token": "badtoken"})))
            self.assertEqual(r_bad.status, 401)

            # Valid token from phone -> 302 redirect stripping query param + signed HttpOnly cookie
            r_pair = asyncio.run(mg.handle_mobile_index(_make_request(remote="192.168.1.90", query={"token": token})))
            self.assertEqual(r_pair.status, 302)
            self.assertEqual(r_pair.headers.get("Location"), "/saturnnodes/mobile")
            cookie_morsel = r_pair.cookies.get(mg.SESSION_COOKIE_NAME)
            self.assertIsNotNone(cookie_morsel)
            self.assertTrue(cookie_morsel["httponly"])
            self.assertEqual(cookie_morsel["samesite"], "Lax")
            self.assertEqual(int(cookie_morsel["max-age"]), mg.SESSION_MAX_AGE_SEC)
            cookie_val = cookie_morsel.value

            # Paired phone loads PWA HTML cleanly
            r_app = asyncio.run(
                mg.handle_mobile_index(
                    _make_request(remote="192.168.1.90", cookies={mg.SESSION_COOKIE_NAME: cookie_val})
                )
            )
            self.assertEqual(r_app.status, 200)
            self.assertIn("viewport-fit=cover", r_app.text)
            self.assertIn("apple-mobile-web-app-capable", r_app.text)
            self.assertIn("/saturnnodes/mobile/manifest.json", r_app.text)
            # Zero external CDN links in PWA HTML
            self.assertNotIn("https://", r_app.text)
            self.assertNotIn("http://", r_app.text)

            # Tampered cookie rejected on HTML and API
            bad_cookie = cookie_val[:-2] + ("00" if not cookie_val.endswith("00") else "11")
            r_tamper = asyncio.run(
                mg.handle_mobile_status(
                    _make_request(remote="192.168.1.90", cookies={mg.SESSION_COOKIE_NAME: bad_cookie})
                )
            )
            self.assertEqual(r_tamper.status, 401)

            # Expired cookie rejected
            expired = mg.create_session_cookie_value(
                mg._load_token_data(False)["secret"], max_age_sec=-10
            )
            r_exp = asyncio.run(
                mg.handle_mobile_status(
                    _make_request(remote="192.168.1.90", cookies={mg.SESSION_COOKIE_NAME: expired})
                )
            )
            self.assertEqual(r_exp.status, 401)

            # Loopback access without cookie works cleanly
            r_local = asyncio.run(mg.handle_mobile_index(_make_request(remote="127.0.0.1")))
            self.assertEqual(r_local.status, 200)

    def test_token_rotation_invalidates_old_token_and_cookie(self):
        with patch("nodes.mobile_gallery.is_mobile_gallery_enabled", return_value=True):
            local_auth = _make_request(remote="127.0.0.1", csrf_token=get_csrf_token())
            info1 = _json_body(asyncio.run(mg.handle_mobile_pairing_info(local_auth)))
            tok1 = info1["token"]

            r_pair = asyncio.run(mg.handle_mobile_index(_make_request(remote="192.168.1.90", query={"token": tok1})))
            cookie1 = r_pair.cookies[mg.SESSION_COOKIE_NAME].value

            # Rotation requires CSRF & loopback
            self.assertEqual(asyncio.run(mg.handle_mobile_regenerate_token(_make_request(remote="192.168.1.90"))).status, 403)
            self.assertEqual(asyncio.run(mg.handle_mobile_regenerate_token(_make_request(remote="127.0.0.1"))).status, 403)

            info2 = _json_body(asyncio.run(mg.handle_mobile_regenerate_token(local_auth)))
            tok2 = info2["token"]
            self.assertNotEqual(tok1, tok2)

            # Old cookie immediately invalid
            r_old_cookie = asyncio.run(
                mg.handle_mobile_outputs(
                    _make_request(remote="192.168.1.90", cookies={mg.SESSION_COOKIE_NAME: cookie1})
                )
            )
            self.assertEqual(r_old_cookie.status, 401)

            # Old token immediately invalid
            r_old_tok = asyncio.run(mg.handle_mobile_index(_make_request(remote="192.168.1.90", query={"token": tok1})))
            self.assertEqual(r_old_tok.status, 401)

            # New token works
            r_new_pair = asyncio.run(mg.handle_mobile_index(_make_request(remote="192.168.1.90", query={"token": tok2})))
            self.assertEqual(r_new_pair.status, 302)
            cookie2 = r_new_pair.cookies[mg.SESSION_COOKIE_NAME].value
            r_ok = asyncio.run(
                mg.handle_mobile_outputs(
                    _make_request(remote="192.168.1.90", cookies={mg.SESSION_COOKIE_NAME: cookie2})
                )
            )
            self.assertEqual(r_ok.status, 200)

    def test_traversal_and_unsafe_paths_blocked(self):
        secret_png = os.path.join(self.outside_dir, "secret.png")
        _make_png(secret_png)
        txt_file = os.path.join(self.output_dir, "notes.txt")
        with open(txt_file, "w", encoding="utf-8") as f:
            f.write("not an image")

        bad_paths = [
            "",
            "../outside/secret.png",
            "sub/../../outside/secret.png",
            "..\\outside\\secret.png",
            "/etc/passwd",
            "C:\\Windows\\System32\\cmd.exe",
            "notes.txt",
            "a.png\x00.txt",
        ]

        with patch("nodes.mobile_gallery.is_mobile_gallery_enabled", return_value=True):
            for bad in bad_paths:
                req = _make_request(remote="127.0.0.1", query={"path": bad})
                for handler in (mg.handle_mobile_thumb, mg.handle_mobile_image, mg.handle_mobile_prompt):
                    resp = asyncio.run(handler(req))
                    self.assertIn(resp.status, (400, 403), f"{handler.__name__} allowed {bad!r} (status {resp.status})")

    def test_paginated_outputs_gen_time_thumb_image_prompt_and_status(self):
        now = time.time()
        f1 = os.path.join(self.output_dir, "a_old.png")
        f2 = os.path.join(self.output_dir, "sub", "b_mid.png")
        f3 = os.path.join(self.output_dir, "sub", "c_new.png")
        _make_png(f1, size=(100, 100))
        _make_png(f2, size=(160, 120), prompt_text="saturn rings over desert")
        _make_png(f3, size=(200, 150))
        os.utime(f1, (now - 300, now - 300))
        os.utime(f2, (now - 150, now - 150))
        os.utime(f3, (now - 10, now - 10))

        fake_server = SimpleNamespace(
            prompt_queue=SimpleNamespace(
                get_current_queue=lambda: ([("item1",)], [("item2",), ("item3",)])
            )
        )
        fake_pause = SimpleNamespace(paused=True, mode="after_finish", is_waiting=False)

        with patch("nodes.mobile_gallery.is_mobile_gallery_enabled", return_value=True), \
             patch("server.PromptServer.instance", fake_server), \
             patch("nodes.queue_control.pause_manager", fake_pause), \
             patch("nodes.generation_times.get_generation_time", side_effect=lambda name, sub, file_mtime=None: 140.5 if name == "b_mid.png" else None):
            # Status
            s_resp = asyncio.run(mg.handle_mobile_status(_make_request(remote="127.0.0.1")))
            self.assertEqual(s_resp.status, 200)
            s_data = _json_body(s_resp)
            self.assertEqual(s_data["running"], 1)
            self.assertEqual(s_data["pending"], 2)
            self.assertEqual(s_data["total_remaining"], 3)
            self.assertTrue(s_data["paused"])
            self.assertEqual(s_data["pause_mode"], "after_finish")
            self.assertFalse(s_data["waiting"])
            self.assertEqual(s_data["total_outputs"], 3)
            self.assertGreater(s_data["newest_mtime"], now - 20)

            # Page 1
            p1 = _json_body(asyncio.run(mg.handle_mobile_outputs(_make_request(remote="127.0.0.1", query={"offset": "0", "limit": "2"}))))
            self.assertEqual(p1["total"], 3)
            self.assertTrue(p1["has_more"])
            self.assertEqual([x["name"] for x in p1["items"]], ["c_new.png", "b_mid.png"])
            self.assertEqual(p1["items"][1]["subfolder"], "sub")
            self.assertEqual(p1["items"][1]["gen_time"], 140.5)

            # Page 2
            p2 = _json_body(asyncio.run(mg.handle_mobile_outputs(_make_request(remote="127.0.0.1", query={"offset": "2", "limit": "2"}))))
            self.assertFalse(p2["has_more"])
            self.assertEqual([x["name"] for x in p2["items"]], ["a_old.png"])

            # Thumbnail
            t_resp = asyncio.run(mg.handle_mobile_thumb(_make_request(remote="127.0.0.1", query={"path": "sub/b_mid.png", "size": "128"})))
            self.assertEqual(t_resp.headers.get("Content-Type"), "image/webp")
            self.assertEqual(t_resp.headers.get("Cache-Control"), "private, max-age=86400")
            self.assertTrue(os.path.isfile(str(t_resp._path)))

            # Full image + download disposition
            i_resp = asyncio.run(mg.handle_mobile_image(_make_request(remote="127.0.0.1", query={"path": "sub/b_mid.png", "download": "1"})))
            self.assertEqual(i_resp.headers.get("Content-Type"), "image/png")
            self.assertIn('filename="b_mid.png"', i_resp.headers.get("Content-Disposition", ""))

            # Prompt metadata
            m_resp = _json_body(asyncio.run(mg.handle_mobile_prompt(_make_request(remote="127.0.0.1", query={"path": "sub/b_mid.png"}))))
            self.assertEqual(m_resp["prompt"], "saturn rings over desert")
            self.assertEqual(m_resp["width"], 160)
            self.assertEqual(m_resp["height"], 120)

    def test_manifest_icon_and_exposure_detection(self):
        with patch("nodes.mobile_gallery.is_mobile_gallery_enabled", return_value=True):
            m_resp = asyncio.run(mg.handle_mobile_manifest(_make_request(remote="192.168.1.5")))
            self.assertEqual(m_resp.status, 200)
            manifest = json.loads(m_resp.text)
            self.assertEqual(manifest["display"], "standalone")
            self.assertEqual(manifest["name"], "Saturn Outputs")
            self.assertEqual(manifest["short_name"], "Saturn")
            self.assertEqual(manifest["theme_color"], "#111215")
            self.assertEqual(manifest["background_color"], "#111215")
            self.assertEqual(manifest["start_url"], "/saturnnodes/mobile")

            ic_resp = asyncio.run(mg.handle_mobile_icon(_make_request(remote="192.168.1.5")))
            self.assertEqual(ic_resp.status, 200)
            self.assertIn("<svg", ic_resp.text)

            with patch("nodes.mobile_gallery._get_listen_info", return_value=("127.0.0.1", 8188, False)), \
                 patch("nodes.mobile_gallery.get_local_lan_ips", return_value=["192.168.178.42"]):
                info_priv = _json_body(asyncio.run(mg.handle_mobile_pairing_info(_make_request(remote="127.0.0.1", csrf_token=get_csrf_token()))))
                self.assertFalse(info_priv["is_exposed"])
                self.assertTrue(info_priv["pairing_urls"][0].startswith("http://192.168.178.42:8188/saturnnodes/mobile?token="))

            with patch("nodes.mobile_gallery._get_listen_info", return_value=("0.0.0.0", 9000, True)), \
                 patch("nodes.mobile_gallery.get_local_lan_ips", return_value=["192.168.178.42"]):
                info_exp = _json_body(asyncio.run(mg.handle_mobile_pairing_info(_make_request(remote="127.0.0.1", csrf_token=get_csrf_token()))))
                self.assertTrue(info_exp["is_exposed"])
                self.assertEqual(info_exp["port"], 9000)

    def test_route_registration(self):
        registered = []

        class _Routes:
            def get(self, p):
                def _reg(fn):
                    registered.append(("GET", p))
                    return fn
                return _reg

            def post(self, p):
                def _reg(fn):
                    registered.append(("POST", p))
                    return fn
                return _reg

        orig_flag = mg._ROUTES_REGISTERED
        mg._ROUTES_REGISTERED = False
        try:
            mg.setup_mobile_gallery_routes(SimpleNamespace(routes=_Routes()))
        finally:
            mg._ROUTES_REGISTERED = orig_flag

        paths = {p for _, p in registered}
        self.assertIn("/saturnnodes/mobile", paths)
        self.assertIn("/saturnnodes/mobile/manifest.json", paths)
        self.assertIn("/saturnnodes/mobile/icon.svg", paths)
        self.assertIn("/saturnnodes/mobile/api/status", paths)
        self.assertIn("/saturnnodes/mobile/api/outputs", paths)
        self.assertIn("/saturnnodes/mobile/api/thumb", paths)
        self.assertIn("/saturnnodes/mobile/api/image", paths)
        self.assertIn("/saturnnodes/mobile/api/prompt", paths)
        self.assertIn("/saturnnodes/mobile/pairing_info", paths)
        self.assertIn("/saturnnodes/mobile/regenerate_token", paths)


if __name__ == "__main__":
    unittest.main()
