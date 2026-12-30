"""
Remote (non-localhost) connection monitor, logger, and alert broadcaster for ComfyUI-SaturnNodes.

Observes incoming HTTP and WebSocket connections via an aiohttp middleware without
blocking traffic. Any request originating from a non-loopback IP address is:
1. Logged to ComfyUI/user/default/SaturnNodes/remote_connections.jsonl
2. Summarized per IP (with non-blocking background reverse-DNS lookup)
3. Broadcast to local browser tabs via WebSocket ('saturnnodes_remote_connection')
   and to the OS system tray (when enabled), rate-limited per IP by a cooldown.
"""

from __future__ import annotations

import asyncio
import datetime
import ipaddress
import json
import os
import queue
import socket
import threading
import time
from collections import deque
from types import SimpleNamespace

from aiohttp import web

from .utils import (
    atomic_write_text,
    get_env_setting,
    get_saturnnodes_user_dir,
    is_authenticated_local_request,
    is_local_request,
    parse_env_bool,
)

USER_DIR = get_saturnnodes_user_dir()
LOG_FILE = os.path.join(USER_DIR, "remote_connections.jsonl")

# Guard against unbounded log growth on disk and in memory
MAX_LOG_ENTRIES = 2000
MAX_TRACKED_IPS = 500
COMPACT_EVERY_APPENDS = 500
# Default seconds between alert notifications for the same remote IP
DEFAULT_NOTIFY_COOLDOWN_SEC = 60.0
# Paths that are noisy static assets; still counted on the IP summary, but
# skipped for individual JSONL rows once the IP was already logged recently.
_NOISY_PREFIXES = (
    "/assets/",
    "/extensions/",
    "/scripts/",
    "/favicon.ico",
    "/api/view",
    "/view",
    "/saturnnodes/mobile/",
    "/saturnnodes/mobile",
)


def is_monitor_enabled() -> bool:
    return parse_env_bool(get_env_setting("ENABLE_REMOTE_ACCESS_MONITOR", "true"), default=True)


def is_notify_enabled() -> bool:
    return parse_env_bool(get_env_setting("NOTIFY_REMOTE_CONNECTIONS", "true"), default=True)


def extract_client_ip(request) -> str:
    """Return the normalized peer IP address for an aiohttp Request."""
    remote = getattr(request, "remote", None)
    if not remote:
        transport = getattr(request, "transport", None)
        if transport is not None:
            peername = transport.get_extra_info("peername")
            if peername and isinstance(peername, tuple):
                remote = peername[0]
    if not remote:
        return "unknown"
    clean = str(remote).strip().strip("[]")
    if ":" in clean and clean.count(":") == 1:
        clean = clean.split(":")[0]
    try:
        ip_obj = ipaddress.ip_address(clean)
        if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped:
            return str(ip_obj.ipv4_mapped)
        return str(ip_obj)
    except ValueError:
        return clean


class RemoteConnectionMonitor:
    def __init__(self, log_file: str = LOG_FILE, cooldown_sec: float = DEFAULT_NOTIFY_COOLDOWN_SEC):
        self.log_file = log_file
        self.cooldown_sec = float(cooldown_sec)
        self._lock = threading.RLock()
        self._dns_cache: dict[str, str] = {}
        self._dns_pending: set[str] = set()
        self._ip_summary: dict[str, dict] = {}
        self._last_notify_ts: dict[str, float] = {}
        self._last_asset_log_ts: dict[str, float] = {}
        self._loopback_sids: dict[str, float] = {}
        self._recent_entries: deque = deque(maxlen=MAX_LOG_ENTRIES)
        self._appends_since_compact = 0
        self._compact_in_progress = False
        self._work_queue: queue.Queue = queue.Queue(maxsize=512)
        self._workers_started = False
        self._loaded = False
        self._prompt_server = None
        self._tray_manager = None

    def _ensure_workers(self):
        if self._workers_started:
            return
        with self._lock:
            if self._workers_started:
                return
            self._workers_started = True
            for idx in range(2):
                t = threading.Thread(
                    target=self._worker_loop,
                    name=f"saturn_netmon_{idx}",
                    daemon=True,
                )
                t.start()

    def _worker_loop(self):
        while True:
            task = self._work_queue.get()
            try:
                fn, args = task
                fn(*args)
            except Exception:
                pass
            finally:
                self._work_queue.task_done()

    def _submit_bg(self, fn, *args) -> bool:
        self._ensure_workers()
        try:
            self._work_queue.put_nowait((fn, args))
            return True
        except queue.Full:
            return False

    def register_loopback_sid(self, sid: str):
        if sid and isinstance(sid, str):
            with self._lock:
                self._loopback_sids.pop(sid, None)
                self._loopback_sids[sid] = time.monotonic()
                self._cap_dict(self._loopback_sids)

    def revoke_loopback_sid(self, sid: str):
        if sid and isinstance(sid, str):
            with self._lock:
                self._loopback_sids.pop(sid, None)

    @staticmethod
    def _cap_dict(mapping: dict, max_size: int = MAX_TRACKED_IPS):
        while len(mapping) > max_size:
            mapping.pop(next(iter(mapping)), None)

    def attach_runtime(self, prompt_server=None, tray_manager=None):
        if prompt_server is not None:
            self._prompt_server = prompt_server
        if tray_manager is not None:
            self._tray_manager = tray_manager

    def _ensure_loaded(self):
        if self._loaded:
            return
        self._loaded = True
        if not os.path.exists(self.log_file):
            return
        try:
            with open(self.log_file, "r", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        entry = json.loads(line)
                    except Exception:
                        continue
                    if not isinstance(entry, dict) or not entry.get("ip"):
                        continue
                    self._recent_entries.append(entry)
                    self._merge_summary(entry)
        except Exception as e:
            print(f"[SaturnNodes Network] Failed loading connection log: {e}")

    def _merge_summary(self, entry: dict):
        ip = entry["ip"]
        ts = entry.get("timestamp", "")
        cur = self._ip_summary.get(ip)
        if cur is None:
            self._ip_summary[ip] = {
                "ip": ip,
                "hostname": entry.get("hostname") or self._dns_cache.get(ip, ""),
                "first_seen": ts,
                "last_seen": ts,
                "request_count": 1,
                "last_path": entry.get("path", ""),
                "last_method": entry.get("method", ""),
                "user_agent": entry.get("user_agent", ""),
            }
            self._cap_dict(self._ip_summary)
        else:
            cur["last_seen"] = ts
            cur["request_count"] = int(cur.get("request_count", 0)) + 1
            if entry.get("path"):
                cur["last_path"] = entry["path"]
            if entry.get("method"):
                cur["last_method"] = entry["method"]
            if entry.get("user_agent"):
                cur["user_agent"] = entry["user_agent"]
            if entry.get("hostname"):
                cur["hostname"] = entry["hostname"]
            elif ip in self._dns_cache and self._dns_cache[ip]:
                cur["hostname"] = self._dns_cache[ip]

    def _schedule_dns_lookup(self, ip: str):
        with self._lock:
            if ip in self._dns_cache or ip in self._dns_pending or ip == "unknown":
                return
            self._dns_pending.add(ip)

        def _resolve():
            host = ""
            try:
                host = socket.gethostbyaddr(ip)[0] or ""
            except Exception:
                host = ""
            with self._lock:
                self._dns_cache[ip] = host
                self._cap_dict(self._dns_cache)
                self._dns_pending.discard(ip)
                if ip in self._ip_summary and host:
                    self._ip_summary[ip]["hostname"] = host

        if not self._submit_bg(_resolve):
            with self._lock:
                self._dns_pending.discard(ip)

    def _append_log_entry(self, entry: dict):
        try:
            parent = os.path.dirname(self.log_file)
            if parent:
                os.makedirs(parent, exist_ok=True)
            with open(self.log_file, "a", encoding="utf-8") as f:
                f.write(json.dumps(entry, ensure_ascii=False) + "\n")
            self._appends_since_compact += 1
            if (
                len(self._recent_entries) >= MAX_LOG_ENTRIES
                and self._appends_since_compact >= COMPACT_EVERY_APPENDS
                and not self._compact_in_progress
            ):
                self._appends_since_compact = 0
                self._compact_in_progress = True
                snapshot = list(self._recent_entries)
                if not self._submit_bg(self._compact_log_file, snapshot):
                    self._compact_in_progress = False
        except Exception as e:
            print(f"[SaturnNodes Network] Failed writing connection log: {e}")

    def _compact_log_file(self, snapshot=None):
        try:
            if snapshot is None:
                with self._lock:
                    snapshot = list(self._recent_entries)
            content = "".join(json.dumps(item, ensure_ascii=False) + "\n" for item in snapshot)
            atomic_write_text(self.log_file, content)
        except Exception:
            pass
        finally:
            with self._lock:
                self._compact_in_progress = False

    def record_request(self, request) -> dict | None:
        """Inspect a request; if remote (non-localhost), log & notify as needed."""
        if is_local_request(request):
            path = str(getattr(request, "path", "") or "")
            if path in ("/ws", "/api/ws"):
                query = getattr(request, "query", None)
                if query:
                    cid = query.get("clientId")
                    if cid:
                        self.register_loopback_sid(str(cid))
            return None
        if not is_monitor_enabled():
            return None

        ip = extract_client_ip(request)
        now = time.time()
        iso_ts = datetime.datetime.now().isoformat(timespec="seconds")
        method = str(getattr(request, "method", "GET") or "GET").upper()
        path = str(getattr(request, "path", "/") or "/")
        headers = getattr(request, "headers", {}) or {}
        user_agent = str(headers.get("User-Agent", "") or "")[:240]
        is_ws = path in ("/ws", "/api/ws") or str(headers.get("Upgrade", "")).lower() == "websocket"

        # If a non-local client connects to /ws with a clientId previously seen
        # on loopback, revoke that sid so it cannot hijack local-only alerts (AUD-094).
        if is_ws:
            query = getattr(request, "query", None)
            if query:
                cid = query.get("clientId")
                if cid:
                    self.revoke_loopback_sid(str(cid))

        self._schedule_dns_lookup(ip)

        should_notify = False
        should_write_row = True

        with self._lock:
            self._ensure_loaded()
            hostname = self._dns_cache.get(ip, "")
            is_new_ip = ip not in self._ip_summary

            entry = {
                "timestamp": iso_ts,
                "ip": ip,
                "hostname": hostname,
                "method": method,
                "path": path,
                "user_agent": user_agent,
                "is_ws": is_ws,
            }

            self._merge_summary(entry)

            # Avoid flooding the JSONL file with 40 static JS/CSS requests in 1s,
            # while always logging page loads, API calls, WebSockets, and new IPs.
            is_noisy = any(path.startswith(pref) for pref in _NOISY_PREFIXES)
            if is_noisy and not is_new_ip:
                last_asset = self._last_asset_log_ts.get(ip, 0.0)
                if (now - last_asset) < 10.0:
                    should_write_row = False
                else:
                    self._last_asset_log_ts[ip] = now
                    self._cap_dict(self._last_asset_log_ts)

            if should_write_row:
                self._recent_entries.append(entry)
                self._append_log_entry(entry)

            last_notified = self._last_notify_ts.get(ip, 0.0)
            if is_new_ip or (now - last_notified) >= self.cooldown_sec:
                self._last_notify_ts[ip] = now
                self._cap_dict(self._last_notify_ts)
                should_notify = True

        if should_notify:
            host_label = f" ({hostname})" if hostname else ""
            print(f"[SaturnNodes Network] Remote connection from {ip}{host_label} -> {method} {path}")
            if is_notify_enabled():
                self._dispatch_notifications(entry)

        return entry

    def _dispatch_notifications(self, entry: dict):
        ip = entry["ip"]
        hostname = entry.get("hostname") or ""
        host_label = f" ({hostname})" if hostname else ""
        method = entry.get("method", "GET")
        path = entry.get("path", "/")

        # 1. Live WebSocket event strictly to verified loopback ComfyUI browser tabs
        server = self._prompt_server
        if server is not None and hasattr(server, "send_sync"):
            sockets = getattr(server, "sockets", None)
            target_sids = []
            with self._lock:
                if isinstance(sockets, dict):
                    # Prune disconnected sids
                    for stale_sid in [s for s in self._loopback_sids if s not in sockets]:
                        self._loopback_sids.pop(stale_sid, None)
                    seen = set()
                    for sid, ws in list(sockets.items()):
                        ws_req = getattr(ws, "_req", None)
                        if ws_req is not None:
                            if is_local_request(ws_req):
                                seen.add(sid)
                                target_sids.append(sid)
                        elif sid in self._loopback_sids:
                            seen.add(sid)
                            target_sids.append(sid)
                else:
                    target_sids = list(self._loopback_sids.keys())
            for sid in target_sids:
                try:
                    server.send_sync("saturnnodes_remote_connection", entry, sid=sid)
                except Exception:
                    pass

        # 2. OS System Tray notification (when tray icon is running)
        tray = self._tray_manager
        if tray is not None and hasattr(tray, "notify"):
            try:
                tray.notify(
                    "SaturnNodes: Remote Connection",
                    f"{ip}{host_label} -> {method} {path}",
                )
            except Exception:
                pass

    def get_snapshot(self, limit: int = 100) -> dict:
        with self._lock:
            self._ensure_loaded()
            # Refresh hostnames from DNS cache
            for ip, info in self._ip_summary.items():
                if not info.get("hostname") and self._dns_cache.get(ip):
                    info["hostname"] = self._dns_cache[ip]
            summary_list = sorted(
                self._ip_summary.values(),
                key=lambda item: item.get("last_seen", ""),
                reverse=True,
            )
            recent = list(self._recent_entries)[-max(1, min(int(limit), MAX_LOG_ENTRIES)):]
            recent.reverse()
            return {
                "enabled": is_monitor_enabled(),
                "notify_enabled": is_notify_enabled(),
                "log_file": self.log_file,
                "unique_ips": summary_list,
                "recent": recent,
            }

    def clear_log(self) -> int:
        with self._lock:
            self._ensure_loaded()
            cleared = len(self._recent_entries)
            self._recent_entries.clear()
            self._ip_summary.clear()
            self._last_notify_ts.clear()
            self._last_asset_log_ts.clear()
            try:
                if os.path.exists(self.log_file):
                    os.remove(self.log_file)
            except Exception as e:
                print(f"[SaturnNodes Network] Failed removing connection log: {e}")
            return cleared


network_monitor = RemoteConnectionMonitor()


def create_network_monitor_middleware(monitor: RemoteConnectionMonitor = network_monitor):
    @web.middleware
    async def saturn_network_monitor_middleware(request: web.Request, handler):
        try:
            if is_local_request(request):
                path = str(getattr(request, "path", "") or "")
                if path in ("/ws", "/api/ws"):
                    query = getattr(request, "query", None)
                    if query:
                        cid = query.get("clientId")
                        if cid:
                            monitor.register_loopback_sid(str(cid))
            elif is_monitor_enabled():
                # Snapshot lightweight request fields on the event loop, then
                # offload disk I/O, locking, and tray notifications to daemon workers (AUD-030).
                headers = getattr(request, "headers", {}) or {}
                query = getattr(request, "query", None)
                cid = query.get("clientId") if query else None
                snapshot = SimpleNamespace(
                    remote=extract_client_ip(request),
                    method=str(getattr(request, "method", "GET") or "GET"),
                    path=str(getattr(request, "path", "/") or "/"),
                    headers={
                        "User-Agent": str(headers.get("User-Agent", "") or "")[:240],
                        "Upgrade": str(headers.get("Upgrade", "") or ""),
                    },
                    transport=None,
                    query={"clientId": str(cid)} if cid else {},
                )
                monitor._submit_bg(monitor.record_request, snapshot)
        except Exception as e:
            print(f"[SaturnNodes Network] Monitor middleware error: {e}")
        return await handler(request)

    setattr(saturn_network_monitor_middleware, "__saturnnodes_netmon_mw__", True)
    return saturn_network_monitor_middleware


def install_network_monitor(prompt_server=None, tray_manager=None) -> bool:
    """Attach the observation middleware and local-only log routes to PromptServer."""
    if prompt_server is None:
        try:
            from server import PromptServer
            prompt_server = getattr(PromptServer, "instance", None)
        except Exception:
            return False
    if prompt_server is None:
        return False

    network_monitor.attach_runtime(prompt_server=prompt_server, tray_manager=tray_manager)
    mw = create_network_monitor_middleware(network_monitor)

    app = getattr(prompt_server, "app", None)
    if app is not None and hasattr(app, "middlewares"):
        if not any(getattr(m, "__saturnnodes_netmon_mw__", False) for m in app.middlewares):
            app.middlewares.insert(0, mw)

    routes = getattr(prompt_server, "routes", None)
    if routes is not None and not getattr(install_network_monitor, "_routes_registered", False):
        install_network_monitor._routes_registered = True

        @routes.get("/saturnnodes/network/connections")
        async def get_remote_connections(request):
            if not is_authenticated_local_request(request):
                return web.json_response({"error": "Forbidden: Local authenticated access only"}, status=403)
            try:
                limit = int(request.query.get("limit", "100"))
            except (TypeError, ValueError):
                limit = 100
            snap = await asyncio.to_thread(network_monitor.get_snapshot, limit=limit)
            return web.json_response(snap)

        @routes.post("/saturnnodes/network/clear")
        async def clear_remote_connections(request):
            if not is_authenticated_local_request(request):
                return web.json_response({"error": "Forbidden: Local authenticated access only"}, status=403)
            cleared = await asyncio.to_thread(network_monitor.clear_log)
            return web.json_response({"status": "ok", "cleared": cleared})

    return True
