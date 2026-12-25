import re
import threading
from PIL import Image, ImageDraw
from .utils import (
    get_env_setting,
    parse_env_bool,
)

DEFAULT_UNPAUSED_COLOR = "#16a34a"
DEFAULT_PAUSED_COLOR = "#ea580c"
_HEX_COLOR_RE = re.compile(r"^#?([0-9a-fA-F]{6})$")

def _sanitize_hex_color(val, default=DEFAULT_UNPAUSED_COLOR):
    """Validate and normalize a 6-digit hex color string, falling back to default."""
    if isinstance(val, str):
        match = _HEX_COLOR_RE.match(val.strip())
        if match:
            return f"#{match.group(1).lower()}"
    return default

def is_tray_icon_enabled():
    if not parse_env_bool(get_env_setting("ENABLE_TRAY_ICON", "false"), default=False):
        return False
    try:
        import pystray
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

        status_text, _, _, _ = self.get_status_info()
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
                import pystray
            except ImportError:
                print("[SaturnNodes] System tray icon disabled: 'pystray' is not installed. Install pystray ('pip install pystray') to enable system tray support.")
                return

            _, color, symbol, title = self.get_status_info()
            icon_img = self.create_icon_image(color, symbol)
            menu = self.build_menu()

            self._icon = pystray.Icon(
                name="ComfyUI-SaturnNodes",
                icon=icon_img,
                title=title,
                menu=menu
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
