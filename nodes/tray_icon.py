import atexit
import ctypes
import re
import sys
import threading
import uuid
from PIL import Image, ImageDraw, ImageFont
from .utils import (
    get_env_setting,
    parse_env_bool,
)

DEFAULT_UNPAUSED_COLOR = "#16a34a"
DEFAULT_PAUSED_COLOR = "#ea580c"
_HEX_COLOR_RE = re.compile(r"^#?([0-9a-fA-F]{6})$")

# Deterministic Win32 Shell_NotifyIcon GUID seeds & fixed uIDs so Windows 11
# remembers each tray icon's pinned taskbar slot permanently across restarts
# instead of treating every Python launch as a new app and resetting it into
# the hidden overflow menu.
PAUSE_TRAY_GUID_SEED = "com.saturnnodes.tray.pause_controls"
PAUSE_TRAY_UID = 1001
COUNTER_TRAY_GUID_SEED = "com.saturnnodes.tray.queue_counter"
COUNTER_TRAY_UID = 1002
_NIF_GUID_FLAG = 0x00000020

_FONT_CANDIDATES = (
    "segoeuib.ttf",
    "SegoeUI-Bold.ttf",
    "arialbd.ttf",
    "DejaVuSans-Bold.ttf",
    "LiberationSans-Bold.ttf",
    "Helvetica.ttc",
)
_FONT_CACHE = {}


def _sanitize_hex_color(val, default=DEFAULT_UNPAUSED_COLOR):
    """Validate and normalize a 6-digit hex color string, falling back to default."""
    if isinstance(val, str):
        match = _HEX_COLOR_RE.match(val.strip())
        if match:
            return f"#{match.group(1).lower()}"
    return default


def _deterministic_guid_uuid(seed):
    return uuid.uuid5(uuid.NAMESPACE_DNS, str(seed))


def _uuid_to_win32_guid(guid_cls, guid_uuid):
    time_low, time_mid, time_hi_version, _cs_hi, _cs_low, _node = guid_uuid.fields
    data4 = (ctypes.c_ubyte * 8)(*guid_uuid.bytes[8:])
    return guid_cls(time_low, time_mid, time_hi_version, data4)


def _create_pystray_icon(name, icon_img, title, menu, guid_seed, uid, interactive=True):
    """Create a pystray Icon with Win32 NIF_GUID persistence on Windows.

    Upstream ``pystray._win32.Icon._message`` passes ``hID=id(self)`` (a typo
    for ``uID``) and omits ``NIF_GUID``/``guidItem``. As a result, Windows 11
    cannot match the icon across restarts and resets pinned icons back into the
    overflow tray. Subclassing on Windows attaches a fixed ``guidItem`` + ``uID``
    and cleans up any stale GUID registration left by a crashed process before
    adding the icon.
    """
    import pystray

    base_cls = getattr(pystray, "Icon", None)
    if (
        sys.platform == "win32"
        and isinstance(base_cls, type)
        and hasattr(base_cls, "_message")
        and hasattr(base_cls, "_show")
    ):
        try:
            from pystray._util import win32 as pystray_win32

            guid_cls = getattr(pystray_win32.NOTIFYICONDATAW, "GUID", None)
            if guid_cls is not None:
                guid_uuid = _deterministic_guid_uuid(guid_seed)
                win32_guid = _uuid_to_win32_guid(guid_cls, guid_uuid)
                nif_guid = getattr(pystray_win32, "NIF_GUID", _NIF_GUID_FLAG)
                fixed_uid = int(uid)
                allow_interaction = bool(interactive)

                class _PinnedWin32Icon(base_cls):
                    _saturn_guid_uuid = guid_uuid
                    _saturn_fixed_uid = fixed_uid
                    _saturn_interactive = allow_interaction

                    def _message(self, code, flags, **kwargs):
                        pystray_win32.Shell_NotifyIcon(
                            code,
                            pystray_win32.NOTIFYICONDATAW(
                                cbSize=ctypes.sizeof(pystray_win32.NOTIFYICONDATAW),
                                hWnd=self._hwnd,
                                uID=fixed_uid,
                                uFlags=flags | nif_guid,
                                guidItem=win32_guid,
                                **kwargs,
                            ),
                        )

                    def _show(self):
                        # Remove any ghost registration left by a prior unclean exit
                        # holding the same GUID so NIM_ADD succeeds reliably.
                        try:
                            self._message(pystray_win32.NIM_DELETE, 0)
                        except Exception:
                            pass
                        super()._show()

                    def _on_notify(self, wparam, lparam):
                        if not allow_interaction:
                            return
                        return super()._on_notify(wparam, lparam)

                return _PinnedWin32Icon(
                    name=name,
                    icon=icon_img,
                    title=title,
                    menu=menu,
                )
        except Exception:
            pass

    return pystray.Icon(
        name=name,
        icon=icon_img,
        title=title,
        menu=menu,
    )


def _load_bold_font(pixel_size):
    key = int(pixel_size)
    cached = _FONT_CACHE.get(key)
    if cached is not None:
        return cached

    for font_name in _FONT_CANDIDATES:
        try:
            font = ImageFont.truetype(font_name, key)
            _FONT_CACHE[key] = font
            return font
        except Exception:
            continue

    try:
        font = ImageFont.load_default(size=key)
    except TypeError:
        font = ImageFont.load_default()
    _FONT_CACHE[key] = font
    return font


def is_tray_icon_enabled():
    if not parse_env_bool(get_env_setting("ENABLE_TRAY_ICON", "false"), default=False):
        return False
    try:
        import pystray  # noqa: F401
        return True
    except ImportError:
        return False


def is_queue_counter_tray_enabled():
    if not parse_env_bool(get_env_setting("ENABLE_QUEUE_COUNTER_TRAY", "false"), default=False):
        return False
    try:
        import pystray  # noqa: F401
        return True
    except ImportError:
        return False


class TrayIconManager:
    def __init__(self, pause_manager=None):
        self.pause_manager = pause_manager
        self._icon = None
        self._thread = None
        self._lock = threading.RLock()
        self._is_running = False
        atexit.register(self._atexit_stop)

    def _atexit_stop(self):
        try:
            if self._is_running or self._icon is not None:
                self.stop()
        except Exception:
            pass

    def create_icon_image(self, color_hex=DEFAULT_UNPAUSED_COLOR, symbol="pause"):
        size = 64
        safe_color = _sanitize_hex_color(color_hex, DEFAULT_UNPAUSED_COLOR)
        img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        draw = ImageDraw.Draw(img)

        # Draw rounded rectangle matching toolbar button styling
        draw.rounded_rectangle(
            [2, 2, size - 3, size - 3],
            radius=16,
            fill=safe_color,
            outline=(0, 0, 0, 60),
            width=1
        )

        if symbol == "play":
            # Play triangle icon (white)
            draw.polygon([(24, 18), (24, 46), (46, 32)], fill="white")
        else:
            # Pause two-bar icon (white)
            draw.rectangle([20, 18, 28, 46], fill="white")
            draw.rectangle([36, 18, 44, 46], fill="white")

        return img

    def get_current_colors(self):
        unpaused_color = _sanitize_hex_color(
            get_env_setting("PAUSE_BUTTON_UNPAUSED_COLOR", DEFAULT_UNPAUSED_COLOR),
            DEFAULT_UNPAUSED_COLOR,
        )
        paused_color = _sanitize_hex_color(
            get_env_setting("PAUSE_BUTTON_PAUSED_COLOR", DEFAULT_PAUSED_COLOR),
            DEFAULT_PAUSED_COLOR,
        )
        return unpaused_color, paused_color

    def get_status_info(self):
        unpaused_color, paused_color = self.get_current_colors()
        if not self.pause_manager:
            return "Running", unpaused_color, "pause", "ComfyUI SaturnNodes: Running"

        is_paused = self.pause_manager.paused
        is_waiting = self.pause_manager.is_waiting
        mode = self.pause_manager.mode
        mode_label = "Instant" if mode == "instantly" else "Finish"

        if is_paused:
            if is_waiting:
                status_text = "Paused (Waiting)"
                color = paused_color
                symbol = "play"
                title = f"ComfyUI SaturnNodes: Paused ({mode_label}) - Click to Continue"
            else:
                status_text = f"Pausing ({mode_label})..."
                color = paused_color
                symbol = "pause"
                title = f"ComfyUI SaturnNodes: Pausing ({mode_label})... (Waiting to complete)"
        else:
            status_text = f"Running [Next Pause: {mode_label}]"
            color = unpaused_color
            symbol = "pause"
            title = f"ComfyUI SaturnNodes: Running (Mode: {mode_label})"

        return status_text, color, symbol, title

    def build_menu(self):
        try:
            import pystray
        except ImportError:
            return None

        is_paused = bool(self.pause_manager and self.pause_manager.paused)
        is_waiting = bool(self.pause_manager and self.pause_manager.is_waiting)
        current_mode = self.pause_manager.mode if self.pause_manager else "after_finish"

        def on_pause_finish_click(icon, item):
            if self.pause_manager:
                self.pause_manager.set_pause(True, mode="after_finish")

        def on_pause_instant_click(icon, item):
            if self.pause_manager:
                self.pause_manager.set_pause(True, mode="instantly")

        def on_continue_click(icon, item):
            if self.pause_manager:
                self.pause_manager.set_pause(False)

        if is_paused:
            mode_desc = "Instant" if current_mode == "instantly" else "After Current"
            if is_waiting:
                status_display = f"Paused ({mode_desc})"
            else:
                status_display = f"Pausing ({mode_desc})..."

            menu_items = [
                pystray.MenuItem(f"● Status: {status_display}", None, enabled=False),
                pystray.MenuItem("▶ Resume Queue", on_continue_click, default=True),
            ]
        else:
            menu_items = [
                pystray.MenuItem("● Status: Running", None, enabled=False),
                pystray.MenuItem("⏸ Pause (Instant)", on_pause_instant_click, default=False),
                pystray.MenuItem("⏳ Pause (After Current)", on_pause_finish_click, default=False),
            ]

        return pystray.Menu(*menu_items)

    def start(self):
        with self._lock:
            if self._is_running or self._icon is not None:
                return

            try:
                import pystray  # noqa: F401
            except ImportError:
                print("[SaturnNodes] System tray icon disabled: 'pystray' is not installed. Install pystray ('pip install pystray') to enable system tray support.")
                return

            _, color, symbol, title = self.get_status_info()
            icon_img = self.create_icon_image(color, symbol)
            menu = self.build_menu()

            self._icon = _create_pystray_icon(
                name="ComfyUI-SaturnNodes",
                icon_img=icon_img,
                title=title,
                menu=menu,
                guid_seed=PAUSE_TRAY_GUID_SEED,
                uid=PAUSE_TRAY_UID,
                interactive=True,
            )

            def _run():
                with self._lock:
                    icon = self._icon
                    if icon is None:
                        return
                    self._is_running = True
                try:
                    icon.run()
                except Exception as e:
                    print(f"[SaturnNodes] System tray icon error: {e}")
                finally:
                    with self._lock:
                        self._is_running = False
                        if self._icon is icon:
                            self._icon = None

            self._thread = threading.Thread(target=_run, daemon=True)
            self._thread.start()

    def stop(self):
        with self._lock:
            if self._icon is not None:
                try:
                    self._icon.stop()
                except Exception:
                    pass
                self._icon = None
            self._is_running = False
            print("[SaturnNodes] System tray icon stopped.")

    def update_status(self):
        with self._lock:
            if not self._is_running or self._icon is None:
                return

            try:
                _, color, symbol, title = self.get_status_info()
                self._icon.icon = self.create_icon_image(color, symbol)
                self._icon.title = title
                self._icon.menu = self.build_menu()
            except Exception as e:
                print(f"[SaturnNodes] Error updating system tray status: {e}")

    def notify(self, title, message):
        with self._lock:
            if not self._is_running or self._icon is None:
                return False
            try:
                if hasattr(self._icon, "notify"):
                    self._icon.notify(str(message), str(title))
                    return True
            except Exception as e:
                print(f"[SaturnNodes] System tray notification error: {e}")
            return False

    def set_enabled(self, enabled):
        if enabled:
            if not self._is_running:
                self.start()
            else:
                self.update_status()
        else:
            if self._is_running:
                self.stop()


class QueueCounterTrayManager:
    """Independent, stealth OS tray icon showing only the remaining queue count.

    Displays a crisp number (running + pending tasks) over a fully transparent
    background with no menu, no click action, and an empty tooltip so nothing
    about ComfyUI is opened or revealed.
    """

    def __init__(self, count_provider=None, poll_interval=1.5):
        self._count_provider = count_provider
        self._poll_interval = max(0.25, float(poll_interval))
        self._icon = None
        self._thread = None
        self._poll_thread = None
        self._lock = threading.RLock()
        self._stop_event = threading.Event()
        self._wake_event = threading.Event()
        self._is_running = False
        self._last_count = None
        atexit.register(self._atexit_stop)

    def _atexit_stop(self):
        try:
            if self._is_running or self._icon is not None:
                self.stop()
        except Exception:
            pass

    @staticmethod
    def format_count(count):
        try:
            val = max(0, int(count))
        except (TypeError, ValueError):
            val = 0
        if val > 999:
            return "999+"
        return str(val)

    def get_remaining_count(self):
        if callable(self._count_provider):
            try:
                return max(0, int(self._count_provider()))
            except Exception:
                return 0
        try:
            from server import PromptServer
            server = getattr(PromptServer, "instance", None)
            queue = getattr(server, "prompt_queue", None) if server is not None else None
            if queue is None:
                return 0
            # Prefer O(1) lock-protected counts over get_current_queue(), which
            # deep-copies every queued workflow graph on every poll and can
            # stall or abort Python under large batches.
            get_remaining = getattr(queue, "get_tasks_remaining", None)
            if callable(get_remaining):
                return max(0, int(get_remaining()))
            get_volatile = getattr(queue, "get_current_queue_volatile", None)
            if callable(get_volatile):
                res = get_volatile()
                if isinstance(res, tuple) and len(res) >= 2:
                    running, pending = res[0], res[1]
                    r_len = len(running) if hasattr(running, "__len__") else 0
                    p_len = len(pending) if hasattr(pending, "__len__") else 0
                    return max(0, r_len + p_len)
            mutex = getattr(queue, "mutex", None)
            if mutex is not None and (hasattr(queue, "currently_running") or hasattr(queue, "queue")):
                with mutex:
                    r_len = len(getattr(queue, "currently_running", {}) or {})
                    p_len = len(getattr(queue, "queue", []) or [])
                    return max(0, r_len + p_len)
            if hasattr(queue, "currently_running") or hasattr(queue, "queue"):
                r_len = len(getattr(queue, "currently_running", {}) or {})
                p_len = len(getattr(queue, "queue", []) or [])
                return max(0, r_len + p_len)
            get_current = getattr(queue, "get_current_queue", None)
            if callable(get_current):
                res = get_current()
                if isinstance(res, tuple) and len(res) >= 2:
                    running, pending = res[0], res[1]
                    r_len = len(running) if hasattr(running, "__len__") else 0
                    p_len = len(pending) if hasattr(pending, "__len__") else 0
                    return max(0, r_len + p_len)
            return 0
        except Exception:
            return 0

    def create_counter_icon_image(self, count):
        size = 64
        try:
            numeric = max(0, int(count))
        except (TypeError, ValueError):
            numeric = 0
        label = self.format_count(numeric)

        img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        draw = ImageDraw.Draw(img)

        length = len(label)
        if length == 1:
            font_size = 54
            stroke_w = 3
        elif length == 2:
            font_size = 44
            stroke_w = 3
        elif length == 3:
            font_size = 31
            stroke_w = 2
        else:
            font_size = 23
            stroke_w = 2

        font = _load_bold_font(font_size)

        if numeric > 0:
            fill = (255, 255, 255, 245)
            stroke_fill = (0, 0, 0, 175)
        else:
            fill = (215, 215, 215, 145)
            stroke_fill = (0, 0, 0, 110)

        try:
            left, top, right, bottom = draw.textbbox(
                (0, 0), label, font=font, stroke_width=stroke_w
            )
            text_w = right - left
            text_h = bottom - top
            x = (size - text_w) / 2.0 - left
            y = (size - text_h) / 2.0 - top
            draw.text(
                (x, y),
                label,
                font=font,
                fill=fill,
                stroke_width=stroke_w,
                stroke_fill=stroke_fill,
            )
        except TypeError:
            # Older Pillow fallback without stroke_width
            left, top, right, bottom = draw.textbbox((0, 0), label, font=font)
            x = (size - (right - left)) / 2.0 - left
            y = (size - (bottom - top)) / 2.0 - top
            draw.text((x, y), label, font=font, fill=fill)

        return img

    def start(self):
        with self._lock:
            if self._is_running or self._icon is not None:
                return

            try:
                import pystray  # noqa: F401
            except ImportError:
                print("[SaturnNodes] Queue counter tray icon disabled: 'pystray' is not installed.")
                return

            self._stop_event.clear()
            self._wake_event.clear()
            initial_count = self.get_remaining_count()
            self._last_count = initial_count
            icon_img = self.create_counter_icon_image(initial_count)

            self._icon = _create_pystray_icon(
                name="SaturnQueueCounter",
                icon_img=icon_img,
                title="",
                menu=None,
                guid_seed=COUNTER_TRAY_GUID_SEED,
                uid=COUNTER_TRAY_UID,
                interactive=False,
            )

            def _run():
                with self._lock:
                    icon = self._icon
                    if icon is None:
                        return
                    self._is_running = True
                try:
                    icon.run()
                except Exception as e:
                    print(f"[SaturnNodes] Queue counter tray icon error: {e}")
                finally:
                    with self._lock:
                        self._is_running = False
                        if self._icon is icon:
                            self._icon = None

            def _poll():
                while not self._stop_event.is_set():
                    self._wake_event.wait(timeout=self._poll_interval)
                    self._wake_event.clear()
                    if self._stop_event.is_set():
                        break
                    self.update_count()

            self._thread = threading.Thread(target=_run, daemon=True)
            self._thread.start()
            self._poll_thread = threading.Thread(target=_poll, daemon=True)
            self._poll_thread.start()

    def stop(self):
        with self._lock:
            self._stop_event.set()
            self._wake_event.set()
            if self._icon is not None:
                try:
                    self._icon.stop()
                except Exception:
                    pass
                self._icon = None
            self._is_running = False
            self._last_count = None
            print("[SaturnNodes] Queue counter tray icon stopped.")

    def update_count(self, force=False):
        with self._lock:
            if not self._is_running or self._icon is None:
                return
            count = self.get_remaining_count()
            if not force and count == self._last_count:
                return
            self._last_count = count
            try:
                self._icon.icon = self.create_counter_icon_image(count)
            except Exception as e:
                print(f"[SaturnNodes] Error updating queue counter tray icon: {e}")

    def notify_queue_changed(self):
        if not self._is_running:
            return
        self._wake_event.set()

    def set_enabled(self, enabled):
        if enabled:
            if not self._is_running:
                self.start()
            else:
                self.update_count(force=True)
        else:
            if self._is_running:
                self.stop()
