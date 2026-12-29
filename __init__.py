import asyncio
import math
import os
import re
import sys
import threading
from aiohttp import web
from server import PromptServer

__version__ = "2.8.1"

from .nodes.queue_control import (
    setup_queue_control_routes,
    pause_manager,
    tray_manager,
    queue_counter_tray_manager,
    persistent_queue_manager,
    is_persistent_queue_enabled
)
from .nodes.tray_icon import is_tray_icon_enabled, is_queue_counter_tray_enabled
from .nodes.assets_restore import (
    assets_restore_manager,
    is_assets_restore_enabled,
    is_native_assets_db_enabled,
)
from .nodes.lora_loader import (
    FolderLoraLoader,
    FolderLoraLoaderPretty,
    VisualLoraLoader
)
from .nodes.auto_watcher import LoadImageFromFolder
from .nodes.load_recent import LoadRecentOutputs
from .nodes.preview_latent import PreviewLatentLiveNode
from .nodes.decision_node import SaturnDecision
from .nodes.aspect_ratio import TextAspectRatioFinder, PreviewImageSizeAspectRatio
from .nodes.lora_finder import TextLoraFinder
from .nodes.prompt_iterator import PromptQueueIterator
from .nodes.prompt_counter import PromptCounter
from .nodes.text_replacer import MultiTextReplacer
from .nodes.text_split import SaturnTextSplit
from .nodes.local_runner import RunLocalFileNode, setup_local_runner_routes
from .nodes.mobile_gallery import setup_mobile_gallery_routes
from .nodes.stereogram import SaturnStereo3D
from .nodes.character_presets import CharacterPresetPicker, ApplyCharacterLoRAs
from .nodes.network_monitor import install_network_monitor
from .nodes.utils import (
    get_saturnnodes_user_dir,
    get_env_setting,
    is_local_request,
    is_same_origin_or_direct,
    is_safe_path,
    get_csrf_token,
    is_authenticated_local_request,
    atomic_write_text,
    atomic_write_json,
    parse_env_bool,
    invalidate_env_settings_cache,
    prune_state_file_on_disk,
)

NODE_CLASS_MAPPINGS = {
    "FolderLoraLoader": FolderLoraLoader,
    "FolderLoraLoaderPretty": FolderLoraLoaderPretty,
    "VisualLoraLoader": VisualLoraLoader,
    "LoadImageFromFolder": LoadImageFromFolder,
    "LoadRecentOutputs": LoadRecentOutputs,
    "PreviewLatentLive": PreviewLatentLiveNode,
    "SaturnDecision": SaturnDecision,
    "TextAspectRatioFinder": TextAspectRatioFinder,
    "PreviewImageSizeAspectRatio": PreviewImageSizeAspectRatio,
    "TextLoraFinder": TextLoraFinder,
    "PromptQueueIterator": PromptQueueIterator,
    "PromptCounter": PromptCounter,
    "MultiTextReplacer": MultiTextReplacer,
    "SaturnTextSplit": SaturnTextSplit,
    "RunLocalFileNode": RunLocalFileNode,
    "SaturnStereo3D": SaturnStereo3D,
    "CharacterPresetPicker": CharacterPresetPicker,
    "ApplyCharacterLoRAs": ApplyCharacterLoRAs,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "FolderLoraLoader": "🪐 📁 LoRA Loader (Folder)",
    "FolderLoraLoaderPretty": "🪐 ✨ LoRA Loader (Pretty)",
    "VisualLoraLoader": "🪐 🖼️ Visual LoRA Loader",
    "LoadImageFromFolder": "🪐 📂 Load Image From Folder",
    "LoadRecentOutputs": "🪐 ⏱️ Recent Outputs",
    "PreviewLatentLive": "🪐 👁️ Live Latent Preview",
    "SaturnDecision": "🪐 ⏸️ Saturn Decision",
    "TextAspectRatioFinder": "🪐 📐 Text Aspect Ratio Finder",
    "PreviewImageSizeAspectRatio": "🪐 📐 Preview Image Size & Aspect Ratio",
    "TextLoraFinder": "🪐 🔎 Text LoRA Finder & Loader",
    "PromptQueueIterator": "🪐 🔄 Prompt Queue Iterator",
    "PromptCounter": "🪐 📝 Prompt Counter",
    "MultiTextReplacer": "🪐 🔤 Multi Text Replacer",
    "SaturnTextSplit": "🪐 ✂️ Text Split",
    "RunLocalFileNode": "🪐 ⚡ Run Local File",
    "SaturnStereo3D": "🪐 👓 Stereoscopic 3D Generator",
    "CharacterPresetPicker": "🪐 🧑‍🎤 Character Preset Picker",
    "ApplyCharacterLoRAs": "🪐 🧬 Apply Character LoRAs",
}

ALL_SATURN_NODE_CLASSES = dict(NODE_CLASS_MAPPINGS)
ALL_SATURN_NODE_DISPLAY_NAMES = dict(NODE_DISPLAY_NAME_MAPPINGS)
ALL_SATURN_NODE_KEYS = list(NODE_CLASS_MAPPINGS)

def get_saturn_nodes_info():
    """Returns sorted node metadata auto-generated from NODE_CLASS_MAPPINGS and NODE_DISPLAY_NAME_MAPPINGS."""
    import re
    info_list = []
    category_order = ["Loaders", "Automation", "Previews", "3D & Previews", "Utils"]

    for key in ALL_SATURN_NODE_KEYS:
        cls = ALL_SATURN_NODE_CLASSES.get(key)
        cat = getattr(cls, "CATEGORY", "🪐 SaturnNodes/Utils") if cls else "🪐 SaturnNodes/Utils"
        subcat = cat.split("/")[-1].strip() if "/" in cat else "Utils"
        disp = ALL_SATURN_NODE_DISPLAY_NAMES.get(key, key)
        clean_name = re.sub(r'^[^a-zA-Z0-9\(]+', '', disp).strip()
        if not clean_name:
            clean_name = key

        info_list.append({
            "key": key,
            "category": subcat,
            "clean_name": clean_name,
            "name": f"{subcat} / {clean_name}",
            "desc": disp
        })

    def sort_key(item):
        cat = item["category"]
        cat_idx = category_order.index(cat) if cat in category_order else 999
        return (cat_idx, item["name"])

    info_list.sort(key=sort_key)
    return info_list

_DISABLED_NODES_LOCK = threading.RLock()

def load_disabled_nodes():
    """Loads set of user-disabled SaturnNodes from user settings directory."""
    with _DISABLED_NODES_LOCK:
        try:
            import json
            user_dir = get_saturnnodes_user_dir()
            path = os.path.join(user_dir, "disabled_nodes.json")
            if os.path.isfile(path):
                with open(path, "r", encoding="utf-8") as f:
                    data = json.load(f)
                    if isinstance(data, list):
                        return set(data)
        except Exception as e:
            print(f"[SaturnNodes] Notice: Unable to load disabled_nodes.json: {e}")
        return set()

def save_disabled_nodes(disabled_set):
    """Saves set of user-disabled SaturnNodes atomically."""
    with _DISABLED_NODES_LOCK:
        user_dir = get_saturnnodes_user_dir()
        os.makedirs(user_dir, exist_ok=True)
        path = os.path.join(user_dir, "disabled_nodes.json")
        atomic_write_json(path, sorted(list(disabled_set)), indent=2)

# Filter disabled nodes (all enabled by default when disabled_nodes.json is empty)
_active_disabled_nodes = load_disabled_nodes()
if _active_disabled_nodes:
    for _node_name in _active_disabled_nodes:
        NODE_CLASS_MAPPINGS.pop(_node_name, None)
        NODE_DISPLAY_NAME_MAPPINGS.pop(_node_name, None)

WEB_DIRECTORY = "./web"
__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]

server = getattr(PromptServer, "instance", None)
if server is not None and hasattr(server, "routes"):
    setup_queue_control_routes(server)
    setup_local_runner_routes(server)
    setup_mobile_gallery_routes(server)
    routes = server.routes
else:
    routes = web.RouteTableDef()

USER_DIR = get_saturnnodes_user_dir()
ENV_FILE = os.path.join(USER_DIR, ".env")

def print_startup_banner():
    # Enable ANSI escape sequences on Windows console if available
    if os.name == "nt":
        try:
            import ctypes
            kernel32 = ctypes.windll.kernel32
            kernel32.SetConsoleMode(kernel32.GetStdHandle(-11), 7)
        except Exception:
            pass

    # Saturn Brand Colors (Amber, Gold, Warm Sand, White)
    AMBER = "\033[1;38;2;245;158;11m"
    GOLD = "\033[38;2;251;191;36m"
    SAND = "\033[38;2;222;203;178m"
    WHITE = "\033[97m"
    RESET = "\033[0m"

    active_count = len(NODE_DISPLAY_NAME_MAPPINGS)
    total_count = len(ALL_SATURN_NODE_KEYS)
    disabled_count = len(_active_disabled_nodes) if _active_disabled_nodes else 0
    total_str = f"{active_count}/{total_count} nodes loaded"
    if disabled_count > 0:
        total_str += f" ({disabled_count} disabled in settings)"

    print()
    print(f"{AMBER}[ComfyUI-SaturnNodes]{RESET} {SAND}Version:{RESET} {WHITE}{__version__}{RESET}")
    print(f"  {GOLD}*{RESET} {SAND}Loaded:{RESET} {WHITE}Visual LoRA Loader, LoRA Folder Loaders, Character Presets{RESET}")
    print(f"  {GOLD}*{RESET} {SAND}Loaded:{RESET} {WHITE}Live Latent Preview & Floating Dock{RESET}")
    print(f"  {GOLD}*{RESET} {SAND}Loaded:{RESET} {WHITE}Stereoscopic 3D Generator{RESET}")
    print(f"  {GOLD}*{RESET} {SAND}Loaded:{RESET} {WHITE}Prompt Queue Iterator, Prompt Counter, Text Tools{RESET}")
    print(f"  {GOLD}*{RESET} {SAND}Loaded:{RESET} {WHITE}Queue Pause, Persistent Queue, Local Runner, Remote Connection Monitor{RESET}")
    print()

    # System status lines
    try:
        tray_parts = []
        if is_tray_icon_enabled() and getattr(tray_manager, "_is_running", False):
            tray_parts.append("Pause tray started")
        if is_queue_counter_tray_enabled() and getattr(queue_counter_tray_manager, "_is_running", False):
            tray_parts.append("Stealth queue counter tray started")
        if tray_parts:
            tray_str = "System tray: " + ", ".join(tray_parts) + "."
        elif not is_tray_icon_enabled() and not is_queue_counter_tray_enabled():
            tray_str = "System tray icons disabled in settings."
        else:
            tray_str = "System tray icon not started."
    except Exception:
        tray_str = "System tray icons disabled in settings."

    try:
        if is_native_assets_db_enabled():
            assets_str = "Legacy Assets restore skipped (native ComfyUI Assets DB enabled)."
        elif is_assets_restore_enabled():
            r_count = getattr(assets_restore_manager, "restored_count", 0)
            assets_str = f"Restored {r_count} recent image(s) into Assets pane."
        else:
            assets_str = "No images restored into Assets pane (disabled in settings)."
    except Exception:
        assets_str = "Assets pane restore ready."

    try:
        if is_persistent_queue_enabled():
            p_items = getattr(persistent_queue_manager, "persistent_items", [])
            q_count = len(p_items) if p_items else 0
            queue_str = f"Loaded {q_count} saved queue item(s)."
        else:
            queue_str = "No saved queue items loaded (disabled in settings)."
    except Exception:
        queue_str = "Persistent queue manager ready."

    print(f"  {GOLD}*{RESET} {WHITE}{tray_str}{RESET}")
    print(f"  {GOLD}*{RESET} {WHITE}{assets_str}{RESET}")
    print(f"  {GOLD}*{RESET} {WHITE}{queue_str}{RESET}")
    print(f"{AMBER}Total: {total_str}{RESET}")
    print()

try:
    print_startup_banner()
except Exception:
    print(f"\n[ComfyUI-SaturnNodes] Version: {__version__} - Total: {len(NODE_DISPLAY_NAME_MAPPINGS)}/{len(ALL_SATURN_NODE_KEYS)} nodes loaded\n")

@routes.get("/saturnnodes/auth/token")
async def get_csrf_token_endpoint(request):
    if not (is_local_request(request) and is_same_origin_or_direct(request)):
        return web.json_response({"error": "Forbidden: Local access only"}, status=403)
    return web.json_response({"csrf_token": get_csrf_token()})

@routes.get("/saturnnodes/get_image_prompt")
async def get_image_prompt_endpoint(request):
    if not (is_local_request(request) and is_same_origin_or_direct(request)):
        return web.json_response({"success": False, "error": "Forbidden: Local access only"}, status=403)
    try:
        import folder_paths
        filename = request.query.get("filename")
        subfolder = request.query.get("subfolder", "")
        folder_type = request.query.get("type", "output")

        if not filename:
            return web.json_response({"success": False, "error": "Missing filename"}, status=400)

        if folder_type == "input":
            base_dir = folder_paths.get_input_directory()
        elif folder_type == "temp":
            base_dir = folder_paths.get_temp_directory()
        else:
            base_dir = folder_paths.get_output_directory()

        if subfolder:
            subfolder_clean = str(subfolder).strip().lstrip("/\\")
            filepath = os.path.join(base_dir, subfolder_clean, filename)
        else:
            filepath = os.path.join(base_dir, filename)

        def _resolve_and_extract():
            if not is_safe_path(filepath, [base_dir]) or not os.path.exists(filepath) or not os.path.isfile(filepath):
                return None
            from .nodes.prompt_metadata import extract_metadata_from_image
            return extract_metadata_from_image(filepath)

        result = await asyncio.to_thread(_resolve_and_extract)
        if result is None:
            return web.json_response({"success": False, "error": "File not found or forbidden"}, status=404)
        prompt, width, height = result

        return web.json_response({
            "success": True,
            "prompt": prompt,
            "filename": filename,
            "width": width,
            "height": height
        })
    except Exception as e:
        return web.json_response({"success": False, "error": str(e)}, status=500)

_ENV_WRITE_LOCK = threading.Lock()

_DEFAULT_PAUSE_UNPAUSED_COLOR = "#16a34a"
_DEFAULT_PAUSE_PAUSED_COLOR = "#ea580c"
_HEX_COLOR_RE = re.compile(r"^#?([0-9a-fA-F]{6})$")

_DEFAULT_PAUSE_STATES = ("Running", "Paused")
_DEFAULT_PAUSE_MODES = ("after_finish", "instant")
_PERSISTENT_QUEUE_RESTORED_STATES = ("Match Default", "Force Paused", "Force Running")

_REVEALABLE_API_KEYS = {
    "civitai_api_key": "CIVITAI_API_KEY",
    "tmdb_api_key": "TMDB_API_KEY",
}

_BOOL_SETTING_DEFAULTS = {
    "enable_persistent_queue": True,
    "enable_civitai_scraping": False,
    "enable_tmdb_scraping": False,
    "enable_lora_usage": True,
    "enable_character_usage": True,
    "enable_tray_icon": False,
    "enable_queue_counter_tray": False,
    "enable_assets_restore": True,
    "clear_prompt_iterator_on_launch": False,
    "enable_process_management": False,
    "enable_local_file_execution": False,
    "enable_mobile_gallery": False,
    "enable_remote_access_monitor": True,
    "notify_remote_connections": True,
    "persist_pause_state": False,
    "restore_assets_recursive": True,
    "show_restored_generation_time": True,
    "copy_prompt_check_parameters": True,
    "copy_prompt_check_graph": True,
}

_INT_SETTING_BOUNDS = {
    "restore_assets_count": (1, 1000, 64),
    "persistent_queue_max_retries": (0, 10, 0),
}

_HEX_COLOR_DEFAULTS = {
    "pause_button_unpaused_color": _DEFAULT_PAUSE_UNPAUSED_COLOR,
    "pause_button_paused_color": _DEFAULT_PAUSE_PAUSED_COLOR,
}

# Maps incoming JSON key -> env variable name
_SETTINGS_SCHEMA = {
    "civitai_api_key": "CIVITAI_API_KEY",
    "tmdb_api_key": "TMDB_API_KEY",
    "enable_persistent_queue": "ENABLE_PERSISTENT_QUEUE",
    "default_pause_state": "DEFAULT_PAUSE_STATE",
    "default_pause_mode": "DEFAULT_PAUSE_MODE",
    "enable_civitai_scraping": "ENABLE_CIVITAI_SCRAPING",
    "enable_tmdb_scraping": "ENABLE_TMDB_SCRAPING",
    "enable_lora_usage": "ENABLE_LORA_USAGE",
    "enable_character_usage": "ENABLE_CHARACTER_USAGE",
    "enable_tray_icon": "ENABLE_TRAY_ICON",
    "enable_queue_counter_tray": "ENABLE_QUEUE_COUNTER_TRAY",
    "enable_assets_restore": "ENABLE_ASSETS_RESTORE",
    "restore_assets_count": "RESTORE_ASSETS_COUNT",
    "clear_prompt_iterator_on_launch": "CLEAR_PROMPT_ITERATOR_ON_LAUNCH",
    "persistent_queue_restored_state": "PERSISTENT_QUEUE_RESTORED_STATE",
    "enable_process_management": "ALLOW_PROCESS_MANAGEMENT",
    "enable_local_file_execution": "ENABLE_LOCAL_FILE_EXECUTION",
    "enable_mobile_gallery": "ENABLE_MOBILE_GALLERY",
    "enable_remote_access_monitor": "ENABLE_REMOTE_ACCESS_MONITOR",
    "notify_remote_connections": "NOTIFY_REMOTE_CONNECTIONS",
    "persistent_queue_max_retries": "PERSISTENT_QUEUE_MAX_RETRIES",
    "persist_pause_state": "PERSIST_PAUSE_STATE",
    "restore_assets_recursive": "RESTORE_ASSETS_RECURSIVE",
    "show_restored_generation_time": "SHOW_RESTORED_GENERATION_TIME",
    "pause_button_unpaused_color": "PAUSE_BUTTON_UNPAUSED_COLOR",
    "pause_button_paused_color": "PAUSE_BUTTON_PAUSED_COLOR",
    "copy_prompt_check_parameters": "COPY_PROMPT_CHECK_PARAMETERS",
    "copy_prompt_check_graph": "COPY_PROMPT_CHECK_GRAPH",
}

def _clean_env_val(v):
    if v is None:
        return None
    return str(v).replace("\n", "").replace("\r", "").strip()

def _normalize_hex_color(value):
    if not isinstance(value, str):
        return None
    match = _HEX_COLOR_RE.match(value.strip())
    if not match:
        return None
    return f"#{match.group(1).lower()}"

def _parse_clamped_int(value, min_val, max_val):
    if value is None or isinstance(value, bool):
        return None
    try:
        if isinstance(value, float):
            if not math.isfinite(value):
                return None
            num = int(value)
        else:
            raw = str(value).strip()
            if not raw:
                return None
            num = int(raw)
    except (TypeError, ValueError, OverflowError):
        return None
    return max(min_val, min(max_val, num))

def _normalize_enum(value, allowlist, aliases=None):
    if not isinstance(value, str):
        return None
    cleaned = value.replace("\n", "").replace("\r", "").strip()
    if not cleaned:
        return None
    low = cleaned.lower()
    if aliases and low in aliases:
        return aliases[low]
    for allowed in allowlist:
        if low == allowed.lower():
            return allowed
    return None

def _mask_api_key_hint(raw_key):
    key = (raw_key or "").strip()
    if len(key) >= 8:
        return "\u2022\u2022\u2022\u2022" + key[-4:]
    return ""

def _env_bool(key, default=False):
    return parse_env_bool(get_env_setting(key, "true" if default else "false"), default=default)

def _env_int(key, default, min_val=None, max_val=None):
    lo = min_val if min_val is not None else -10**18
    hi = max_val if max_val is not None else 10**18
    val = _parse_clamped_int(get_env_setting(key, str(default)), lo, hi)
    return default if val is None else val

def _env_enum(key, allowlist, default, aliases=None):
    raw = get_env_setting(key, default)
    normalized = _normalize_enum(raw, allowlist, aliases=aliases)
    return normalized if normalized is not None else default

def _env_hex_color(key, default):
    raw = get_env_setting(key, default)
    normalized = _normalize_hex_color(raw)
    return normalized if normalized is not None else default

def _normalize_setting_value(json_key, raw_value):
    if raw_value is None:
        return None
    if json_key in _BOOL_SETTING_DEFAULTS:
        if isinstance(raw_value, bool):
            return "true" if raw_value else "false"
        cleaned = _clean_env_val(raw_value)
        if cleaned is None:
            return None
        if cleaned.lower() not in {"true", "1", "yes", "on", "false", "0", "no", "off"}:
            return None
        return "true" if parse_env_bool(cleaned, default=_BOOL_SETTING_DEFAULTS[json_key]) else "false"
    if json_key in _INT_SETTING_BOUNDS:
        lo, hi, _default = _INT_SETTING_BOUNDS[json_key]
        clamped = _parse_clamped_int(raw_value, lo, hi)
        return str(clamped) if clamped is not None else None
    if json_key in _HEX_COLOR_DEFAULTS:
        return _normalize_hex_color(_clean_env_val(raw_value))
    if json_key == "default_pause_state":
        return _normalize_enum(_clean_env_val(raw_value), _DEFAULT_PAUSE_STATES)
    if json_key == "default_pause_mode":
        return _normalize_enum(
            _clean_env_val(raw_value),
            _DEFAULT_PAUSE_MODES,
            aliases={"instantly": "instant"},
        )
    if json_key == "persistent_queue_restored_state":
        return _normalize_enum(_clean_env_val(raw_value), _PERSISTENT_QUEUE_RESTORED_STATES)
    return _clean_env_val(raw_value)

@routes.get("/saturnnodes/settings")
async def get_settings(request):
    if not is_authenticated_local_request(request):
        return web.json_response({"error": "Forbidden: Local authenticated access only"}, status=403)
    civitai_key = (get_env_setting("CIVITAI_API_KEY", "") or "").strip()
    tmdb_key = (get_env_setting("TMDB_API_KEY", "") or "").strip()
    # Return the full settings surface without leaking raw API keys.
    return web.json_response({
        "version": __version__,
        "native_assets_enabled": is_native_assets_db_enabled(),
        "civitai_api_key_configured": bool(civitai_key),
        "civitai_api_key_hint": _mask_api_key_hint(civitai_key),
        "tmdb_api_key_configured": bool(tmdb_key),
        "tmdb_api_key_hint": _mask_api_key_hint(tmdb_key),
        "enable_civitai_scraping": _env_bool("ENABLE_CIVITAI_SCRAPING", False),
        "enable_tmdb_scraping": _env_bool("ENABLE_TMDB_SCRAPING", False),
        "enable_lora_usage": _env_bool("ENABLE_LORA_USAGE", True),
        "enable_character_usage": _env_bool("ENABLE_CHARACTER_USAGE", True),
        "enable_persistent_queue": _env_bool("ENABLE_PERSISTENT_QUEUE", True),
        "persistent_queue_restored_state": _env_enum(
            "PERSISTENT_QUEUE_RESTORED_STATE",
            _PERSISTENT_QUEUE_RESTORED_STATES,
            "Match Default",
        ),
        "persistent_queue_max_retries": _env_int("PERSISTENT_QUEUE_MAX_RETRIES", 0, 0, 10),
        "persist_pause_state": _env_bool("PERSIST_PAUSE_STATE", False),
        "default_pause_state": _env_enum("DEFAULT_PAUSE_STATE", _DEFAULT_PAUSE_STATES, "Running"),
        "default_pause_mode": _env_enum(
            "DEFAULT_PAUSE_MODE",
            _DEFAULT_PAUSE_MODES,
            "after_finish",
            aliases={"instantly": "instant"},
        ),
        "pause_button_unpaused_color": _env_hex_color("PAUSE_BUTTON_UNPAUSED_COLOR", _DEFAULT_PAUSE_UNPAUSED_COLOR),
        "pause_button_paused_color": _env_hex_color("PAUSE_BUTTON_PAUSED_COLOR", _DEFAULT_PAUSE_PAUSED_COLOR),
        "enable_tray_icon": _env_bool("ENABLE_TRAY_ICON", False),
        "enable_queue_counter_tray": _env_bool("ENABLE_QUEUE_COUNTER_TRAY", False),
        "enable_assets_restore": _env_bool("ENABLE_ASSETS_RESTORE", True),
        "restore_assets_count": _env_int("RESTORE_ASSETS_COUNT", 64, 1, 1000),
        "restore_assets_recursive": _env_bool("RESTORE_ASSETS_RECURSIVE", True),
        "show_restored_generation_time": _env_bool("SHOW_RESTORED_GENERATION_TIME", True),
        "enable_process_management": _env_bool("ALLOW_PROCESS_MANAGEMENT", False),
        "enable_local_file_execution": _env_bool("ENABLE_LOCAL_FILE_EXECUTION", False),
        "enable_mobile_gallery": _env_bool("ENABLE_MOBILE_GALLERY", False),
        "enable_remote_access_monitor": _env_bool("ENABLE_REMOTE_ACCESS_MONITOR", True),
        "notify_remote_connections": _env_bool("NOTIFY_REMOTE_CONNECTIONS", True),
        "clear_prompt_iterator_on_launch": _env_bool("CLEAR_PROMPT_ITERATOR_ON_LAUNCH", False),
        "copy_prompt_check_parameters": _env_bool("COPY_PROMPT_CHECK_PARAMETERS", True),
        "copy_prompt_check_graph": _env_bool("COPY_PROMPT_CHECK_GRAPH", True),
    })

@routes.post("/saturnnodes/settings/reveal_key")
async def reveal_api_key(request):
    if not is_authenticated_local_request(request):
        return web.json_response({"error": "Forbidden: Local authenticated access only"}, status=403)
    try:
        data = await request.json()
    except Exception:
        return web.json_response({"error": "Invalid JSON body"}, status=400)
    if not isinstance(data, dict):
        return web.json_response({"error": "Invalid JSON body"}, status=400)
    env_key = _REVEALABLE_API_KEYS.get(data.get("key"))
    if not env_key:
        return web.json_response({"error": "Invalid key name"}, status=400)
    raw_key = (get_env_setting(env_key, "") or "").strip()
    return web.json_response({"value": raw_key})

@routes.post("/saturnnodes/settings")
async def save_settings(request):
    if not is_authenticated_local_request(request):
        return web.json_response({"error": "Forbidden: Local authenticated access only"}, status=403)
    try:
        data = await request.json()
        if not isinstance(data, dict):
            return web.json_response({"status": "error", "message": "Invalid JSON body"}, status=400)

        updates = {}
        for json_key, env_key in _SETTINGS_SCHEMA.items():
            if json_key not in data:
                continue
            val = _normalize_setting_value(json_key, data.get(json_key))
            if val is not None:
                updates[env_key] = val

        if not updates:
            return web.json_response({"status": "ok"})

        def _persist_and_apply():
            with _ENV_WRITE_LOCK:
                lines = []
                if os.path.exists(ENV_FILE):
                    # Do NOT swallow read errors into lines=[] — abort with HTTP 500
                    # so transient locks/encoding issues can never wipe existing .env keys (AUD-081).
                    with open(ENV_FILE, "r", encoding="utf-8-sig") as f:
                        lines = f.readlines()

                # Deduplicate any repeated .env keys, preserving last-occurrence-wins
                # semantics for untouched keys and writing each updated key once.
                last_key_index = {}
                parsed_line_keys = []
                for idx, line in enumerate(lines):
                    stripped = line.strip()
                    if stripped and not stripped.startswith("#") and "=" in stripped:
                        k = stripped.split("=", 1)[0].strip()
                        if k:
                            last_key_index[k] = idx
                            parsed_line_keys.append(k)
                            continue
                    parsed_line_keys.append(None)

                new_lines = []
                written = set()
                for idx, line in enumerate(lines):
                    k = parsed_line_keys[idx]
                    if k is None:
                        new_lines.append(line)
                        continue
                    if last_key_index.get(k) != idx:
                        continue
                    if k in updates:
                        new_lines.append(f"{k}={updates[k]}\n")
                        written.add(k)
                    else:
                        new_lines.append(line if line.endswith("\n") else line + "\n")

                if new_lines and not new_lines[-1].endswith("\n"):
                    new_lines[-1] = new_lines[-1] + "\n"

                for env_key, val in updates.items():
                    if env_key not in written:
                        new_lines.append(f"{env_key}={val}\n")

                atomic_write_text(ENV_FILE, "".join(new_lines))

                # Never copy plaintext API keys into process-wide os.environ where
                # child subprocesses could inherit them (AUD-082); they are read from .env.
                secret_env_keys = set(_REVEALABLE_API_KEYS.values())
                for env_key, val in updates.items():
                    if env_key in secret_env_keys:
                        os.environ.pop(env_key, None)
                    else:
                        os.environ[env_key] = val

                invalidate_env_settings_cache()

            if "ENABLE_TRAY_ICON" in updates:
                tray_manager.set_enabled(parse_env_bool(updates["ENABLE_TRAY_ICON"], default=False))

            if "ENABLE_QUEUE_COUNTER_TRAY" in updates:
                queue_counter_tray_manager.set_enabled(
                    parse_env_bool(updates["ENABLE_QUEUE_COUNTER_TRAY"], default=False)
                )

            if "PAUSE_BUTTON_UNPAUSED_COLOR" in updates or "PAUSE_BUTTON_PAUSED_COLOR" in updates:
                tray_manager.update_status()

            if "PERSIST_PAUSE_STATE" in updates:
                pause_manager.persist_state = parse_env_bool(updates["PERSIST_PAUSE_STATE"], default=False)
                if pause_manager.persist_state:
                    pause_manager._persist_pause_state()
                else:
                    try:
                        if os.path.exists(pause_manager.state_file):
                            os.remove(pause_manager.state_file)
                    except OSError:
                        pass

        await asyncio.to_thread(_persist_and_apply)

    except Exception as e:
        print(f"[SaturnNodes] Error saving settings to .env: {e}")
        return web.json_response({"status": "error", "message": str(e)}, status=500)

    return web.json_response({"status": "ok"})

@routes.get("/saturnnodes/disabled_nodes")
async def get_disabled_nodes_endpoint(request):
    if not (is_local_request(request) and is_same_origin_or_direct(request)):
        return web.json_response({"error": "Forbidden: Local access only"}, status=403)
    return web.json_response({
        "disabled_nodes": sorted(list(load_disabled_nodes())),
        "all_nodes": ALL_SATURN_NODE_KEYS,
        "nodes_info": get_saturn_nodes_info()
    })

@routes.post("/saturnnodes/disabled_nodes")
async def save_disabled_nodes_endpoint(request):
    if not is_authenticated_local_request(request):
        return web.json_response({"error": "Forbidden: Local authenticated access only"}, status=403)
    try:
        data = await request.json()
        if not isinstance(data, dict):
            return web.json_response({"error": "Invalid format"}, status=400)
        valid_keys = set(ALL_SATURN_NODE_KEYS)

        # Atomic single-node patch: {"node": "NodeClassName", "enabled": true|false}
        if "node" in data and "enabled" in data:
            node_name = str(data.get("node", "")).strip()
            if node_name not in valid_keys:
                return web.json_response({"error": "Unknown node"}, status=400)
            raw_enabled = data.get("enabled")
            if isinstance(raw_enabled, bool):
                is_enabled = raw_enabled
            elif isinstance(raw_enabled, str) and raw_enabled.strip().lower() in {"true", "1", "yes", "on", "false", "0", "no", "off"}:
                is_enabled = parse_env_bool(raw_enabled, default=True)
            else:
                return web.json_response({"error": "Invalid enabled flag"}, status=400)
            with _DISABLED_NODES_LOCK:
                current = load_disabled_nodes() & valid_keys
                if is_enabled:
                    current.discard(node_name)
                else:
                    current.add(node_name)
                save_disabled_nodes(current)
                return web.json_response({"status": "ok", "disabled_nodes": sorted(list(current))})

        # Backward-compatible full-list replacement: {"disabled_nodes": [...]}
        disabled_list = data.get("disabled_nodes")
        if isinstance(disabled_list, list):
            with _DISABLED_NODES_LOCK:
                cleaned = {str(k) for k in disabled_list if str(k) in valid_keys}
                save_disabled_nodes(cleaned)
                return web.json_response({"status": "ok", "disabled_nodes": sorted(list(cleaned))})
        return web.json_response({"error": "Invalid format"}, status=400)
    except Exception as e:
        return web.json_response({"error": str(e)}, status=500)

@routes.post("/saturnnodes/scrapes/clear")
async def clear_scrapes_endpoint(request):
    if not is_authenticated_local_request(request):
        return web.json_response({"error": "Forbidden: Local authenticated access only"}, status=403)
    try:
        def _clear_scrapes():
            os.makedirs(USER_DIR, exist_ok=True)
            failed_file = os.path.join(USER_DIR, "failed_scrapes.json")
            atomic_write_text(failed_file, "{}")

        await asyncio.to_thread(_clear_scrapes)
        return web.json_response({"status": "ok"})
    except Exception as e:
        print(f"[SaturnNodes] Error clearing scrapes cache: {e}")
        return web.json_response({"status": "error", "message": str(e)}, status=500)

@routes.get("/saturnnodes/debug/export")
async def export_debug_profile(request):
    if not (is_local_request(request) and is_same_origin_or_direct(request)):
        return web.json_response({"error": "Forbidden: Local access only"}, status=403)
    try:
        import platform
        import json
        from datetime import datetime, timezone
        import torch

        # Safe GPU / hardware information
        cuda_avail = torch.cuda.is_available() if hasattr(torch, "cuda") else False
        device_name = torch.cuda.get_device_name(0) if cuda_avail else "CPU"

        # Check API key configuration status via get_env_setting (.env first, os.environ fallback)
        civitai_key = (get_env_setting("CIVITAI_API_KEY", "") or "").strip()
        tmdb_key = (get_env_setting("TMDB_API_KEY", "") or "").strip()

        # Calculate counts of local storage files safely
        def safe_json_count(filename):
            p = os.path.join(USER_DIR, filename)
            if os.path.exists(p):
                try:
                    with open(p, "r", encoding="utf-8") as f:
                        data = json.load(f)
                        return len(data) if isinstance(data, (list, dict)) else 0
                except Exception:
                    pass
            return 0

        def safe_jsonl_count(filename):
            p = os.path.join(USER_DIR, filename)
            if os.path.exists(p):
                try:
                    with open(p, "r", encoding="utf-8", errors="ignore") as f:
                        return sum(1 for line in f if line.strip())
                except Exception:
                    pass
            return 0

        debug_profile = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "package": "ComfyUI-SaturnNodes",
            "version": __version__,
            "system": {
                "os": platform.system(),
                "os_release": platform.release(),
                "os_version": platform.version(),
                "architecture": platform.machine(),
                "python_version": sys.version.split()[0],
                "torch_version": getattr(torch, "__version__", "unknown"),
                "cuda_available": cuda_avail,
                "device_name": device_name,
            },
            "registered_nodes_count": len(NODE_CLASS_MAPPINGS),
            "settings": {
                "enable_persistent_queue": get_env_setting("ENABLE_PERSISTENT_QUEUE", "true"),
                "default_pause_state": _env_enum("DEFAULT_PAUSE_STATE", _DEFAULT_PAUSE_STATES, "Running"),
                "default_pause_mode": _env_enum(
                    "DEFAULT_PAUSE_MODE",
                    _DEFAULT_PAUSE_MODES,
                    "after_finish",
                    aliases={"instantly": "instant"},
                ),
                "pause_button_unpaused_color": _env_hex_color("PAUSE_BUTTON_UNPAUSED_COLOR", _DEFAULT_PAUSE_UNPAUSED_COLOR),
                "pause_button_paused_color": _env_hex_color("PAUSE_BUTTON_PAUSED_COLOR", _DEFAULT_PAUSE_PAUSED_COLOR),
                "enable_civitai_scraping": get_env_setting("ENABLE_CIVITAI_SCRAPING", "false"),
                "enable_tmdb_scraping": get_env_setting("ENABLE_TMDB_SCRAPING", "false"),
                "enable_lora_usage": get_env_setting("ENABLE_LORA_USAGE", "true"),
                "enable_character_usage": get_env_setting("ENABLE_CHARACTER_USAGE", "true"),
                "enable_tray_icon": get_env_setting("ENABLE_TRAY_ICON", "false"),
                "enable_queue_counter_tray": get_env_setting("ENABLE_QUEUE_COUNTER_TRAY", "false"),
                "enable_assets_restore": get_env_setting("ENABLE_ASSETS_RESTORE", "true"),
                "native_assets_enabled": is_native_assets_db_enabled(),
                "restore_assets_count": str(_env_int("RESTORE_ASSETS_COUNT", 64, 1, 1000)),
                "restore_assets_recursive": get_env_setting("RESTORE_ASSETS_RECURSIVE", "true"),
                "show_restored_generation_time": get_env_setting("SHOW_RESTORED_GENERATION_TIME", "true"),
                "clear_prompt_iterator_on_launch": get_env_setting("CLEAR_PROMPT_ITERATOR_ON_LAUNCH", "false"),
                "copy_prompt_check_parameters": get_env_setting("COPY_PROMPT_CHECK_PARAMETERS", "true"),
                "copy_prompt_check_graph": get_env_setting("COPY_PROMPT_CHECK_GRAPH", "true"),
                "persistent_queue_restored_state": _env_enum(
                    "PERSISTENT_QUEUE_RESTORED_STATE",
                    _PERSISTENT_QUEUE_RESTORED_STATES,
                    "Match Default",
                ),
                "persistent_queue_max_retries": str(_env_int("PERSISTENT_QUEUE_MAX_RETRIES", 0, 0, 10)),
                "persist_pause_state": get_env_setting("PERSIST_PAUSE_STATE", "false"),
                "allow_process_management": get_env_setting("ALLOW_PROCESS_MANAGEMENT", "false"),
                "enable_local_file_execution": get_env_setting("ENABLE_LOCAL_FILE_EXECUTION", "false"),
                "enable_mobile_gallery": get_env_setting("ENABLE_MOBILE_GALLERY", "false"),
                "enable_remote_access_monitor": get_env_setting("ENABLE_REMOTE_ACCESS_MONITOR", "true"),
                "notify_remote_connections": get_env_setting("NOTIFY_REMOTE_CONNECTIONS", "true"),
                "civitai_api_key_configured": bool(civitai_key),
                "tmdb_api_key_configured": bool(tmdb_key),
            },
            "local_storage_stats": {
                "tracked_loras": safe_json_count("lora_usage.json"),
                "lora_cycle_states": safe_json_count("lora_loader_state.json"),
                "lora_hash_cached": safe_json_count("lora_hash_cache.json"),
                "character_usage": safe_json_count("character_usage.json"),
                "character_cycle_states": safe_json_count("character_cycle_state.json"),
                "generation_times": safe_json_count("generation_times.json"),
                "image_prompts_cached": safe_json_count("image_prompts_cache.json"),
                "failed_scrapes_cached": safe_json_count("failed_scrapes.json"),
                "prompt_iterator_queues": safe_json_count("prompt_iterator_state.json"),
                "persisted_queue_items": safe_json_count("persistent_queue.json"),
                "remote_connections_logged": safe_jsonl_count("remote_connections.jsonl"),
            }
        }
        return web.json_response(debug_profile)
    except Exception as e:
        return web.json_response({"error": str(e)}, status=500)


# Install remote (non-localhost) connection monitor middleware & local-only log routes
try:
    install_network_monitor(prompt_server=PromptServer.instance, tray_manager=tray_manager)
except Exception as _netmon_err:
    print(f"[SaturnNodes Network] Could not initialize remote connection monitor: {_netmon_err}")


def _run_startup_state_cleanup():
    """Background startup sweep to prune stale/excess entries and honor launch-clear flags."""
    try:
        from .nodes.prompt_iterator import is_clear_prompt_iterator_on_launch, clear_state as clear_prompt_iterator_state
        if is_clear_prompt_iterator_on_launch():
            if clear_prompt_iterator_state():
                print("[SaturnNodes] Startup cleanup cleared Prompt Queue Iterator state (CLEAR_PROMPT_ITERATOR_ON_LAUNCH=true).")
    except Exception:
        pass
    try:
        user_dir = get_saturnnodes_user_dir()
        targets = (
            ("character_cycle_state.json", 2),
            ("lora_loader_state.json", 4),
            ("prompt_iterator_state.json", 4),
        )
        total_removed = 0
        for filename, indent in targets:
            total_removed += prune_state_file_on_disk(
                os.path.join(user_dir, filename),
                indent=indent,
            )
        if total_removed > 0:
            print(f"[SaturnNodes] Startup cleanup pruned {total_removed} stale state entries.")
    except Exception:
        pass


threading.Thread(target=_run_startup_state_cleanup, daemon=True, name="saturnnodes_state_cleanup").start()


