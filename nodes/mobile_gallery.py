"""
Mobile Output Gallery & Queue Status PWA backend for ComfyUI-SaturnNodes.

Provides a lightweight, zero-dependency, self-contained Progressive Web App
accessible from a paired phone on the local network:
- Disabled by default (ENABLE_MOBILE_GALLERY=false).
- Persistent URL-safe pairing token + HMAC-SHA256 signing secret stored
  atomically in ComfyUI/user/default/SaturnNodes/mobile_gallery_token.json.
- Initial pairing via /saturnnodes/mobile?token=<T> verifies the token with
  hmac.compare_digest, issues a signed HttpOnly; SameSite=Lax session cookie,
  and 302-redirects to /saturnnodes/mobile to strip the token from the URL bar.
- Strict output/ path confinement on every thumbnail, image, and prompt route.
- Local-only CSRF-authenticated endpoints to view pairing info / QR URLs and
  rotate the token (immediately invalidating all paired devices).
"""

import asyncio
import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import socket
import threading
import time
from urllib.parse import quote

from aiohttp import web

from .utils import (
    atomic_write_json,
    get_env_setting,
    get_or_create_thumbnail,
    get_saturnnodes_user_dir,
    is_authenticated_local_request,
    is_local_request,
    is_safe_path,
    parse_env_bool,
)

SESSION_COOKIE_NAME = "saturn_mobile_session"
SESSION_MAX_AGE_SEC = 30 * 24 * 60 * 60  # 30 days
OUTPUT_CACHE_TTL_SEC = 10.0
IMAGE_EXTENSIONS = frozenset({".png", ".jpg", ".jpeg", ".webp"})
_MIME_TYPES = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
}
_DRIVE_LETTER_RE = re.compile(r"^[A-Za-z]:")
_NON_EXPOSED_HOSTS = frozenset({"", "127.0.0.1", "localhost", "::1"})

_TOKEN_LOCK = threading.RLock()
_INDEX_LOCK = threading.RLock()
_SCAN_IN_FLIGHT: threading.Event | None = None
_OUTPUT_INDEX_CACHE = {
    "base_dir": None,
    "scanned_at": 0.0,
    "items": [],
    "newest_mtime": 0.0,
}
_ROUTES_REGISTERED = False


def is_mobile_gallery_enabled():
    """Returns True only when the operator explicitly opts in."""
    return parse_env_bool(get_env_setting("ENABLE_MOBILE_GALLERY", "false"), default=False)


def _get_token_file_path():
    return os.path.join(get_saturnnodes_user_dir(), "mobile_gallery_token.json")


def _get_mobile_thumbs_dir():
    return os.path.join(get_saturnnodes_user_dir(), "mobile_thumbnails")


def _generate_token_record():
    return {
        "token": secrets.token_urlsafe(24),  # exactly 32 URL-safe chars
        "secret": secrets.token_hex(32),     # 64 hex chars (256-bit HMAC key)
        "created_at": time.time(),
    }


def _load_token_data(create_if_missing=False):
    """Loads persisted token/secret record; optionally creates it atomically."""
    path = _get_token_file_path()
    with _TOKEN_LOCK:
        if os.path.isfile(path):
            try:
                with open(path, "r", encoding="utf-8") as handle:
                    data = json.load(handle)
                if (
                    isinstance(data, dict)
                    and isinstance(data.get("token"), str)
                    and len(data["token"]) >= 16
                    and isinstance(data.get("secret"), str)
                    and len(data["secret"]) >= 32
                ):
                    return data
            except Exception as exc:
                print(f"[SaturnNodes Mobile] Failed reading token file: {exc}")
        if not create_if_missing:
            return None
        record = _generate_token_record()
        atomic_write_json(path, record, indent=2)
        return record


def rotate_pairing_token():
    """Atomically rotates both token and HMAC signing secret, invalidating all cookies."""
    path = _get_token_file_path()
    with _TOKEN_LOCK:
        record = _generate_token_record()
        atomic_write_json(path, record, indent=2)
        return record


def _sign_session_payload(payload, secret_hex):
    return hmac.new(
        secret_hex.encode("utf-8"),
        payload.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()


def create_session_cookie_value(secret_hex, max_age_sec=SESSION_MAX_AGE_SEC):
    expires_at = int(time.time()) + int(max_age_sec)
    nonce = secrets.token_urlsafe(12)
    payload = f"v1.{expires_at}.{nonce}"
    sig = _sign_session_payload(payload, secret_hex)
    return f"{payload}.{sig}"


def verify_session_cookie_value(cookie_val, secret_hex):
    if not cookie_val or not isinstance(cookie_val, str) or not secret_hex:
        return False
    parts = cookie_val.split(".")
    if len(parts) != 4 or parts[0] != "v1":
        return False
    try:
        expires_at = int(parts[1])
    except (TypeError, ValueError):
        return False
    if expires_at <= int(time.time()):
        return False
    payload = f"{parts[0]}.{parts[1]}.{parts[2]}"
    expected = _sign_session_payload(payload, secret_hex)
    try:
        return hmac.compare_digest(parts[3].encode("utf-8"), expected.encode("utf-8"))
    except Exception:
        return False


def _match_pairing_token(candidate):
    if not candidate or not isinstance(candidate, str):
        return None
    with _TOKEN_LOCK:
        data = _load_token_data(create_if_missing=True)
        if not data:
            return None
        try:
            if hmac.compare_digest(candidate.encode("utf-8"), data["token"].encode("utf-8")):
                return data
        except Exception:
            return None
        return None


def _has_valid_session_cookie(request):
    cookies = getattr(request, "cookies", None) or {}
    cookie_val = cookies.get(SESSION_COOKIE_NAME)
    if not cookie_val:
        return False
    data = _load_token_data(create_if_missing=False)
    if not data:
        return False
    return verify_session_cookie_value(cookie_val, data["secret"])


def _is_mobile_request_authorized(request):
    if is_local_request(request):
        return True
    return _has_valid_session_cookie(request)


def _get_listen_info():
    """Safely inspects ComfyUI CLI args to determine listen address & port."""
    listen_address = "127.0.0.1"
    port = 8188
    try:
        from comfy.cli_args import args as cli_args
        raw_listen = getattr(cli_args, "listen", None)
        if isinstance(raw_listen, str) and raw_listen.strip():
            listen_address = raw_listen.strip()
        raw_port = getattr(cli_args, "port", None)
        if raw_port is not None:
            parsed_port = int(raw_port)
            if 1 <= parsed_port <= 65535:
                port = parsed_port
    except Exception:
        pass
    parts = [p.strip().strip("[]").lower() for p in listen_address.split(",") if p.strip()]
    is_exposed = any(p not in _NON_EXPOSED_HOSTS for p in parts)
    return listen_address, port, is_exposed


def get_local_lan_ips():
    """Returns deduplicated non-loopback LAN IPv4 addresses without blocking DNS."""
    candidates = []

    # Enumerate local IPv4 addresses bound to hostname interfaces
    try:
        hostname = socket.gethostname()
        infos = socket.getaddrinfo(hostname, None, socket.AF_INET, socket.SOCK_STREAM)
        for info in infos:
            ip_str = info[4][0]
            try:
                ip_obj = ipaddress.ip_address(ip_str)
            except ValueError:
                continue
            if (
                isinstance(ip_obj, ipaddress.IPv4Address)
                and not ip_obj.is_loopback
                and not ip_obj.is_link_local
                and not ip_obj.is_unspecified
            ):
                norm = str(ip_obj)
                if norm not in candidates:
                    candidates.append(norm)
    except OSError:
        pass

    def _rank(ip_str):
        try:
            ip_obj = ipaddress.ip_address(ip_str)
            if ip_obj.is_private:
                # Prefer typical home/office LAN ranges (192.168.x.x, then 10.x.x.x)
                # over 172.16-31.x.x where WSL / Hyper-V / Docker virtual adapters live.
                if ip_str.startswith("192.168."):
                    tier = 0
                elif ip_str.startswith("10."):
                    tier = 1
                else:
                    tier = 2
            else:
                tier = 3
        except ValueError:
            tier = 4
        return (tier, ip_str)

    candidates.sort(key=_rank)
    return candidates


def _build_pairing_payload():
    enabled = is_mobile_gallery_enabled()
    listen_address, port, is_exposed = _get_listen_info()
    local_ips = get_local_lan_ips()
    local_url = f"http://127.0.0.1:{port}/saturnnodes/mobile"
    if not enabled:
        return {
            "enabled": False,
            "token": "",
            "port": port,
            "listen_address": listen_address,
            "is_exposed": is_exposed,
            "local_ips": local_ips,
            "pairing_urls": [],
            "local_url": local_url,
        }
    record = _load_token_data(create_if_missing=True)
    token = record["token"]
    pairing_urls = [
        f"http://{ip}:{port}/saturnnodes/mobile?token={quote(token, safe='')}"
        for ip in local_ips
    ]
    return {
        "enabled": True,
        "token": token,
        "port": port,
        "listen_address": listen_address,
        "is_exposed": is_exposed,
        "local_ips": local_ips,
        "pairing_urls": pairing_urls,
        "local_url": local_url,
    }


def _get_output_directory():
    import folder_paths
    return os.path.abspath(os.path.realpath(folder_paths.get_output_directory()))


def invalidate_output_cache():
    with _INDEX_LOCK:
        _OUTPUT_INDEX_CACHE["base_dir"] = None
        _OUTPUT_INDEX_CACHE["scanned_at"] = 0.0
        _OUTPUT_INDEX_CACHE["items"] = []
        _OUTPUT_INDEX_CACHE["newest_mtime"] = 0.0


def _scan_output_images(output_dir):
    items = []
    newest_mtime = 0.0
    if not os.path.isdir(output_dir):
        return items, newest_mtime

    stack = [output_dir]
    base_prefix_len = len(output_dir.rstrip("\\/")) + 1
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as it:
                for entry in it:
                    try:
                        if entry.is_symlink():
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(entry.path)
                            continue
                        if not entry.is_file(follow_symlinks=False):
                            continue
                        name = entry.name
                        ext = os.path.splitext(name)[1].lower()
                        if ext not in IMAGE_EXTENSIONS:
                            continue
                        st = entry.stat(follow_symlinks=False)
                        full_path = entry.path
                        rel_path = os.path.relpath(full_path, output_dir).replace("\\", "/")
                        if "/" in rel_path:
                            subfolder = rel_path.rsplit("/", 1)[0]
                        else:
                            subfolder = ""
                        mtime = float(st.st_mtime)
                        if mtime > newest_mtime:
                            newest_mtime = mtime
                        items.append({
                            "path": rel_path,
                            "name": name,
                            "subfolder": subfolder,
                            "mtime": mtime,
                            "size": int(st.st_size),
                        })
                    except OSError:
                        continue
        except OSError:
            continue

    items.sort(key=lambda item: (item["mtime"], item["path"]), reverse=True)
    return items, newest_mtime


def _get_cached_outputs(force=False):
    global _SCAN_IN_FLIGHT
    output_dir = _get_output_directory()
    while True:
        now = time.monotonic()
        wait_event = None
        with _INDEX_LOCK:
            cache_valid = (
                not force
                and _OUTPUT_INDEX_CACHE["base_dir"] == output_dir
                and (now - _OUTPUT_INDEX_CACHE["scanned_at"]) < OUTPUT_CACHE_TTL_SEC
            )
            if cache_valid:
                return _OUTPUT_INDEX_CACHE["items"], _OUTPUT_INDEX_CACHE["newest_mtime"]
            if _SCAN_IN_FLIGHT is not None:
                wait_event = _SCAN_IN_FLIGHT
            else:
                _SCAN_IN_FLIGHT = threading.Event()
                my_event = _SCAN_IN_FLIGHT

        if wait_event is not None:
            # Coalesce concurrent callers onto the in-flight scan (AUD-025)
            wait_event.wait(timeout=30.0)
            force = False
            continue

        try:
            items, newest_mtime = _scan_output_images(output_dir)
            with _INDEX_LOCK:
                _OUTPUT_INDEX_CACHE["base_dir"] = output_dir
                _OUTPUT_INDEX_CACHE["scanned_at"] = time.monotonic()
                _OUTPUT_INDEX_CACHE["items"] = items
                _OUTPUT_INDEX_CACHE["newest_mtime"] = newest_mtime
            return items, newest_mtime
        finally:
            with _INDEX_LOCK:
                if _SCAN_IN_FLIGHT is my_event:
                    _SCAN_IN_FLIGHT = None
                my_event.set()


def _resolve_output_file(rel_path):
    """Confines a relative path strictly inside ComfyUI's output directory."""
    if not rel_path or not isinstance(rel_path, str):
        return None, (400, "Missing path parameter")
    if "\x00" in rel_path:
        return None, (403, "Forbidden path")

    raw = rel_path.strip()
    if not raw:
        return None, (400, "Missing path parameter")
    if raw.startswith(("/", "\\")) or _DRIVE_LETTER_RE.match(raw):
        return None, (403, "Forbidden: absolute paths are not allowed")

    normalized = raw.replace("\\", "/")
    parts = normalized.split("/")
    if any(part in ("..", "") for part in parts):
        return None, (403, "Forbidden: invalid path")

    output_dir = _get_output_directory()
    candidate = os.path.join(output_dir, *parts)
    if not is_safe_path(candidate, [output_dir]):
        return None, (403, "Forbidden: path escapes output directory")

    abs_candidate = os.path.abspath(os.path.realpath(candidate))
    if abs_candidate == output_dir:
        return None, (403, "Forbidden path")

    ext = os.path.splitext(abs_candidate)[1].lower()
    if ext not in IMAGE_EXTENSIONS:
        return None, (403, "Forbidden: unsupported file type")

    if not os.path.isfile(abs_candidate):
        return None, (404, "File not found")

    return abs_candidate, None


def _get_queue_and_pause_status(prompt_server=None, pause_mgr=None):
    running_count = 0
    pending_count = 0
    try:
        if prompt_server is None:
            from server import PromptServer
            prompt_server = getattr(PromptServer, "instance", None)
        queue = getattr(prompt_server, "prompt_queue", None) if prompt_server is not None else None
        if queue is not None:
            # Avoid get_current_queue() whenever possible because it deep-copies
            # every queued workflow dict under queue.mutex.
            get_volatile = getattr(queue, "get_current_queue_volatile", None)
            if callable(get_volatile):
                res = get_volatile()
                if isinstance(res, tuple) and len(res) >= 2:
                    running_count = len(res[0]) if hasattr(res[0], "__len__") else 0
                    pending_count = len(res[1]) if hasattr(res[1], "__len__") else 0
            elif hasattr(queue, "currently_running") or hasattr(queue, "queue"):
                mutex = getattr(queue, "mutex", None)
                if mutex is not None:
                    with mutex:
                        running_count = len(getattr(queue, "currently_running", {}) or {})
                        pending_count = len(getattr(queue, "queue", []) or [])
                else:
                    running_count = len(getattr(queue, "currently_running", {}) or {})
                    pending_count = len(getattr(queue, "queue", []) or [])
            else:
                get_current = getattr(queue, "get_current_queue", None)
                if callable(get_current):
                    res = get_current()
                    if isinstance(res, tuple) and len(res) >= 2:
                        running_count = len(res[0]) if hasattr(res[0], "__len__") else 0
                        pending_count = len(res[1]) if hasattr(res[1], "__len__") else 0
    except Exception:
        running_count = 0
        pending_count = 0

    paused = False
    pause_mode = "after_finish"
    waiting = False
    try:
        if pause_mgr is None:
            from .queue_control import pause_manager as pause_mgr
        if pause_mgr is not None:
            paused = bool(getattr(pause_mgr, "paused", False))
            pause_mode = str(getattr(pause_mgr, "mode", "after_finish") or "after_finish")
            waiting = bool(getattr(pause_mgr, "is_waiting", False))
    except Exception:
        pass

    return {
        "running": max(0, int(running_count)),
        "pending": max(0, int(pending_count)),
        "total_remaining": max(0, int(running_count) + int(pending_count)),
        "paused": paused,
        "pause_mode": pause_mode,
        "waiting": waiting,
    }


def _safe_download_filename(name):
    cleaned = os.path.basename(str(name or "image.png"))
    cleaned = re.sub(r'[^A-Za-z0-9._ -]+', "_", cleaned).strip()
    return cleaned or "image.png"


def _get_manifest_dict():
    return {
        "name": "Saturn Outputs",
        "short_name": "Saturn",
        "description": "Mobile output gallery and live queue status for ComfyUI-SaturnNodes.",
        "start_url": "/saturnnodes/mobile",
        "scope": "/saturnnodes/mobile",
        "display": "standalone",
        "background_color": "#111215",
        "theme_color": "#111215",
        "icons": [
            {
                "src": "/saturnnodes/mobile/icon.svg",
                "sizes": "any",
                "type": "image/svg+xml",
                "purpose": "any maskable",
            }
        ],
    }


SATURN_ICON_SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128">
  <rect width="128" height="128" rx="28" fill="#111215"/>
  <defs>
    <linearGradient id="sg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#fbbf24"/>
      <stop offset="100%" stop-color="#b45309"/>
    </linearGradient>
  </defs>
  <ellipse cx="64" cy="64" rx="48" ry="15" transform="rotate(-22 64 64)" fill="none" stroke="#f59e0b" stroke-width="6" opacity="0.45"/>
  <circle cx="64" cy="64" r="28" fill="url(#sg)"/>
  <path d="M19 80 A48 15 -22 0 0 109 48" fill="none" stroke="#fde68a" stroke-width="6" stroke-linecap="round"/>
</svg>
"""


DISABLED_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#111215">
<title>Saturn Outputs — Disabled</title>
<style>
  html, body { margin: 0; height: 100%; background: #111215; color: #f4f4f5; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  body { display: flex; align-items: center; justify-content: center; padding: 24px; box-sizing: border-box; }
  .card { max-width: 380px; width: 100%; background: #181a1f; border: 1px solid #272a33; border-radius: 16px; padding: 28px 24px; text-align: center; }
  .title { font-size: 18px; font-weight: 600; margin: 12px 0 8px; }
  .desc { font-size: 14px; line-height: 1.5; color: #a1a1aa; margin: 0; }
  .badge { display: inline-block; width: 48px; height: 48px; border-radius: 12px; background: rgba(245, 158, 11, 0.14); color: #fbbf24; line-height: 48px; font-size: 22px; font-weight: 700; }
</style>
</head>
<body>
  <div class="card">
    <div class="badge">S</div>
    <div class="title">Mobile Gallery Disabled</div>
    <p class="desc">Enable Mobile Gallery in ComfyUI Settings -&gt; SaturnNodes -&gt; Mobile Gallery to use this page.</p>
  </div>
</body>
</html>
"""


PAIRING_REQUIRED_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#111215">
<meta name="referrer" content="no-referrer">
<title>Saturn Outputs — Pairing Required</title>
<style>
  html, body { margin: 0; height: 100%; background: #111215; color: #f4f4f5; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  body { display: flex; align-items: center; justify-content: center; padding: 24px; box-sizing: border-box; }
  .card { max-width: 380px; width: 100%; background: #181a1f; border: 1px solid #272a33; border-radius: 16px; padding: 28px 24px; text-align: center; box-shadow: 0 18px 48px rgba(0,0,0,0.45); }
  .icon { width: 56px; height: 56px; border-radius: 14px; margin: 0 auto 14px; display: block; }
  .title { font-size: 19px; font-weight: 600; margin: 0 0 8px; }
  .desc { font-size: 14px; line-height: 1.55; color: #a1a1aa; margin: 0; }
  .hint { margin-top: 16px; padding: 10px 12px; border-radius: 10px; background: #111215; border: 1px solid #272a33; font-size: 12px; color: #d4d4d8; }
</style>
</head>
<body>
  <div class="card">
    <img class="icon" src="/saturnnodes/mobile/icon.svg" alt="Saturn Outputs">
    <h1 class="title">Pairing Required</h1>
    <p class="desc">Scan the QR code in ComfyUI Settings -&gt; SaturnNodes -&gt; Mobile Gallery to pair this device.</p>
    <div class="hint">If this device was previously paired, the token may have been regenerated.</div>
  </div>
</body>
</html>
"""


PWA_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Saturn">
<meta name="mobile-web-app-capable" content="yes">
<meta name="theme-color" content="#111215">
<meta name="referrer" content="no-referrer">
<title>Saturn Outputs</title>
<link rel="manifest" href="/saturnnodes/mobile/manifest.json">
<link rel="icon" type="image/svg+xml" href="/saturnnodes/mobile/icon.svg">
<link rel="apple-touch-icon" href="/saturnnodes/mobile/icon.svg">
<style>
  :root {
    color-scheme: dark;
    --bg: #111215;
    --surface: #181a1f;
    --surface-2: #22252c;
    --border: #2b2f38;
    --text: #f4f4f5;
    --muted: #a1a1aa;
    --accent: #f59e0b;
    --ok: #22c55e;
    --paused: #f97316;
    --err: #ef4444;
  }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    min-height: 100%;
    overscroll-behavior-y: contain;
  }
  .topbar {
    position: sticky;
    top: 0;
    z-index: 20;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: calc(10px + env(safe-area-inset-top)) calc(12px + env(safe-area-inset-right)) 10px calc(12px + env(safe-area-inset-left));
    background: rgba(17, 18, 21, 0.88);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .brand img {
    width: 24px;
    height: 24px;
    border-radius: 6px;
    flex-shrink: 0;
  }
  .status-pill {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 6px 12px;
    border-radius: 999px;
    background: var(--surface);
    border: 1px solid var(--border);
    font-size: 13px;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 68vw;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--muted);
    flex-shrink: 0;
  }
  .status-pill.is-running .dot { background: var(--ok); box-shadow: 0 0 0 4px rgba(34, 197, 94, 0.18); animation: pulse 1.6s ease-in-out infinite; }
  .status-pill.is-paused .dot { background: var(--paused); }
  .status-pill.is-error .dot { background: var(--err); }
  @keyframes pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.45; }
  }
  .icon-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 36px;
    height: 36px;
    border-radius: 10px;
    background: var(--surface);
    border: 1px solid var(--border);
    color: var(--text);
    font-size: 17px;
    cursor: pointer;
    flex-shrink: 0;
  }
  .icon-btn:active { background: var(--surface-2); transform: scale(0.96); }
  .icon-btn.is-spinning svg { animation: spin 0.7s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }

  main {
    padding: 10px calc(10px + env(safe-area-inset-right)) calc(20px + env(safe-area-inset-bottom)) calc(10px + env(safe-area-inset-left));
  }
  .meta-line {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 12px;
    color: var(--muted);
    padding: 2px 2px 10px;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
  @media (min-width: 600px) {
    .grid { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
  }
  @media (min-width: 920px) {
    .grid { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
  }
  .tile {
    position: relative;
    aspect-ratio: 1 / 1;
    border-radius: 12px;
    overflow: hidden;
    background: var(--surface);
    border: 1px solid rgba(255, 255, 255, 0.06);
    padding: 0;
    cursor: pointer;
    display: block;
    width: 100%;
  }
  .tile:active { transform: scale(0.985); }
  .tile img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .gen-badge {
    position: absolute;
    right: 6px;
    bottom: 6px;
    padding: 2px 6px;
    border-radius: 6px;
    background: rgba(17, 18, 21, 0.78);
    border: 1px solid rgba(255, 255, 255, 0.14);
    color: #fde68a;
    font-size: 11px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    backdrop-filter: blur(6px);
    -webkit-backdrop-filter: blur(6px);
    pointer-events: none;
  }
  .empty, .footer-note {
    text-align: center;
    color: var(--muted);
    font-size: 14px;
    padding: 28px 16px;
  }
  .load-more-btn {
    display: block;
    margin: 12px auto 4px;
    padding: 10px 18px;
    border-radius: 10px;
    background: var(--surface);
    border: 1px solid var(--border);
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }
  .sentinel { height: 24px; }

  .lightbox {
    position: fixed;
    inset: 0;
    z-index: 100;
    background: rgba(9, 10, 12, 0.98);
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    height: 100vh;
    height: 100dvh;
    padding-top: env(safe-area-inset-top);
    padding-bottom: env(safe-area-inset-bottom);
  }
  .lightbox[hidden] { display: none; }
  .lb-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px calc(12px + env(safe-area-inset-right)) 8px calc(12px + env(safe-area-inset-left));
  }
  .lb-counter { font-size: 13px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .lb-stage {
    position: relative;
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 4px 12px;
    touch-action: pan-y;
    overflow: hidden;
  }
  .lb-stage img {
    max-width: 100%;
    max-height: 100%;
    width: auto;
    height: auto;
    object-fit: contain;
    border-radius: 6px;
    user-select: none;
    -webkit-user-drag: none;
  }
  .nav-btn {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    width: 40px;
    height: 52px;
    border-radius: 12px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(24, 26, 31, 0.72);
    color: var(--text);
    font-size: 22px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
  }
  .nav-btn.prev { left: 10px; }
  .nav-btn.next { right: 10px; }
  .nav-btn:disabled { opacity: 0.25; cursor: default; }
  .lb-bottom {
    padding: 10px calc(12px + env(safe-area-inset-right)) 12px calc(12px + env(safe-area-inset-left));
    border-top: 1px solid rgba(255, 255, 255, 0.08);
    background: rgba(17, 18, 21, 0.94);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .lb-info {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .lb-name {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .lb-sub {
    font-size: 12px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .lb-prompt-box {
    max-height: 110px;
    overflow-y: auto;
    padding: 8px 10px;
    border-radius: 8px;
    background: var(--surface);
    border: 1px solid var(--border);
    font-size: 12px;
    line-height: 1.45;
    color: #e4e4e7;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .lb-prompt-box[hidden] { display: none; }
  .lb-actions {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }
  .btn {
    flex: 1 1 0;
    min-width: 104px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-height: 40px;
    padding: 8px 12px;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
    text-decoration: none;
    cursor: pointer;
  }
  .btn.primary {
    background: rgba(245, 158, 11, 0.16);
    border-color: rgba(245, 158, 11, 0.45);
    color: #fde68a;
  }
  .btn:active { background: var(--surface-2); }
</style>
</head>
<body>
  <header class="topbar">
    <div class="brand">
      <img src="/saturnnodes/mobile/icon.svg" alt="">
      <div id="status-pill" class="status-pill">
        <span class="dot"></span>
        <span id="status-text">Connecting...</span>
      </div>
    </div>
    <button id="refresh-btn" class="icon-btn" type="button" aria-label="Refresh gallery" title="Refresh">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
    </button>
  </header>

  <main>
    <div class="meta-line">
      <span id="total-label">Loading outputs...</span>
      <span id="sync-label"></span>
    </div>
    <div id="grid" class="grid"></div>
    <div id="empty-state" class="empty" hidden>No output images found yet.</div>
    <button id="load-more-btn" class="load-more-btn" type="button" hidden>Load more</button>
    <div id="sentinel" class="sentinel"></div>
  </main>

  <div id="lightbox" class="lightbox" hidden role="dialog" aria-modal="true" aria-label="Image preview">
    <div class="lb-top">
      <span id="lb-counter" class="lb-counter"></span>
      <button id="lb-close" class="icon-btn" type="button" aria-label="Close preview">&times;</button>
    </div>
    <div id="lb-stage" class="lb-stage">
      <button id="lb-prev" class="nav-btn prev" type="button" aria-label="Previous image">&#8249;</button>
      <img id="lb-img" alt="">
      <button id="lb-next" class="nav-btn next" type="button" aria-label="Next image">&#8250;</button>
    </div>
    <div class="lb-bottom">
      <div class="lb-info">
        <div id="lb-name" class="lb-name"></div>
        <div id="lb-sub" class="lb-sub"></div>
      </div>
      <div id="lb-prompt-box" class="lb-prompt-box" hidden></div>
      <div class="lb-actions">
        <button id="lb-copy" class="btn primary" type="button">Copy Prompt</button>
        <button id="lb-toggle-prompt" class="btn" type="button">Prompt</button>
        <a id="lb-download" class="btn" href="#" download>Download</a>
      </div>
    </div>
  </div>

<script>
(function() {
  "use strict";

  var PAGE_SIZE = 40;
  var POLL_MS = 3000;

  var items = [];
  var knownPaths = new Set();
  var totalOutputs = 0;
  var hasMore = false;
  var isLoadingPage = false;
  var lastNewestMtime = 0;
  var lastTotalCount = -1;
  var currentIndex = -1;
  var pollTimer = null;
  var promptCache = new Map();
  var activePromptReq = 0;
  var touchStartX = 0;
  var touchStartY = 0;

  var statusPill = document.getElementById("status-pill");
  var statusText = document.getElementById("status-text");
  var refreshBtn = document.getElementById("refresh-btn");
  var totalLabel = document.getElementById("total-label");
  var syncLabel = document.getElementById("sync-label");
  var grid = document.getElementById("grid");
  var emptyState = document.getElementById("empty-state");
  var loadMoreBtn = document.getElementById("load-more-btn");
  var sentinel = document.getElementById("sentinel");

  var lightbox = document.getElementById("lightbox");
  var lbCounter = document.getElementById("lb-counter");
  var lbClose = document.getElementById("lb-close");
  var lbStage = document.getElementById("lb-stage");
  var lbPrev = document.getElementById("lb-prev");
  var lbNext = document.getElementById("lb-next");
  var lbImg = document.getElementById("lb-img");
  var lbName = document.getElementById("lb-name");
  var lbSub = document.getElementById("lb-sub");
  var lbPromptBox = document.getElementById("lb-prompt-box");
  var lbCopy = document.getElementById("lb-copy");
  var lbTogglePrompt = document.getElementById("lb-toggle-prompt");
  var lbDownload = document.getElementById("lb-download");

  function formatDuration(sec) {
    if (typeof sec !== "number" || !isFinite(sec) || sec < 0) return "";
    if (sec < 60) return sec < 10 ? sec.toFixed(1) + "s" : Math.round(sec) + "s";
    var total = Math.round(sec);
    var m = Math.floor(total / 60);
    var s = total % 60;
    if (m >= 60) {
      var h = Math.floor(m / 60);
      return h + "h " + (m % 60) + "m";
    }
    return m + "m " + (s < 10 ? "0" : "") + s + "s";
  }

  function formatDate(mtime) {
    if (!mtime) return "";
    try {
      return new Date(mtime * 1000).toLocaleString();
    } catch (_) {
      return "";
    }
  }

  function formatBytes(bytes) {
    if (typeof bytes !== "number" || bytes <= 0) return "";
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  }

  function makeTile(item, idx) {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tile";
    btn.setAttribute("aria-label", item.name || "Output image");
    btn.dataset.index = String(idx);

    var img = document.createElement("img");
    img.loading = "lazy";
    img.decoding = "async";
    img.alt = item.name || "";
    img.src = "/saturnnodes/mobile/api/thumb?path=" + encodeURIComponent(item.path) + "&size=360";
    btn.appendChild(img);

    if (typeof item.gen_time === "number" && isFinite(item.gen_time)) {
      var badge = document.createElement("span");
      badge.className = "gen-badge";
      badge.textContent = formatDuration(item.gen_time);
      btn.appendChild(badge);
    }

    btn.addEventListener("click", function() {
      openLightbox(Number(btn.dataset.index));
    });
    return btn;
  }

  function reindexTiles() {
    var children = grid.children;
    for (var i = 0; i < children.length; i++) {
      children[i].dataset.index = String(i);
    }
  }

  function updateSummary() {
    totalLabel.textContent = totalOutputs === 1 ? "1 image" : totalOutputs + " images";
    emptyState.hidden = items.length > 0 || isLoadingPage;
    loadMoreBtn.hidden = !hasMore;
  }

  function renderFullGrid() {
    grid.textContent = "";
    var frag = document.createDocumentFragment();
    for (var i = 0; i < items.length; i++) {
      frag.appendChild(makeTile(items[i], i));
    }
    grid.appendChild(frag);
    updateSummary();
  }

  async function fetchJson(url) {
    var res = await fetch(url, { credentials: "same-origin", cache: "no-store" });
    if (res.status === 401) {
      window.location.reload();
      throw new Error("Unauthorized");
    }
    if (res.status === 403) {
      syncLabel.textContent = "Gallery disabled";
      throw new Error("Forbidden");
    }
    if (!res.ok) throw new Error("HTTP " + res.status);
    return res.json();
  }

  async function loadOutputs(reset) {
    if (isLoadingPage) return;
    isLoadingPage = true;
    if (reset) refreshBtn.classList.add("is-spinning");
    try {
      var offset = reset ? 0 : items.length;
      var data = await fetchJson("/saturnnodes/mobile/api/outputs?offset=" + offset + "&limit=" + PAGE_SIZE);
      var newItems = Array.isArray(data.items) ? data.items : [];
      totalOutputs = typeof data.total === "number" ? data.total : newItems.length;
      hasMore = Boolean(data.has_more);

      if (reset) {
        items = [];
        knownPaths.clear();
        for (var r = 0; r < newItems.length; r++) {
          items.push(newItems[r]);
          knownPaths.add(newItems[r].path);
        }
        if (items.length > 0) {
          lastNewestMtime = Math.max(lastNewestMtime, items[0].mtime || 0);
        }
        lastTotalCount = totalOutputs;
        currentIndex = lightbox.hidden ? -1 : currentIndex;
        renderFullGrid();
      } else {
        var frag = document.createDocumentFragment();
        for (var i = 0; i < newItems.length; i++) {
          if (knownPaths.has(newItems[i].path)) continue;
          knownPaths.add(newItems[i].path);
          var idx = items.length;
          items.push(newItems[i]);
          frag.appendChild(makeTile(newItems[i], idx));
        }
        grid.appendChild(frag);
        updateSummary();
      }
      syncLabel.textContent = "Updated " + new Date().toLocaleTimeString();
    } catch (err) {
      syncLabel.textContent = "Load failed";
    } finally {
      isLoadingPage = false;
      refreshBtn.classList.remove("is-spinning");
      updateSummary();
    }
  }

  async function refreshTop() {
    if (isLoadingPage) return;
    try {
      var data = await fetchJson("/saturnnodes/mobile/api/outputs?offset=0&limit=" + PAGE_SIZE);
      var topItems = Array.isArray(data.items) ? data.items : [];
      var newTotal = typeof data.total === "number" ? data.total : totalOutputs;
      var toPrepend = [];
      for (var i = 0; i < topItems.length; i++) {
        if (!knownPaths.has(topItems[i].path)) {
          toPrepend.push(topItems[i]);
        }
      }
      if (toPrepend.length > 0 && toPrepend.length < PAGE_SIZE && newTotal >= totalOutputs) {
        var openPath = (!lightbox.hidden && currentIndex >= 0 && items[currentIndex]) ? items[currentIndex].path : null;
        var frag = document.createDocumentFragment();
        for (var j = 0; j < toPrepend.length; j++) {
          knownPaths.add(toPrepend[j].path);
          frag.appendChild(makeTile(toPrepend[j], j));
        }
        items = toPrepend.concat(items);
        grid.insertBefore(frag, grid.firstChild);
        reindexTiles();
        totalOutputs = newTotal;
        hasMore = items.length < totalOutputs;
        if (openPath) {
          var found = items.findIndex(function(x) { return x.path === openPath; });
          if (found >= 0) {
            currentIndex = found;
            lbCounter.textContent = (currentIndex + 1) + " / " + Math.max(totalOutputs, items.length);
          }
        }
        if (items.length > 0) lastNewestMtime = Math.max(lastNewestMtime, items[0].mtime || 0);
        lastTotalCount = newTotal;
        updateSummary();
      } else if (newTotal !== totalOutputs || toPrepend.length >= PAGE_SIZE) {
        if (lightbox.hidden) {
          await loadOutputs(true);
        } else {
          totalOutputs = newTotal;
          lastTotalCount = newTotal;
          updateSummary();
        }
      }
    } catch (_) {}
  }

  function renderStatus(data) {
    var rem = Number(data.total_remaining || 0);
    statusPill.classList.remove("is-running", "is-paused", "is-error");
    if (data.paused) {
      statusPill.classList.add("is-paused");
      statusText.textContent = rem > 0 ? "Paused \u2022 " + rem + " left" : "Paused";
    } else if (rem > 0) {
      statusPill.classList.add("is-running");
      statusText.textContent = "Generating \u2022 " + rem + " left";
    } else {
      statusText.textContent = "Idle";
    }
  }

  async function pollStatus() {
    if (document.hidden) return;
    try {
      var data = await fetchJson("/saturnnodes/mobile/api/status");
      renderStatus(data);
      var newest = Number(data.newest_mtime || 0);
      var total = Number(data.total_outputs || 0);
      if (lastTotalCount >= 0 && (newest > lastNewestMtime || total !== lastTotalCount)) {
        lastNewestMtime = newest;
        lastTotalCount = total;
        await refreshTop();
      } else if (lastTotalCount < 0) {
        lastNewestMtime = newest;
        lastTotalCount = total;
      }
    } catch (_) {
      statusPill.classList.remove("is-running", "is-paused");
      statusPill.classList.add("is-error");
      statusText.textContent = "Offline";
    }
  }

  function startPolling() {
    stopPolling();
    if (!document.hidden) {
      pollStatus();
      pollTimer = window.setInterval(pollStatus, POLL_MS);
    }
  }

  function stopPolling() {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function fetchPromptMeta(itemPath) {
    if (promptCache.has(itemPath)) return promptCache.get(itemPath);
    var data = await fetchJson("/saturnnodes/mobile/api/prompt?path=" + encodeURIComponent(itemPath));
    promptCache.set(itemPath, data);
    if (promptCache.size > 150) {
      var oldestKey = promptCache.keys().next().value;
      promptCache.delete(oldestKey);
    }
    return data;
  }

  function buildSubText(item, meta) {
    var parts = [];
    if (meta && meta.width > 0 && meta.height > 0) parts.push(meta.width + "\u00d7" + meta.height);
    var sizeStr = formatBytes(item.size);
    if (sizeStr) parts.push(sizeStr);
    if (typeof item.gen_time === "number" && isFinite(item.gen_time)) parts.push(formatDuration(item.gen_time));
    var dateStr = formatDate(item.mtime);
    if (dateStr) parts.push(dateStr);
    return parts.join(" \u2022 ");
  }

  function updateLightboxView() {
    if (currentIndex < 0 || currentIndex >= items.length) return;
    var item = items[currentIndex];
    var reqId = ++activePromptReq;

    lbImg.src = "/saturnnodes/mobile/api/image?path=" + encodeURIComponent(item.path);
    lbImg.alt = item.name || "";
    lbName.textContent = item.subfolder ? (item.subfolder + "/" + item.name) : item.name;
    lbSub.textContent = buildSubText(item, promptCache.get(item.path));
    lbCounter.textContent = (currentIndex + 1) + " / " + Math.max(totalOutputs, items.length);
    lbDownload.href = "/saturnnodes/mobile/api/image?path=" + encodeURIComponent(item.path) + "&download=1";
    lbDownload.download = item.name || "image.png";
    lbCopy.textContent = "Copy Prompt";
    lbPrev.disabled = currentIndex <= 0;
    lbNext.disabled = currentIndex >= items.length - 1 && !hasMore;

    if (!lbPromptBox.hidden) {
      var cached = promptCache.get(item.path);
      lbPromptBox.textContent = cached ? (cached.prompt || "No prompt metadata found.") : "Loading prompt...";
    }

    fetchPromptMeta(item.path).then(function(meta) {
      if (reqId !== activePromptReq) return;
      lbSub.textContent = buildSubText(item, meta);
      if (!lbPromptBox.hidden) {
        lbPromptBox.textContent = (meta && meta.prompt) ? meta.prompt : "No prompt metadata found.";
      }
    }).catch(function() {});

    if (currentIndex >= items.length - 4 && hasMore && !isLoadingPage) {
      loadOutputs(false);
    }
  }

  function openLightbox(idx) {
    if (idx < 0 || idx >= items.length) return;
    currentIndex = idx;
    lightbox.hidden = false;
    document.body.style.overflow = "hidden";
    updateLightboxView();
  }

  function closeLightbox() {
    lightbox.hidden = true;
    lbPromptBox.hidden = true;
    document.body.style.overflow = "";
    currentIndex = -1;
    lbImg.removeAttribute("src");
  }

  function stepLightbox(delta) {
    if (lightbox.hidden) return;
    var next = currentIndex + delta;
    if (next < 0 || next >= items.length) return;
    currentIndex = next;
    updateLightboxView();
  }

  async function copyTextSafe(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.top = "-9999px";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    try {
      var copied = document.execCommand("copy");
      if (!copied) {
        throw new Error("execCommand('copy') returned false");
      }
    } finally {
      document.body.removeChild(ta);
    }
  }

  refreshBtn.addEventListener("click", function() {
    loadOutputs(true);
    pollStatus();
  });
  loadMoreBtn.addEventListener("click", function() { loadOutputs(false); });
  lbClose.addEventListener("click", closeLightbox);
  lbPrev.addEventListener("click", function() { stepLightbox(-1); });
  lbNext.addEventListener("click", function() { stepLightbox(1); });

  lbTogglePrompt.addEventListener("click", async function() {
    lbPromptBox.hidden = !lbPromptBox.hidden;
    if (!lbPromptBox.hidden && currentIndex >= 0 && items[currentIndex]) {
      var item = items[currentIndex];
      var cached = promptCache.get(item.path);
      if (cached) {
        lbPromptBox.textContent = cached.prompt || "No prompt metadata found.";
      } else {
        lbPromptBox.textContent = "Loading prompt...";
        try {
          var meta = await fetchPromptMeta(item.path);
          lbPromptBox.textContent = (meta && meta.prompt) ? meta.prompt : "No prompt metadata found.";
        } catch (_) {
          lbPromptBox.textContent = "Failed to load prompt.";
        }
      }
    }
  });

  lbCopy.addEventListener("click", async function() {
    if (currentIndex < 0 || !items[currentIndex]) return;
    var item = items[currentIndex];
    lbCopy.textContent = "Loading...";
    try {
      var meta = await fetchPromptMeta(item.path);
      var prompt = meta && meta.prompt ? String(meta.prompt) : "";
      if (!prompt) {
        lbCopy.textContent = "No Prompt";
      } else {
        await copyTextSafe(prompt);
        lbCopy.textContent = "Copied!";
      }
    } catch (_) {
      lbCopy.textContent = "Copy Failed";
    }
    window.setTimeout(function() {
      if (lbCopy.textContent !== "Copy Prompt") lbCopy.textContent = "Copy Prompt";
    }, 1800);
  });

  document.addEventListener("keydown", function(e) {
    if (lightbox.hidden) return;
    if (e.key === "Escape") closeLightbox();
    else if (e.key === "ArrowLeft") stepLightbox(-1);
    else if (e.key === "ArrowRight") stepLightbox(1);
  });

  lbStage.addEventListener("touchstart", function(e) {
    if (!e.touches || e.touches.length !== 1) return;
    touchStartX = e.touches[0].clientX;
    touchStartY = e.touches[0].clientY;
  }, { passive: true });

  lbStage.addEventListener("touchend", function(e) {
    if (!e.changedTouches || e.changedTouches.length !== 1) return;
    var dx = e.changedTouches[0].clientX - touchStartX;
    var dy = e.changedTouches[0].clientY - touchStartY;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      stepLightbox(dx < 0 ? 1 : -1);
    }
  }, { passive: true });

  document.addEventListener("visibilitychange", function() {
    if (document.hidden) stopPolling();
    else startPolling();
  });

  if ("IntersectionObserver" in window) {
    var io = new IntersectionObserver(function(entries) {
      for (var i = 0; i < entries.length; i++) {
        if (entries[i].isIntersecting && hasMore && !isLoadingPage) {
          loadOutputs(false);
        }
      }
    }, { rootMargin: "320px 0px" });
    io.observe(sentinel);
  }

  loadOutputs(true);
  startPolling();
})();
</script>
</body>
</html>
"""


def _html_response(body, status=200, extra_headers=None):
    headers = {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
    }
    if extra_headers:
        headers.update(extra_headers)
    return web.Response(
        text=body,
        status=status,
        content_type="text/html",
        charset="utf-8",
        headers=headers,
    )


def _disabled_json_response():
    return web.json_response(
        {"error": "Forbidden: Mobile Gallery is disabled in settings"},
        status=403,
        headers={"Cache-Control": "no-store"},
    )


async def handle_mobile_index(request):
    if not is_mobile_gallery_enabled():
        return _html_response(DISABLED_HTML, status=403)

    query = getattr(request, "query", None) or {}
    token = query.get("token")
    if token is not None:
        matched_record = await asyncio.to_thread(_match_pairing_token, token)
        if matched_record is not None:
            cookie_val = create_session_cookie_value(matched_record["secret"], SESSION_MAX_AGE_SEC)
            resp = web.HTTPFound(
                "/saturnnodes/mobile",
                headers={
                    "Cache-Control": "no-store",
                    "Referrer-Policy": "no-referrer",
                },
            )
            resp.set_cookie(
                SESSION_COOKIE_NAME,
                cookie_val,
                max_age=SESSION_MAX_AGE_SEC,
                httponly=True,
                samesite="Lax",
                path="/saturnnodes/mobile",
            )
            return resp
        return _html_response(PAIRING_REQUIRED_HTML, status=401)

    if await asyncio.to_thread(_is_mobile_request_authorized, request):
        return _html_response(PWA_HTML, status=200)
    return _html_response(PAIRING_REQUIRED_HTML, status=401)


async def handle_mobile_manifest(request):
    if not is_mobile_gallery_enabled():
        return _disabled_json_response()
    return web.Response(
        text=json.dumps(_get_manifest_dict(), indent=2),
        status=200,
        content_type="application/manifest+json",
        charset="utf-8",
        headers={"Cache-Control": "public, max-age=3600"},
    )


async def handle_mobile_icon(request):
    if not is_mobile_gallery_enabled():
        return _disabled_json_response()
    return web.Response(
        text=SATURN_ICON_SVG,
        status=200,
        content_type="image/svg+xml",
        charset="utf-8",
        headers={"Cache-Control": "public, max-age=86400"},
    )


async def handle_mobile_status(request):
    if not is_mobile_gallery_enabled():
        return _disabled_json_response()
    if not await asyncio.to_thread(_is_mobile_request_authorized, request):
        return web.json_response({"error": "Unauthorized"}, status=401)

    status = _get_queue_and_pause_status()
    items, newest_mtime = await asyncio.to_thread(_get_cached_outputs)
    status["newest_mtime"] = newest_mtime
    status["total_outputs"] = len(items)
    return web.json_response(status, headers={"Cache-Control": "no-store"})


def _build_mobile_outputs_page(offset, limit):
    items, _newest_mtime = _get_cached_outputs()
    total = len(items)
    page_slice = items[offset : offset + limit]

    get_gen_time = None
    try:
        from .generation_times import get_generation_time as _ggt
        get_gen_time = _ggt
    except Exception:
        pass

    enriched = []
    for entry in page_slice:
        gen_time = None
        if get_gen_time is not None:
            try:
                gen_time = get_gen_time(
                    entry["name"],
                    entry["subfolder"],
                    file_mtime=entry["mtime"],
                )
            except Exception:
                gen_time = None
        enriched.append({
            "path": entry["path"],
            "name": entry["name"],
            "subfolder": entry["subfolder"],
            "mtime": entry["mtime"],
            "size": entry["size"],
            "gen_time": gen_time,
        })

    return {
        "items": enriched,
        "total": total,
        "offset": offset,
        "limit": limit,
        "has_more": (offset + len(enriched)) < total,
    }


async def handle_mobile_outputs(request):
    if not is_mobile_gallery_enabled():
        return _disabled_json_response()
    if not await asyncio.to_thread(_is_mobile_request_authorized, request):
        return web.json_response({"error": "Unauthorized"}, status=401)

    query = getattr(request, "query", None) or {}
    try:
        offset = max(0, int(query.get("offset", 0)))
    except (TypeError, ValueError):
        offset = 0
    try:
        limit = int(query.get("limit", 40))
    except (TypeError, ValueError):
        limit = 40
    limit = max(1, min(200, limit))

    payload = await asyncio.to_thread(_build_mobile_outputs_page, offset, limit)
    return web.json_response(payload, headers={"Cache-Control": "no-store"})


async def handle_mobile_thumb(request):
    if not is_mobile_gallery_enabled():
        return _disabled_json_response()
    if not await asyncio.to_thread(_is_mobile_request_authorized, request):
        return web.json_response({"error": "Unauthorized"}, status=401)

    query = getattr(request, "query", None) or {}
    rel_path = query.get("path", "")
    full_path, err = await asyncio.to_thread(_resolve_output_file, rel_path)
    if err is not None:
        return web.json_response({"error": err[1]}, status=err[0])

    try:
        size = int(query.get("size", 360))
    except (TypeError, ValueError):
        size = 360
    size = max(64, min(1024, size))

    thumb_path = await asyncio.to_thread(
        get_or_create_thumbnail,
        full_path,
        max_size=size,
        max_cached_files=2000,
        thumbs_dir=_get_mobile_thumbs_dir(),
    )
    if not thumb_path or not os.path.isfile(thumb_path):
        return web.json_response({"error": "Failed to generate thumbnail"}, status=500)

    return web.FileResponse(
        thumb_path,
        headers={
            "Content-Type": "image/webp",
            "Cache-Control": "private, max-age=86400",
            "X-Content-Type-Options": "nosniff",
        },
    )


async def handle_mobile_image(request):
    if not is_mobile_gallery_enabled():
        return _disabled_json_response()
    if not await asyncio.to_thread(_is_mobile_request_authorized, request):
        return web.json_response({"error": "Unauthorized"}, status=401)

    query = getattr(request, "query", None) or {}
    rel_path = query.get("path", "")
    full_path, err = await asyncio.to_thread(_resolve_output_file, rel_path)
    if err is not None:
        return web.json_response({"error": err[1]}, status=err[0])

    ext = os.path.splitext(full_path)[1].lower()
    headers = {
        "Content-Type": _MIME_TYPES.get(ext, "application/octet-stream"),
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
    }
    if str(query.get("download", "")).lower() in ("1", "true", "yes"):
        safe_name = _safe_download_filename(os.path.basename(full_path))
        headers["Content-Disposition"] = f'attachment; filename="{safe_name}"'

    return web.FileResponse(full_path, headers=headers)


async def handle_mobile_prompt(request):
    if not is_mobile_gallery_enabled():
        return _disabled_json_response()
    if not await asyncio.to_thread(_is_mobile_request_authorized, request):
        return web.json_response({"error": "Unauthorized"}, status=401)

    query = getattr(request, "query", None) or {}
    rel_path = query.get("path", "")
    full_path, err = await asyncio.to_thread(_resolve_output_file, rel_path)
    if err is not None:
        return web.json_response({"error": err[1]}, status=err[0])

    from .prompt_metadata import extract_metadata_from_image
    prompt, width, height = await asyncio.to_thread(extract_metadata_from_image, full_path)
    return web.json_response(
        {
            "prompt": prompt,
            "width": width,
            "height": height,
            "path": rel_path.replace("\\", "/"),
        },
        headers={"Cache-Control": "no-store"},
    )


async def handle_mobile_pairing_info(request):
    if not is_authenticated_local_request(request):
        return web.json_response({"error": "Forbidden: Local authenticated access only"}, status=403)
    payload = await asyncio.to_thread(_build_pairing_payload)
    return web.json_response(
        payload,
        headers={"Cache-Control": "no-store"},
    )


async def handle_mobile_regenerate_token(request):
    if not is_authenticated_local_request(request):
        return web.json_response({"error": "Forbidden: Local authenticated access only"}, status=403)
    if not is_mobile_gallery_enabled():
        return _disabled_json_response()
    def _rotate_and_build():
        rotate_pairing_token()
        return _build_pairing_payload()
    payload = await asyncio.to_thread(_rotate_and_build)
    return web.json_response(
        payload,
        headers={"Cache-Control": "no-store"},
    )


def setup_mobile_gallery_routes(server):
    """Registers all /saturnnodes/mobile* routes on the PromptServer instance."""
    global _ROUTES_REGISTERED
    if _ROUTES_REGISTERED:
        return
    if server is None or not hasattr(server, "routes"):
        return

    routes = server.routes
    routes.get("/saturnnodes/mobile")(handle_mobile_index)
    routes.get("/saturnnodes/mobile/")(handle_mobile_index)
    routes.get("/saturnnodes/mobile/manifest.json")(handle_mobile_manifest)
    routes.get("/saturnnodes/mobile/icon.svg")(handle_mobile_icon)
    routes.get("/saturnnodes/mobile/api/status")(handle_mobile_status)
    routes.get("/saturnnodes/mobile/api/outputs")(handle_mobile_outputs)
    routes.get("/saturnnodes/mobile/api/thumb")(handle_mobile_thumb)
    routes.get("/saturnnodes/mobile/api/image")(handle_mobile_image)
    routes.get("/saturnnodes/mobile/api/prompt")(handle_mobile_prompt)
    routes.get("/saturnnodes/mobile/pairing_info")(handle_mobile_pairing_info)
    routes.post("/saturnnodes/mobile/regenerate_token")(handle_mobile_regenerate_token)
    _ROUTES_REGISTERED = True
