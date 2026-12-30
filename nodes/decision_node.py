import os
import sys
import threading
import subprocess
from server import PromptServer
from aiohttp import web
import comfy.model_management
from .utils import is_authenticated_local_request, get_current_prompt_id

VALID_DECISION_ACTIONS = {"continue", "cancel", "stop"}

def _make_decision_key(unique_id, prompt_id=None):
    return (str(prompt_id) if prompt_id is not None else "", str(unique_id))

class DecisionManager:
    _lock = threading.Lock()
    _waiting_events = {}
    _actions = {}

    @classmethod
    def register_wait(cls, unique_id, event, prompt_id=None):
        key = _make_decision_key(unique_id, prompt_id)
        with cls._lock:
            cls._waiting_events[key] = event
            cls._actions[key] = "continue"

    @classmethod
    def unregister_wait(cls, unique_id, prompt_id=None):
        key = _make_decision_key(unique_id, prompt_id)
        with cls._lock:
            cls._waiting_events.pop(key, None)
            cls._actions.pop(key, None)

    @classmethod
    def get_action(cls, unique_id, prompt_id=None):
        key = _make_decision_key(unique_id, prompt_id)
        with cls._lock:
            action = cls._actions.pop(key, "continue")
            cls._waiting_events.pop(key, None)
            return action

    @classmethod
    def trigger_action(cls, unique_id, action, prompt_id=None):
        if action not in VALID_DECISION_ACTIONS:
            return False
        if not isinstance(unique_id, (str, int)):
            return False
        uid_str = str(unique_id)
        with cls._lock:
            target_key = None
            if prompt_id is not None:
                cand = _make_decision_key(uid_str, prompt_id)
                if cand in cls._waiting_events:
                    target_key = cand
            else:
                for key in list(cls._waiting_events.keys()):
                    if key[1] == uid_str:
                        target_key = key
                        break
            if target_key is not None:
                cls._actions[target_key] = action
                cls._waiting_events[target_key].set()
                return True
        return False


class SaturnDecision:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "disable": ("BOOLEAN", {"default": False}),
                "send_os_notification": ("BOOLEAN", {"default": False}),
                "timeout": ("INT", {"default": -1, "min": -1, "max": 3600}),
            },
            "hidden": {
                "unique_id": "UNIQUE_ID",
            }
        }

    RETURN_TYPES = ("BOOLEAN",)
    RETURN_NAMES = ("cancel",)
    FUNCTION = "decide"
    CATEGORY = "🪐 SaturnNodes/Utils"
    DESCRIPTION = "Pauses execution and waits for your input via the UI buttons.\n\n- 'Continue' outputs False (0).\n- 'Cancel' outputs True (1) so you can route it into a Switch node to bypass later nodes.\n- 'Stop Workflow' instantly aborts the entire ComfyUI generation queue.\n- 'OS Notification': Sends a native desktop toast (Windows/macOS/Linux) when waiting."

    def send_notification(self, title, message):
        try:
            if sys.platform == 'win32' or os.name == 'nt':
                # Windows native PowerShell Toast Notification with XML escaping
                import xml.sax.saxutils
                esc_title = xml.sax.saxutils.escape(str(title))
                esc_msg = xml.sax.saxutils.escape(str(message))
                ps_script = f"""
$ErrorActionPreference = 'Stop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null

$template = @"
<toast>
    <visual>
        <binding template="ToastText02">
            <text id="1">{esc_title}</text>
            <text id="2">{esc_msg}</text>
        </binding>
    </visual>
</toast>
"@

$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml($template)
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("ComfyUI").Show($toast)
"""
                child_env = {
                    k: v for k, v in os.environ.items()
                    if k not in ("CIVITAI_API_KEY", "TMDB_API_KEY")
                }
                subprocess.Popen(["powershell", "-NoProfile", "-Command", ps_script], env=child_env, creationflags=subprocess.CREATE_NO_WINDOW)
            elif sys.platform == 'darwin':
                # macOS native AppleScript Notification
                escape_title = str(title).replace('\\', '\\\\').replace('"', '\\"')
                escape_message = str(message).replace('\\', '\\\\').replace('"', '\\"')
                apple_script = f'display notification "{escape_message}" with title "{escape_title}"'
                child_env = {
                    k: v for k, v in os.environ.items()
                    if k not in ("CIVITAI_API_KEY", "TMDB_API_KEY")
                }
                subprocess.Popen(["osascript", "-e", apple_script], env=child_env)
            else:
                # Linux dbus notify-send
                child_env = {
                    k: v for k, v in os.environ.items()
                    if k not in ("CIVITAI_API_KEY", "TMDB_API_KEY")
                }
                subprocess.Popen(["notify-send", title, message], env=child_env)
        except Exception as e:
            print(f"[SaturnNodes] Failed to send OS notification: {e}")

    def decide(self, disable, send_os_notification, timeout, unique_id=None):
        if disable:
            return (False,)

        if not unique_id:
            return (False,)

        # Register wait BEFORE notifying frontend to eliminate click-before-register TOCTOU (AUD-087)
        server = getattr(PromptServer, "instance", None)
        prompt_id = get_current_prompt_id(server)
        event = threading.Event()
        DecisionManager.register_wait(unique_id, event, prompt_id=prompt_id)

        if server is not None and hasattr(server, "send_sync"):
            server.send_sync("saturnnodes_decision_waiting", {"node_id": unique_id, "prompt_id": prompt_id})

        if send_os_notification:
            self.send_notification("ComfyUI SaturnNodes", "Workflow paused! Waiting for your decision.")

        import time
        try:
            if timeout > 0:
                end_time = time.time() + timeout
                while time.time() < end_time and not event.is_set():
                    comfy.model_management.throw_exception_if_processing_interrupted()
                    event.wait(0.5)
                if not event.is_set():
                    print(f"[SaturnNodes] Node {unique_id} timed out. Auto-continuing...")
                    DecisionManager.unregister_wait(unique_id, prompt_id=prompt_id)
                    if server is not None and hasattr(server, "send_sync"):
                        server.send_sync("saturnnodes_decision_resolved", {"node_id": unique_id, "prompt_id": prompt_id})
                    return (False,)
            else:
                while not event.is_set():
                    comfy.model_management.throw_exception_if_processing_interrupted()
                    event.wait(0.5)
        except BaseException:
            # Must catch BaseException so InterruptProcessingException(BaseException) cleans up UI & wait (AUD-008)
            DecisionManager.unregister_wait(unique_id, prompt_id=prompt_id)
            if server is not None and hasattr(server, "send_sync"):
                server.send_sync("saturnnodes_decision_resolved", {"node_id": unique_id, "prompt_id": prompt_id})
            raise

        # Retrieve action
        action = DecisionManager.get_action(unique_id, prompt_id=prompt_id)

        # Notify frontend that the decision has been resolved
        if server is not None and hasattr(server, "send_sync"):
            server.send_sync("saturnnodes_decision_resolved", {"node_id": unique_id, "prompt_id": prompt_id})

        if action == "cancel":
            print(f"[SaturnNodes] Node {unique_id} cancelled.")
            return (True,)
        elif action == "stop":
            print(f"[SaturnNodes] Node {unique_id} stopped workflow.")
            stop_dispatched = False
            active_prompt_id = prompt_id or get_current_prompt_id(server)
            if active_prompt_id:
                try:
                    pq = getattr(server, "prompt_queue", None) if server is not None else None
                    if pq is not None and hasattr(pq, "interrupt_if_running"):
                        pq.interrupt_if_running(active_prompt_id)
                        stop_dispatched = True
                except Exception as e:
                    print(f"[SaturnNodes] Notice: interrupt_if_running: {e}")
            try:
                import nodes
                if hasattr(nodes, "interrupt_processing"):
                    nodes.interrupt_processing()
                    stop_dispatched = True
            except Exception as e:
                print(f"[SaturnNodes] Notice: nodes.interrupt_processing: {e}")
            try:
                comfy.model_management.interrupt_current_processing()
                stop_dispatched = True
            except Exception as e:
                print(f"[SaturnNodes] Notice: interrupt_current_processing: {e}")

            if not stop_dispatched:
                print(f"[SaturnNodes] Notice: Core cancellation hooks bypassed; halting via InterruptProcessingException.")

            # Raise exception to halt this thread instantly
            try:
                raise comfy.model_management.InterruptProcessingException("Workflow stopped by SaturnNodes Decision Node.")
            except AttributeError:
                raise RuntimeError("Workflow stopped by SaturnNodes Decision Node.")

        print(f"[SaturnNodes] Node {unique_id} continuing.")
        return (False,)


# Register API Route
_decision_server = getattr(PromptServer, "instance", None)
if _decision_server is not None and hasattr(_decision_server, "routes"):
    @_decision_server.routes.post("/saturnnodes/decision")
    async def handle_decision(request):
        if not is_authenticated_local_request(request):
            return web.json_response({"error": "Forbidden: Local authenticated access only"}, status=403)
        try:
            data = await request.json()
            node_id = data.get("node_id")
            action = data.get("action")
            prompt_id = data.get("prompt_id")

            if not isinstance(node_id, (str, int)):
                return web.json_response({"status": "error", "message": "Invalid node_id."}, status=400)
            if action not in VALID_DECISION_ACTIONS:
                return web.json_response({"status": "error", "message": "Invalid action."}, status=400)

            if DecisionManager.trigger_action(node_id, action, prompt_id=prompt_id):
                return web.json_response({"status": "ok"})
            else:
                return web.json_response({"status": "error", "message": "Node is not waiting."}, status=400)
        except Exception as e:
            return web.json_response({"status": "error", "message": str(e)}, status=500)
