import hashlib
import json
import os
import re
import secrets
import threading
import time
from urllib.parse import urlparse
import folder_paths

def get_saturnnodes_user_dir():
    """
    Returns the centralized user data directory: ComfyUI/user/default/SaturnNodes/
    """
    base_user = None
    try:
        if hasattr(folder_paths, "get_user_directory"):
            user_base = folder_paths.get_user_directory()
            if user_base:
                norm_base = os.path.normpath(user_base)
                if os.path.basename(norm_base).lower() == "user":
                    base_user = os.path.join(norm_base, "default")
                else:
                    base_user = norm_base
    except Exception:
        base_user = None

    if not base_user:
        root_dir = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
        base_user = os.path.join(root_dir, "user", "default")

    saturn_dir = os.path.join(base_user, "SaturnNodes")
    os.makedirs(saturn_dir, exist_ok=True)
    return saturn_dir

_SESSION_CSRF_TOKEN = secrets.token_hex(32)

def get_csrf_token():
    """Returns the ephemeral cryptographically random session CSRF token generated on server boot."""
    return _SESSION_CSRF_TOKEN

_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1", "::ffff:127.0.0.1"}
_PROXY_FORWARD_HEADERS = (
    "Forwarded",
    "X-Forwarded-For",
    "X-Real-IP",
    "CF-Connecting-IP",
)


def _is_loopback_hostname(hostname):
    if not hostname:
        return False
    clean = str(hostname).strip().strip("[]").lower()
    if clean in _LOOPBACK_HOSTS:
        return True
    try:
        import ipaddress
        return ipaddress.ip_address(clean).is_loopback
    except Exception:
        return False


def _parse_host_and_port(host_header):
    """Extract (hostname_lower, port_int_or_None) from an HTTP Host header."""
    if not host_header or not isinstance(host_header, str):
        return None, None
    raw = host_header.strip()
    if not raw:
        return None, None
    try:
        parsed = urlparse(f"http://{raw}")
        return (parsed.hostname or "").lower() or None, parsed.port
    except Exception:
        return None, None


def _has_proxy_forwarding_headers(request):
    headers = getattr(request, "headers", None) or {}
    for hname in _PROXY_FORWARD_HEADERS:
        val = headers.get(hname)
        if val is not None and str(val).strip():
            return True
    return False


def is_same_origin_or_direct(request):
    """
    Validates that a request originates from the local ComfyUI interface and not from a visited web page (CSRF defense).
    """
    if request is None:
        return False

    headers = getattr(request, "headers", None) or {}

    # 1. Reject cross-site and cross-port same-site requests via Fetch Metadata
    sec_fetch_site = headers.get("Sec-Fetch-Site")
    if sec_fetch_site and str(sec_fetch_site).strip().lower() not in {"same-origin", "none"}:
        return False

    req_host_hdr = headers.get("Host") or getattr(request, "host", None)
    req_hostname, req_port = _parse_host_and_port(req_host_hdr) if isinstance(req_host_hdr, str) else (None, None)
    if req_hostname is not None and not _is_loopback_hostname(req_hostname):
        return False

    # 2. Check Origin header if present (hostname must be loopback and port must match Host when present)
    origin = headers.get("Origin")
    if origin:
        try:
            parsed = urlparse(origin)
            if not _is_loopback_hostname(parsed.hostname):
                return False
            if req_port is not None and parsed.port is not None and parsed.port != req_port:
                return False
        except Exception:
            return False

    # 3. Check Referer header if present
    referer = headers.get("Referer")
    if referer:
        try:
            parsed_ref = urlparse(referer)
            if not _is_loopback_hostname(parsed_ref.hostname):
                return False
            if req_port is not None and parsed_ref.port is not None and parsed_ref.port != req_port:
                return False
        except Exception:
            return False

    return True

def is_authenticated_local_request(request):
    """
    Guarantees user-initiated actions and protects against CSRF / drive-by requests from open browser tabs:
    1. Originates strictly from loopback IP (is_local_request)
    2. Not a cross-site drive-by request (is_same_origin_or_direct)
    3. Contains a valid X-SaturnNodes-CSRF-Token header matching the session secret.
    """
    if not is_local_request(request):
        return False
    if not is_same_origin_or_direct(request):
        return False

    headers = getattr(request, "headers", None) or {}
    token = headers.get("X-SaturnNodes-CSRF-Token")
    if not token or not isinstance(token, str):
        return False
    try:
        if not secrets.compare_digest(token.encode("utf-8"), _SESSION_CSRF_TOKEN.encode("utf-8")):
            return False
    except Exception:
        return False

    return True

def is_local_request(request):
    """
    Returns True if the HTTP request originates strictly from loopback (localhost / 127.0.0.1 / ::1 / ::ffff:127.0.0.1),
    with no reverse-proxy forwarding headers and a loopback Host header (if provided).
    Used to protect sensitive endpoints (power control, system settings, file browsing).
    """
    if request is None:
        return False
    if _has_proxy_forwarding_headers(request):
        return False

    headers = getattr(request, "headers", None) or {}
    host_hdr = headers.get("Host") or getattr(request, "host", None)
    if isinstance(host_hdr, str) and host_hdr.strip():
        req_hostname, _ = _parse_host_and_port(host_hdr)
        if not _is_loopback_hostname(req_hostname):
            return False

    remote = getattr(request, "remote", None)
    if not remote:
        transport = getattr(request, "transport", None)
        if transport:
            peername = transport.get_extra_info("peername")
            if peername and isinstance(peername, tuple):
                remote = peername[0]
    if not remote:
        return False
    clean_remote = str(remote).strip("[]")
    if ":" in clean_remote and clean_remote.count(":") == 1:
        clean_remote = clean_remote.split(":")[0]
    if clean_remote in _LOOPBACK_HOSTS or remote in _LOOPBACK_HOSTS:
        return True
    try:
        import ipaddress
        ip = ipaddress.ip_address(clean_remote)
        return ip.is_loopback
    except Exception:
        return False

def get_allowed_image_directories():
    """
    Returns approved base directories for image loader operations: strictly ComfyUI input, output, and temp dirs.
    """
    allowed = []
    try:
        inp = folder_paths.get_input_directory()
        if inp:
            allowed.append(os.path.abspath(os.path.realpath(inp)))
    except Exception:
        pass
    try:
        out = folder_paths.get_output_directory()
        if out:
            allowed.append(os.path.abspath(os.path.realpath(out)))
    except Exception:
        pass
    try:
        tmp = folder_paths.get_temp_directory()
        if tmp:
            allowed.append(os.path.abspath(os.path.realpath(tmp)))
    except Exception:
        pass
    return allowed

def is_safe_path(target_path, allowed_bases=None):
    """
    Confines file access strictly within approved base directories.
    Prevents path traversal, directory escape, and arbitrary system file reads.
    """
    if not target_path:
        return False
    if allowed_bases is None:
        allowed_bases = get_allowed_image_directories()
    try:
        abs_target = os.path.abspath(os.path.realpath(target_path))
        for base in allowed_bases:
            abs_base = os.path.abspath(os.path.realpath(base))
            if os.path.commonpath([abs_base, abs_target]) == abs_base:
                return True
    except Exception:
        return False
    return False

_ENV_CACHE_LOCK = threading.RLock()
_ENV_CACHE = None
_ENV_CACHE_MTIME = None

def invalidate_env_settings_cache():
    """Force the next get_env_setting() call to re-read the .env file."""
    global _ENV_CACHE, _ENV_CACHE_MTIME
    with _ENV_CACHE_LOCK:
        _ENV_CACHE = None
        _ENV_CACHE_MTIME = None

def parse_env_bool(value, default=False):
    """Parses a boolean from env/JSON values accepting true/1/yes/on."""
    if isinstance(value, bool):
        return value
    if value is None:
        return bool(default)
    low = str(value).strip().lower()
    if low in {"true", "1", "yes", "on"}:
        return True
    if low in {"false", "0", "no", "off"}:
        return False
    return bool(default)


def atomic_write_text(path, content, retries=4):
    """Atomically writes UTF-8 text to `path` with fsync, Windows lock retry, and guaranteed temp cleanup."""
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    tmp_path = f"{path}.tmp.{os.getpid()}.{threading.get_ident()}"
    try:
        with open(tmp_path, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            try:
                os.fsync(handle.fileno())
            except OSError:
                pass
        last_err = None
        for attempt in range(max(1, int(retries))):
            try:
                os.replace(tmp_path, path)
                tmp_path = None
                return
            except PermissionError as exc:
                last_err = exc
                time.sleep(0.05 * (attempt + 1))
        if last_err is not None:
            raise last_err
    finally:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass


def atomic_write_json(path, data, indent=2, retries=4):
    """Atomically writes JSON to `path` using atomic_write_text()."""
    payload = json.dumps(data, indent=indent, ensure_ascii=False)
    atomic_write_text(path, payload, retries=retries)


def get_current_prompt_id(prompt_server=None):
    """Returns the currently executing ComfyUI prompt_id (with list_index if mapped) as a string, or None."""
    try:
        if prompt_server is None:
            try:
                from comfy_execution.utils import get_executing_context
                ctx = get_executing_context()
                if ctx is not None:
                    ctx_pid = getattr(ctx, "prompt_id", None)
                    if isinstance(ctx_pid, str) and ctx_pid:
                        list_idx = getattr(ctx, "list_index", None)
                        if list_idx is not None:
                            return f"{ctx_pid}:{list_idx}"
                        return ctx_pid
            except Exception:
                pass
            from server import PromptServer
            prompt_server = getattr(PromptServer, "instance", None)
        if prompt_server is not None:
            pid = getattr(prompt_server, "last_prompt_id", None)
            if isinstance(pid, str) and pid:
                return pid
            pq = getattr(prompt_server, "prompt_queue", None)
            if pq is not None:
                running = None
                get_volatile = getattr(pq, "get_current_queue_volatile", None)
                if callable(get_volatile):
                    running, _ = get_volatile()
                elif hasattr(pq, "currently_running"):
                    mutex = getattr(pq, "mutex", None)
                    if mutex is not None:
                        with mutex:
                            running = list((getattr(pq, "currently_running", {}) or {}).values())
                    else:
                        running = list((getattr(pq, "currently_running", {}) or {}).values())
                elif hasattr(pq, "get_current_queue"):
                    running, _ = pq.get_current_queue()
                if running and len(running) > 0 and len(running[0]) > 1:
                    return str(running[0][1])
    except Exception:
        pass
    return None


_THUMB_PRUNE_LOCK = threading.Lock()
_THUMB_WRITES_SINCE_PRUNE = 0


def _prune_thumbnail_cache(thumbs_dir, max_cached_files=1000):
    """Prunes oldest cached thumbnails when count exceeds max_cached_files."""
    try:
        entries = []
        with os.scandir(thumbs_dir) as it:
            for entry in it:
                if entry.name.endswith(".webp") and entry.is_file():
                    try:
                        entries.append((entry.stat().st_mtime_ns, entry.path))
                    except OSError:
                        continue
        if len(entries) <= max_cached_files:
            return
        entries.sort(key=lambda item: item[0])
        to_remove = len(entries) - max_cached_files
        for _, path in entries[:to_remove]:
            try:
                os.remove(path)
            except OSError:
                pass
    except OSError:
        pass


def get_or_create_thumbnail(image_path, max_size=256, max_cached_files=1000, thumbs_dir=None):
    """
    Returns path to a cached WebP thumbnail (preserving alpha and EXIF orientation).
    Uses normalized path keys, unique temp files, and periodic LRU pruning.
    """
    global _THUMB_WRITES_SINCE_PRUNE
    if not image_path or not os.path.isfile(image_path):
        return None
    if thumbs_dir is None:
        thumbs_dir = os.path.join(get_saturnnodes_user_dir(), "thumbnails")
    os.makedirs(thumbs_dir, exist_ok=True)
    try:
        mtime = os.path.getmtime(image_path)
    except OSError:
        return None

    norm_key = os.path.normcase(os.path.abspath(image_path))
    digest = hashlib.md5(f"{norm_key}_{mtime}_{max_size}".encode("utf-8")).hexdigest()
    thumb_path = os.path.join(thumbs_dir, f"{digest}.webp")
    if os.path.isfile(thumb_path):
        return thumb_path

    tmp_path = f"{thumb_path}.tmp.{os.getpid()}.{threading.get_ident()}"
    try:
        from PIL import Image, ImageOps
        with Image.open(image_path) as raw:
            img = ImageOps.exif_transpose(raw)
            has_alpha = img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info)
            if has_alpha:
                img = img.convert("RGBA")
            elif img.mode != "RGB":
                img = img.convert("RGB")
            img.thumbnail((max_size, max_size), Image.Resampling.LANCZOS)
            img.save(tmp_path, "WEBP", quality=82, method=4)
        os.replace(tmp_path, thumb_path)
        tmp_path = None
    except Exception:
        return None
    finally:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass

    with _THUMB_PRUNE_LOCK:
        _THUMB_WRITES_SINCE_PRUNE += 1
        if _THUMB_WRITES_SINCE_PRUNE >= 50:
            _THUMB_WRITES_SINCE_PRUNE = 0
            _prune_thumbnail_cache(thumbs_dir, max_cached_files=max_cached_files)

    return thumb_path


def get_env_setting(key, default_val=None):
    """
    Reads a key setting from ComfyUI/user/default/SaturnNodes/.env safely,
    falling back to os.environ and then default_val.
    Parsed .env values are cached until the file mtime changes.
    """
    global _ENV_CACHE, _ENV_CACHE_MTIME
    user_dir = get_saturnnodes_user_dir()
    env_file = os.path.join(user_dir, ".env")

    mtime = None
    try:
        if os.path.exists(env_file):
            mtime = os.stat(env_file).st_mtime_ns
    except OSError:
        mtime = None

    with _ENV_CACHE_LOCK:
        if _ENV_CACHE is None or mtime != _ENV_CACHE_MTIME:
            parsed = {}
            if mtime is not None:
                try:
                    with open(env_file, "r", encoding="utf-8") as f:
                        for line in f:
                            stripped = line.strip()
                            if not stripped or stripped.startswith("#") or "=" not in stripped:
                                continue
                            k, v = stripped.split("=", 1)
                            parsed[k.strip()] = v.strip()
                except Exception:
                    parsed = {}
            _ENV_CACHE = parsed
            _ENV_CACHE_MTIME = mtime

        if key in _ENV_CACHE:
            return _ENV_CACHE[key]
    env_fallback = os.environ.get(key)
    if env_fallback is not None:
        return env_fallback
    return default_val

def parse_pretty_name(filepath):
    if not filepath or filepath in ["[ NONE ]", "[ RANDOM ]"]:
        return ""
    base = os.path.splitext(os.path.basename(filepath))[0]
    parts = base.split('_')
    if len(parts) >= 2:
        name_part = parts[1]
        name_part = re.sub(r'(?<=[a-z])(?=[A-Z])', ' ', name_part)
        name_part = name_part.replace('-', ' ')
        
        words = name_part.split()
        formatted_words = []
        for word in words:
            if word.upper() in ["NSFW", "LORA", "V1", "V2", "V3", "V4", "FP16", "HM"]:
                formatted_words.append(word.upper())
            else:
                formatted_words.append(word.capitalize())
        return " ".join(formatted_words)
    return base.replace('-', ' ')

def parse_pretty_name_with_version(filepath):
    if not filepath or filepath in ["[ NONE ]", "[ RANDOM ]"]:
        return ""
    base = os.path.splitext(os.path.basename(filepath))[0]
    parts = base.split('_')
    pretty_name = parse_pretty_name(filepath)
    
    if len(parts) >= 3:
        version_candidate = parts[2].strip()
        if re.match(r'^v[0-9]+(\.[0-9]+)?$', version_candidate, re.IGNORECASE):
            return f"{pretty_name} {version_candidate.upper()}"
    return pretty_name

def get_allowed_folder_watch_directories():
    """
    Returns approved base directories for folder watching and recent output scanning:
    strictly ComfyUI input and output directories.
    """
    allowed = []
    try:
        inp = folder_paths.get_input_directory()
        if inp:
            allowed.append(os.path.abspath(os.path.realpath(inp)))
    except Exception:
        pass
    try:
        out = folder_paths.get_output_directory()
        if out:
            allowed.append(os.path.abspath(os.path.realpath(out)))
    except Exception:
        pass
    return allowed

def sanitize_folder_path(folder_input, default_dir=None):
    """
    Confines folder paths strictly within ComfyUI's input and output directories.
    Rejects absolute paths and '..' directory traversal sequences.
    Resolves canonical realpath and verifies commonpath containment.
    """
    allowed_bases = get_allowed_folder_watch_directories()
    input_dir = folder_paths.get_input_directory() if hasattr(folder_paths, "get_input_directory") else None
    safe_fallback = os.path.join(input_dir, "watch") if input_dir else "watch"
    if default_dir:
        if os.path.isabs(default_dir):
            try:
                real_def = os.path.abspath(os.path.realpath(default_dir))
                for base in allowed_bases:
                    if os.path.commonpath([base, real_def]) == base:
                        safe_fallback = real_def
                        break
            except Exception:
                pass
        else:
            safe_fallback = default_dir

    if folder_input is None:
        folder_input = ""
    clean_folder = str(folder_input).strip()
    
    # Strip any trailing wildcards (e.g. "subfolder\*" -> "subfolder", "subfolder/*" -> "subfolder")
    clean_folder = re.sub(r'[\*\?]+$', '', clean_folder).rstrip("\\/")
    
    if not clean_folder:
        clean_folder = safe_fallback

    # 1. Reject absolute paths (drive letters C:\, POSIX root /, UNC \\server)
    is_absolute = (
        os.path.isabs(clean_folder)
        or bool(re.match(r'^[A-Za-z]:', clean_folder))
        or clean_folder.startswith(("//", "\\\\"))
    )

    # 2. Reject directory traversal sequences ('..')
    normalized_slashes = clean_folder.replace("\\", "/")
    parts = normalized_slashes.split("/")
    has_traversal = any(p == ".." for p in parts)

    if is_absolute or has_traversal:
        is_safe_default = False
        if is_absolute and safe_fallback and clean_folder == safe_fallback:
            try:
                real_clean = os.path.abspath(os.path.realpath(clean_folder))
                for base in allowed_bases:
                    if os.path.commonpath([base, real_clean]) == base:
                        is_safe_default = True
                        break
            except Exception:
                pass

        if not is_safe_default:
            print(f"[SaturnNodes Security] Blocked unsafe folder path '{clean_folder}' (absolute={is_absolute}, traversal={has_traversal}). Confining to ComfyUI input/output directories.")
            clean_folder = safe_fallback

    # 3. If clean_folder is an already-confined absolute path (e.g. from internal safe_fallback)
    if os.path.isabs(clean_folder):
        try:
            real_cand = os.path.abspath(os.path.realpath(clean_folder))
            for base in allowed_bases:
                if os.path.commonpath([base, real_cand]) == base:
                    return real_cand
        except Exception:
            pass
        return os.path.abspath(os.path.realpath(safe_fallback))

    # 4. For relative paths, evaluate candidates strictly within allowed_bases
    candidates = []
    for base in allowed_bases:
        target = os.path.abspath(os.path.realpath(os.path.join(base, clean_folder)))
        try:
            if os.path.commonpath([base, target]) == base:
                candidates.append((target, os.path.exists(target)))
        except Exception:
            continue

    # Return existing candidate if present on disk
    for target, exists in candidates:
        if exists:
            return target

    # Case-insensitive resolution within candidate parent folders
    for target, _ in candidates:
        parent_dir = os.path.dirname(target)
        base_name = os.path.basename(target)
        if os.path.exists(parent_dir):
            try:
                for entry in os.listdir(parent_dir):
                    if entry.lower() == base_name.lower():
                        match_path = os.path.join(parent_dir, entry)
                        real_match = os.path.abspath(os.path.realpath(match_path))
                        for base in allowed_bases:
                            if os.path.commonpath([base, real_match]) == base:
                                return real_match
            except Exception:
                pass

    if candidates:
        return candidates[0][0]

    default_input = folder_paths.get_input_directory() if hasattr(folder_paths, "get_input_directory") else "."
    return os.path.abspath(os.path.realpath(os.path.join(default_input, "watch")))

def format_lora_output_name(resolved_path, display_name, output_format="Parsed Name", custom_regex=""):
    if not resolved_path or resolved_path in ["[ NONE ]", "[ RANDOM ]"]:
        return ""

    if output_format == "Filename":
        return os.path.basename(resolved_path)
    elif output_format == "Filename without extension":
        return os.path.splitext(os.path.basename(resolved_path))[0]
    elif output_format == "Relative Path":
        return resolved_path.replace("\\", "/")
    elif output_format == "Full Path":
        full_p = folder_paths.get_full_path("loras", resolved_path)
        return full_p.replace("\\", "/") if full_p else resolved_path
    elif output_format == "Custom Regex" and custom_regex and custom_regex.strip():
        try:
            m = re.search(custom_regex, resolved_path)
            if m:
                return m.group(0)
        except Exception:
            pass
        return os.path.splitext(os.path.basename(resolved_path))[0]
    else: # "Parsed Name" (default)
        clean_name = display_name
        if " - " in display_name:
            clean_name = display_name.split(" - ", 1)[1]
        return re.sub(r'\s+V\d+(\.\d+)?$', '', clean_name, flags=re.IGNORECASE).strip()


DEFAULT_STATE_TTL_SECONDS = 30 * 24 * 3600  # 30 days
DEFAULT_STATE_MAX_ENTRIES = 100


def _state_entry_timestamp(entry):
    if isinstance(entry, dict):
        raw = entry.get("last_updated", entry.get("last_used", 0))
        try:
            return float(raw or 0)
        except (TypeError, ValueError):
            return 0.0
    return 0.0


def prune_timestamped_state(
    state,
    max_entries=DEFAULT_STATE_MAX_ENTRIES,
    ttl_seconds=DEFAULT_STATE_TTL_SECONDS,
    now=None,
):
    """Prune expired (TTL) and excess (LRU) entries from a dict state map in place.

    Entries carrying a positive ``last_updated`` / ``last_used`` timestamp older
    than ``ttl_seconds`` are evicted first. If more than ``max_entries`` remain,
    only the ``max_entries`` most recently updated keys are retained.
    Returns the number of removed keys.
    """
    if not isinstance(state, dict) or not state:
        return 0
    now_ts = float(time.time() if now is None else now)
    removed = 0

    if ttl_seconds is not None and ttl_seconds > 0:
        cutoff = now_ts - float(ttl_seconds)
        # Only expire real Unix epoch timestamps (>= 2001-09-09) so synthetic
        # monotonic counters remain governed by the LRU cap alone.
        expired = [k for k, v in state.items() if 1_000_000_000.0 <= _state_entry_timestamp(v) < cutoff]
        for k in expired:
            del state[k]
            removed += 1

    if max_entries is not None and max_entries > 0 and len(state) > max_entries:
        keep = set(
            sorted(state.keys(), key=lambda k: _state_entry_timestamp(state[k]), reverse=True)[:max_entries]
        )
        for k in [k for k in state.keys() if k not in keep]:
            del state[k]
            removed += 1

    return removed


def prune_state_file_on_disk(
    path,
    max_entries=DEFAULT_STATE_MAX_ENTRIES,
    ttl_seconds=DEFAULT_STATE_TTL_SECONDS,
    indent=2,
    now=None,
):
    """Load a dict-shaped JSON state file, prune stale/excess keys, and rewrite only if changed."""
    if not path or not os.path.isfile(path):
        return 0
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        if not isinstance(data, dict):
            return 0
        removed = prune_timestamped_state(
            data,
            max_entries=max_entries,
            ttl_seconds=ttl_seconds,
            now=now,
        )
        if removed > 0:
            atomic_write_json(path, data, indent=indent)
        return removed
    except Exception:
        return 0
