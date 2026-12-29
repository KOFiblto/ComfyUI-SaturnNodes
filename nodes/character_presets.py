"""Character preset cards: JSON cards with sidecar thumbnails, a visual picker
node and a companion node that applies the selected LoRA stack.

Cards live in ``ComfyUI/user/default/SaturnNodes/character_presets`` as
``<Name>.json`` plus an optional ``<Name>.png`` thumbnail. Subfolders are
supported and act as categories.
"""

from __future__ import annotations

import asyncio
import base64
import copy
import hashlib
import json
import math
import os
import random
import re
import shutil
import subprocess
import sys
import threading
import time

import folder_paths
from aiohttp import web
from server import PromptServer

from .utils import (
    atomic_write_json,
    get_current_prompt_id,
    get_env_setting,
    get_or_create_thumbnail as _shared_get_or_create_thumbnail,
    get_saturnnodes_user_dir,
    is_authenticated_local_request,
    is_local_request,
    is_safe_path,
    is_same_origin_or_direct,
    parse_env_bool,
    prune_timestamped_state,
)

try:  # Keep the applier independent if the LoRA loader module is unavailable.
    from .lora_loader import increment_lora_usage, load_lora_for_models_with_metadata
except Exception:  # pragma: no cover - test stubs
    def increment_lora_usage(*_args, **_kwargs):
        return None
    load_lora_for_models_with_metadata = None

try:  # ComfyUI runtime
    import comfy.model_management
    import comfy.sd
    from comfy.utils import load_torch_file
except Exception:  # pragma: no cover - test stubs provide mocks
    comfy = None
    load_torch_file = None

USER_DIR = get_saturnnodes_user_dir()
PRESETS_DIR = os.path.join(USER_DIR, "character_presets")
CYCLE_STATE_FILE = os.path.join(USER_DIR, "character_cycle_state.json")
USAGE_FILE = os.path.join(USER_DIR, "character_usage.json")

CARD_CATEGORY = "🪐 SaturnNodes/Loaders"
STACK_TYPE = "SATURN_LORA_STACK"

MATCH_MODES = ["Whole Word", "Contains", "Exact"]
SELECTION_MODES = ["Sequential", "Random", "Random (No Replace)", "All", "None"]
SORT_PRESETS = [
    "Name (A-Z)",
    "Name (Z-A)",
    "Usage (High to Low)",
    "Usage (Low to High)",
    "Date Modified (Newest First)",
    "Date Modified (Oldest First)",
]
SORT_FOLDERS = [
    "Name (A-Z)",
    "Name (Z-A)",
    "Total Usage (High to Low)",
    "Average Usage (High to Low)",
    "Total LoRAs (Most First)",
]

_IMAGE_EXTENSIONS = (".png", ".jpg", ".jpeg", ".webp")
_MAX_THUMBNAIL_BYTES = 12 * 1024 * 1024

_STATE_LOCK = threading.RLock()
_USAGE_LOCK = threading.RLock()
_USAGE_CACHE = {"key": None, "data": {}}
_CARD_CACHE_LOCK = threading.RLock()
_CARD_CACHE = {
    "presets_dir": None,
    "signature": None,
    "cards": [],
    "folders": [],
    "mtimes": {},
    "sidecar_index": {},
}
_LORA_PREVIEW_CACHE_TTL = 5.0
_LORA_PREVIEW_CACHE = {}  # lora_name -> (ts, preview_path_or_None)


# ---------------------------------------------------------------------------
# Paths and identifiers
# ---------------------------------------------------------------------------

def ensure_presets_dir():
    os.makedirs(PRESETS_DIR, exist_ok=True)
    return PRESETS_DIR


def normalize_card_id(card_id):
    """Normalize a card identifier: forward slashes, no extension, no padding."""
    text = str(card_id or "").replace("\\", "/").strip().strip("/")
    text = re.sub(r"/{2,}", "/", text)
    if text.lower().endswith(".json"):
        text = text[:-5]
    return text


_WIN_INVALID_CHARS_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


def _strip_invalid_filename_chars(name):
    cleaned = _WIN_INVALID_CHARS_RE.sub(" ", str(name or ""))
    return re.sub(r"\s+", " ", cleaned).strip()


def is_safe_card_id(card_id):
    if not card_id or len(card_id) > 240:
        return False
    if card_id.startswith("/") or ":" in card_id or "\x00" in card_id:
        return False
    parts = card_id.split("/")
    for part in parts:
        if part in ("", ".", ".."):
            return False
        if _WIN_INVALID_CHARS_RE.search(part):
            return False
    return True


def card_json_path(card_id):
    """Canonical realpath of a card file, or None when the id/symlink escapes the presets dir."""
    cid = normalize_card_id(card_id)
    if not is_safe_card_id(cid):
        return None
    base = os.path.realpath(ensure_presets_dir())
    target = os.path.realpath(os.path.join(base, *cid.split("/")) + ".json")
    try:
        if os.path.commonpath([base, target]) != base:
            return None
    except ValueError:
        return None
    return target


def _sidecar_images(base_no_ext):
    """Every existing sidecar image for a card stem, case-insensitively."""
    directory = os.path.dirname(base_no_ext)
    stem = os.path.basename(base_no_ext).lower()
    try:
        entries = os.listdir(directory)
    except OSError:
        return []
    found = []
    for filename in entries:
        lowered = filename.lower()
        if any(lowered == stem + ext for ext in _IMAGE_EXTENSIONS):
            found.append(os.path.join(directory, filename))
    return found


def _sidecar_image(base_no_ext):
    found = _sidecar_images(base_no_ext)
    return found[0] if found else None


def card_preview_path(card_id, card=None, available=None, sidecar_index=None, lora_index=None, use_preview_cache=False):
    """Card thumbnail: sidecar image first, then a single LoRA preview."""
    path = card_json_path(card_id)
    if not path:
        return None
    base_no_ext = os.path.splitext(path)[0]
    if sidecar_index is not None:
        key = os.path.normcase(base_no_ext)
        sidecar = sidecar_index.get(key)
    else:
        sidecar = _sidecar_image(base_no_ext)
    if sidecar:
        return sidecar

    if card is None:
        card = load_card(card_id)
    if not card:
        return None

    enabled = [entry for entry in card.get("loras", []) if entry.get("enabled", True)]
    if len(enabled) != 1:
        return None
    resolved = _resolve_lora_indexed(enabled[0].get("name", ""), lora_index) if lora_index is not None else resolve_lora(enabled[0].get("name", ""), available)
    if not resolved:
        return None
    if use_preview_cache:
        now = time.monotonic()
        cached = _LORA_PREVIEW_CACHE.get(resolved)
        if cached is not None and (now - cached[0]) < _LORA_PREVIEW_CACHE_TTL:
            return cached[1]
        found = lora_preview_path(resolved)
        _LORA_PREVIEW_CACHE[resolved] = (now, found)
        return found
    return lora_preview_path(resolved)


# ---------------------------------------------------------------------------
# LoRA resolution
# ---------------------------------------------------------------------------

def available_loras():
    try:
        return list(folder_paths.get_filename_list("loras"))
    except Exception:
        return []


def _build_lora_index(available):
    """Build O(1) lookup maps matching resolve_lora() semantics."""
    exact = {}
    by_base = {}
    by_stem = {}
    for candidate in available:
        norm = candidate.replace("\\", "/").lower()
        exact.setdefault(norm, candidate)
        base = norm.rsplit("/", 1)[-1]
        by_base.setdefault(base, []).append(candidate)
        stem = base.rsplit(".", 1)[0]
        by_stem.setdefault(stem, []).append(candidate)
    return exact, by_base, by_stem


def _resolve_lora_indexed(name, lora_index):
    if not name or lora_index is None:
        return None
    target = str(name).replace("\\", "/").strip()
    if not target:
        return None
    lowered = target.lower()
    exact, by_base, by_stem = lora_index
    hit = exact.get(lowered)
    if hit is not None:
        return hit
    target_base = lowered.rsplit("/", 1)[-1]
    base_matches = by_base.get(target_base)
    if base_matches and len(base_matches) == 1:
        return base_matches[0]
    target_stem = target_base.rsplit(".", 1)[0]
    stem_matches = by_stem.get(target_stem)
    if stem_matches and len(stem_matches) == 1:
        return stem_matches[0]
    return None


def resolve_lora(name, available=None):
    """Resolve a card LoRA reference against the installed LoRA list."""
    if not name:
        return None
    available = available if available is not None else available_loras()
    target = str(name).replace("\\", "/").strip()
    if not target:
        return None
    lowered = target.lower()

    for candidate in available:
        if candidate.replace("\\", "/").lower() == lowered:
            return candidate

    target_base = lowered.rsplit("/", 1)[-1]
    base_matches = [
        candidate
        for candidate in available
        if candidate.replace("\\", "/").lower().rsplit("/", 1)[-1] == target_base
    ]
    if len(base_matches) == 1:
        return base_matches[0]

    target_stem = target_base.rsplit(".", 1)[0]
    stem_matches = [
        candidate
        for candidate in available
        if candidate.replace("\\", "/").lower().rsplit("/", 1)[-1].rsplit(".", 1)[0] == target_stem
    ]
    if len(stem_matches) == 1:
        return stem_matches[0]
    return None


def lora_preview_path(lora_name):
    try:
        full_path = folder_paths.get_full_path("loras", lora_name)
    except Exception:
        full_path = None
    if not full_path or not os.path.exists(full_path):
        return None
    return _sidecar_image(os.path.splitext(full_path)[0])


# ---------------------------------------------------------------------------
# Card model
# ---------------------------------------------------------------------------

def _as_float(value, default):
    if isinstance(value, bool):
        return default
    try:
        parsed = float(value)
        return parsed if math.isfinite(parsed) else default
    except (TypeError, ValueError):
        return default


def normalize_lora_entry(raw):
    if isinstance(raw, str):
        name = raw.strip()
        if not name:
            return None
        return {
            "name": name.replace("\\", "/"),
            "strength_model": 1.0,
            "strength_clip": 1.0,
            "enabled": True,
        }
    if not isinstance(raw, dict):
        return None
    name = str(raw.get("name") or raw.get("lora") or "").strip()
    if not name:
        return None
    return {
        "name": name.replace("\\", "/"),
        "strength_model": _as_float(raw.get("strength_model", 1.0), 1.0),
        "strength_clip": _as_float(raw.get("strength_clip", 1.0), 1.0),
        "enabled": bool(raw.get("enabled", True)),
    }


def parse_triggers(raw):
    """Normalize a card's trigger words into a de-duplicated list.

    Accepts the current ``triggers`` list/string and the legacy single
    ``trigger`` string, so older cards keep working.
    """
    items = []
    value = raw.get("triggers") if isinstance(raw, dict) else None
    if isinstance(value, str):
        items.extend(part.strip() for part in value.split(","))
    elif isinstance(value, (list, tuple)):
        items.extend(str(item).strip() for item in value if str(item).strip())
    legacy = str(raw.get("trigger") or "").strip() if isinstance(raw, dict) else ""
    if legacy:
        items.insert(0, legacy)

    triggers = []
    seen = set()
    for item in items:
        cleaned = " ".join(str(item).split())
        if not cleaned or cleaned.lower() in seen:
            continue
        seen.add(cleaned.lower())
        triggers.append(cleaned)
    return triggers


def normalize_card(data, card_id):
    """Coerce a raw JSON card into the canonical shape used everywhere."""
    cid = normalize_card_id(card_id)
    raw = data if isinstance(data, dict) else {}
    default_name = cid.rsplit("/", 1)[-1]

    name = str(raw.get("name") or default_name).strip() or default_name
    triggers = parse_triggers(raw)
    positive = str(raw.get("positive") or raw.get("prompt") or raw.get("snippet") or "").strip()
    negative = str(raw.get("negative") or raw.get("negative_prompt") or "").strip()

    loras = []
    raw_loras = raw.get("loras")
    if isinstance(raw_loras, list):
        for entry in raw_loras:
            normalized = normalize_lora_entry(entry)
            if normalized:
                loras.append(normalized)

    tags = raw.get("tags")
    if isinstance(tags, str):
        tags = [part.strip() for part in tags.split(",") if part.strip()]
    elif isinstance(tags, list):
        tags = [str(tag).strip() for tag in tags if str(tag).strip()]
    else:
        tags = []

    return {
        "id": cid,
        "name": name,
        "folder": cid.rsplit("/", 1)[0] if "/" in cid else "",
        "triggers": triggers,
        "trigger": triggers[0] if triggers else "",
        "positive": positive,
        "negative": negative,
        "loras": loras,
        "tags": tags,
        "notes": str(raw.get("notes") or ""),
        "enabled": bool(raw.get("enabled", True)),
    }


def load_card(card_id):
    path = card_json_path(card_id)
    if not path or not os.path.exists(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except Exception as exc:
        print(f"[SaturnNodes] Error reading character preset '{card_id}': {exc}")
        return None
    return normalize_card(data, card_id)


def save_card(card_id, card):
    path = card_json_path(card_id)
    if not path:
        raise ValueError("Invalid card id")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    normalized = normalize_card(card, card_id)
    payload = {
        "name": normalized["name"],
        "triggers": normalized["triggers"],
        "trigger": normalized["trigger"],
        "positive": normalized["positive"],
        "negative": normalized["negative"],
        "loras": normalized["loras"],
        "tags": normalized["tags"],
        "notes": normalized["notes"],
        "enabled": normalized["enabled"],
    }
    atomic_write_json(path, payload, indent=2)
    invalidate_card_cache()
    return normalized


def delete_card(card_id):
    path = card_json_path(card_id)
    if not path:
        return False
    removed = False
    base_no_ext = os.path.splitext(path)[0]
    for candidate in _sidecar_images(base_no_ext):
        try:
            os.remove(candidate)
            removed = True
        except OSError:
            pass
    if os.path.exists(path):
        try:
            os.remove(path)
            removed = True
        except OSError:
            pass
    if removed:
        _remove_usage_key(card_id)
    invalidate_card_cache()
    return removed


def duplicate_card(card_id, new_id):
    card = load_card(card_id)
    if not card:
        return None
    new_card = copy.deepcopy(card)
    new_card["name"] = normalize_card_id(new_id).rsplit("/", 1)[-1]
    saved = save_card(new_id, new_card)
    source = card_json_path(card_id)
    target = card_json_path(new_id)
    if source and target:
        source_image = _sidecar_image(os.path.splitext(source)[0])
        if source_image:
            extension = os.path.splitext(source_image)[1]
            try:
                shutil.copyfile(source_image, os.path.splitext(target)[0] + extension)
            except OSError:
                pass
    return saved


# ---------------------------------------------------------------------------
# Card scanning
# ---------------------------------------------------------------------------

def _scan_presets_snapshot():
    """Walk PRESETS_DIR once to compute signature, sidecar index, mtimes, and folders."""
    ensure_presets_dir()
    digest = hashlib.sha256()
    sidecar_index = {}
    mtimes = {}
    folders = set()
    for root, dirs, files in os.walk(PRESETS_DIR):
        dirs.sort()
        rel_dir = os.path.relpath(root, PRESETS_DIR).replace("\\", "/")
        if rel_dir != ".":
            folders.add(rel_dir)
        for filename in sorted(files):
            lowered = filename.lower()
            is_json = lowered.endswith(".json")
            stem, ext = os.path.splitext(lowered)
            is_img = ext in _IMAGE_EXTENSIONS
            if not (is_json or is_img):
                continue
            full = os.path.join(root, filename)
            try:
                stat = os.stat(full)
            except OSError:
                continue
            relative = os.path.relpath(full, PRESETS_DIR).replace("\\", "/")
            digest.update(relative.encode("utf-8"))
            digest.update(str(stat.st_mtime_ns).encode("utf-8"))
            digest.update(str(stat.st_size).encode("utf-8"))
            if is_img:
                stem_key = os.path.normcase(os.path.join(root, stem))
                sidecar_index.setdefault(stem_key, full)
            elif is_json:
                mtimes[relative[:-5]] = stat.st_mtime
    return digest.hexdigest()[:16], sidecar_index, mtimes, sorted(folders)


def _presets_signature():
    signature, _sidecar, _mtimes, _folders = _scan_presets_snapshot()
    return signature


def invalidate_card_cache():
    with _CARD_CACHE_LOCK:
        _CARD_CACHE["presets_dir"] = None
        _CARD_CACHE["signature"] = None
        _CARD_CACHE["cards"] = []
        _CARD_CACHE["folders"] = []
        _CARD_CACHE["mtimes"] = {}
        _CARD_CACHE["sidecar_index"] = {}
    _LORA_PREVIEW_CACHE.clear()


def _build_sidecar_index():
    """Index all sidecar images under PRESETS_DIR once to avoid O(N^2) os.listdir calls."""
    index = {}
    for root, dirs, files in os.walk(PRESETS_DIR):
        dirs.sort()
        for filename in sorted(files):
            lowered = filename.lower()
            stem, ext = os.path.splitext(lowered)
            if ext in _IMAGE_EXTENSIONS:
                full = os.path.join(root, filename)
                stem_key = os.path.normcase(os.path.join(root, stem))
                index.setdefault(stem_key, full)
    return index


def list_cards(folder="", include_disabled=False, use_cache=True):
    """Return every card under the presets directory (optionally filtered)."""
    signature, sidecar_index, mtimes, folders = _scan_presets_snapshot()

    with _CARD_CACHE_LOCK:
        if (
            use_cache
            and _CARD_CACHE["presets_dir"] == PRESETS_DIR
            and _CARD_CACHE["signature"] == signature
        ):
            cards = copy.deepcopy(_CARD_CACHE["cards"])
        else:
            cards = _scan_cards()
            _CARD_CACHE["presets_dir"] = PRESETS_DIR
            _CARD_CACHE["signature"] = signature
            _CARD_CACHE["cards"] = copy.deepcopy(cards)
            _CARD_CACHE["folders"] = folders
            _CARD_CACHE["mtimes"] = mtimes
            _CARD_CACHE["sidecar_index"] = sidecar_index

    prefix = normalize_card_id(folder).lower()
    if prefix:
        cards = [
            card
            for card in cards
            if card["folder"].lower() == prefix
            or card["folder"].lower().startswith(prefix + "/")
        ]
    if not include_disabled:
        cards = [card for card in cards if card.get("enabled", True)]

    usage = load_usage() if usage_tracking_enabled() else {}
    available = available_loras()
    lora_index = _build_lora_index(available)
    for card in cards:
        card["usage"] = usage.get(card["id"], 0)
        card["has_preview"] = (
            card_preview_path(
                card["id"],
                card,
                available,
                sidecar_index=sidecar_index,
                lora_index=lora_index,
                use_preview_cache=use_cache,
            )
            is not None
        )
        card["missing_loras"] = [
            entry["name"]
            for entry in card["loras"]
            if entry.get("enabled", True) and not _resolve_lora_indexed(entry["name"], lora_index)
        ]
        card["mtime"] = mtimes.get(card["id"], 0)
    return cards


def _scan_cards():
    cards = []
    for root, dirs, files in os.walk(PRESETS_DIR):
        dirs.sort()
        for filename in sorted(files):
            if not filename.lower().endswith(".json"):
                continue
            full = os.path.join(root, filename)
            relative = os.path.relpath(full, PRESETS_DIR).replace("\\", "/")
            card_id = relative[:-5]
            if not is_safe_card_id(card_id):
                continue
            try:
                with open(full, "r", encoding="utf-8") as handle:
                    data = json.load(handle)
            except Exception as exc:
                print(f"[SaturnNodes] Skipping invalid character preset '{relative}': {exc}")
                continue
            cards.append(normalize_card(data, card_id))
    return cards


def list_folders():
    ensure_presets_dir()
    folders = set()
    for root, _dirs, _files in os.walk(PRESETS_DIR):
        relative = os.path.relpath(root, PRESETS_DIR).replace("\\", "/")
        if relative != ".":
            folders.add(relative)
    return sorted(folders)


# ---------------------------------------------------------------------------
# Importing installed LoRAs as cards
# ---------------------------------------------------------------------------

_MAX_LORA_HEADER_BYTES = 8 * 1024 * 1024
_IMPORT_TRIGGER_MODES = ("name", "metadata", "none")
_GENERIC_TRIGGER_TOKENS = {
    "sks",
    "sks woman",
    "sks man",
    "sks person",
    "sks girl",
    "sks boy",
    "sks style",
    "woman",
    "man",
    "person",
}

# Words that describe an appearance rather than name a character. A file name
# such as ``krea2_xfibii-blonde-hair-curtain-bangs`` is imported as "Xfibii".
_NAME_DESCRIPTOR_WORDS = {
    "hair",
    "haired",
    "blonde",
    "blond",
    "brunette",
    "redhead",
    "bangs",
    "fringe",
    "freckles",
    "freckled",
    "slender",
    "petite",
    "busty",
    "curvy",
    "plump",
    "tattoo",
    "tattoos",
    "tattooed",
    "piercings",
    "ponytail",
    "braids",
    "makeup",
    "cups",
    "breasts",
    "cleavage",
}


def lora_roots():
    """Every configured ``loras`` directory as an absolute path."""
    try:
        roots = folder_paths.get_folder_paths("loras")
    except Exception:
        roots = []
    resolved = []
    for root in roots or []:
        try:
            resolved.append(os.path.realpath(root))
        except Exception:
            continue
    return resolved


def resolve_lora_folder(folder):
    """Canonical real directory for a user supplied LoRA subfolder, or ``None``."""
    cleaned = str(folder or "").replace("\\", "/").strip().strip("/")
    if not cleaned:
        return None
    parts = [part for part in cleaned.split("/") if part]
    if not parts or any(part in (".", "..") for part in parts):
        return None
    for root in lora_roots():
        candidate = os.path.realpath(os.path.join(root, *parts))
        try:
            if os.path.commonpath([root, candidate]) != root:
                continue
        except ValueError:
            continue
        if os.path.isdir(candidate):
            return candidate
    return None


def _read_safetensors_metadata(path):
    if not str(path).lower().endswith(".safetensors"):
        return {}
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as handle:
            raw_length = handle.read(8)
            if len(raw_length) != 8:
                return {}
            header_length = int.from_bytes(raw_length, "little")
            if header_length <= 0 or header_length > _MAX_LORA_HEADER_BYTES or header_length > size:
                return {}
            payload = handle.read(header_length)
        data = json.loads(payload.decode("utf-8"))
    except Exception:
        return {}
    metadata = data.get("__metadata__") if isinstance(data, dict) else None
    return metadata if isinstance(metadata, dict) else {}


def lora_trigger_from_metadata(lora_path):
    """Best-effort trigger words from safetensors metadata (ai-toolkit/kohya)."""
    metadata = _read_safetensors_metadata(lora_path)
    if not metadata:
        return ""

    tokens = []
    raw = metadata.get("ss_tag_frequency")
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except Exception:
            raw = None
    if isinstance(raw, dict):
        for group in raw.values():
            if isinstance(group, dict):
                tokens.extend(str(key).strip() for key in group.keys())
            elif isinstance(group, list):
                tokens.extend(str(item).strip() for item in group)

    for key in ("trigger", "trigger_words", "ss_trigger_words", "activation_text"):
        value = metadata.get(key)
        if isinstance(value, str) and value.strip():
            tokens.extend(part.strip() for part in value.split(","))

    unique = []
    seen = set()
    for token in tokens:
        lowered = token.lower()
        if not token or lowered in seen or lowered in _GENERIC_TRIGGER_TOKENS:
            continue
        seen.add(lowered)
        unique.append(token)
    return ", ".join(unique)


def humanize_lora_name(filename):
    """Readable character name from a LoRA file name.

    Descriptive suffixes (e.g. ``..._blonde-hair-curtain-bangs-...``) are not
    part of the character's name, so they are dropped; the full text can still
    be entered as the card's prompt snippet.
    """
    stem = os.path.splitext(os.path.basename(str(filename or "")))[0].strip()
    if not stem:
        return ""
    name = stem
    # Drop a leading model tag such as "krea2_" when the rest is capitalised.
    match = re.match(r"^([a-z][a-z0-9]*)[_-]([A-Z].*)$", name)
    if match:
        name = match.group(2)
    name = re.sub(r"(?i)[_-](onetrainer|large|small|final)$", "", name)
    name = re.sub(r"(?i)[_-]v\d+(?:[_-](?:large|small|final))?$", "", name)

    tokens = [token for token in re.split(r"[_-]+", name) if token]
    for index, token in enumerate(tokens):
        if index == 0:
            continue
        if token.lower() in _NAME_DESCRIPTOR_WORDS:
            tokens = tokens[:index]
            break
    # Capitalise all-lowercase file-name slugs without touching real casing.
    name = " ".join(token[:1].upper() + token[1:] if token.islower() else token for token in tokens)
    name = _strip_invalid_filename_chars(name)
    return name or _strip_invalid_filename_chars(stem)


def lora_version_tag(filename):
    stem = os.path.splitext(os.path.basename(str(filename or "")))[0]
    match = re.search(r"[_-]([vV]\d+)", stem)
    return match.group(1) if match else ""


def _allocate_card_id(folder_parts, name, version, blocked):
    attempts = [name]
    if version:
        attempts.append(f"{name} {version}")
    for attempt in attempts:
        candidate = "/".join(folder_parts + [attempt])
        if candidate.lower() not in blocked:
            blocked.add(candidate.lower())
            return candidate
    index = 2
    while True:
        candidate = "/".join(folder_parts + [f"{name} ({index})"])
        if candidate.lower() not in blocked:
            blocked.add(candidate.lower())
            return candidate
        index += 1


def scan_lora_import(
    folder,
    target_folder="",
    trigger_mode="name",
    overwrite=False,
    include_subfolders=True,
    only_loras=None,
    name_overrides=None,
):
    """Candidates for turning installed LoRAs below ``folder`` into cards."""
    if trigger_mode not in _IMPORT_TRIGGER_MODES:
        trigger_mode = "name"
    overrides = {}
    if isinstance(name_overrides, dict):
        for key, value in name_overrides.items():
            cleaned = _strip_invalid_filename_chars(value)
            if str(key).strip() and cleaned:
                overrides[str(key).replace("\\", "/").lower()] = cleaned

    # The LoRA loader's folder widget accepts a trailing wildcard ("krea2/*")
    # and an empty value for every LoRA folder.
    prefix = str(folder or "").replace("\\", "/").strip().strip("/")
    if prefix.endswith("*"):
        prefix = prefix.rstrip("*").rstrip("/")
    root_dir = resolve_lora_folder(prefix) if prefix else None
    if not root_dir and prefix:
        raise ValueError("LoRA folder not found. Use a path below the ComfyUI loras directory.")
    if not root_dir:
        roots = lora_roots()
        root_dir = roots[0] if roots else None
    if not root_dir:
        raise ValueError("No LoRA folder is configured.")

    prefix_length = len(prefix)
    prefix_lower = (prefix + "/").lower() if prefix else ""
    wanted = None
    if only_loras is not None:
        wanted = {str(name).replace("\\", "/").lower() for name in only_loras if str(name).strip()}

    loras = []
    for name in available_loras():
        normalized = str(name).replace("\\", "/")
        if prefix_lower and not normalized.lower().startswith(prefix_lower):
            continue
        relative = normalized[prefix_length + 1:] if prefix_length else normalized
        if not relative or (not include_subfolders and "/" in relative):
            continue
        if wanted is not None and normalized.lower() not in wanted:
            continue
        loras.append(normalized)
    loras.sort(key=str.lower)

    target = str(target_folder or "").replace("\\", "/").strip().strip("/")
    if target:
        target = normalize_card_id(target)
    target_parts = [part for part in target.split("/") if part] if target else []
    if any(part in (".", "..") or ":" in part for part in target_parts):
        target_parts = []

    existing = {card["id"].lower() for card in list_cards(folder="", include_disabled=True, use_cache=False)}
    blocked = set() if overwrite else set(existing)

    entries = []
    for lora_name in loras:
        relative = lora_name[prefix_length + 1:] if prefix_length else lora_name
        directory = relative.rsplit("/", 1)[0] if "/" in relative else ""
        subfolder_parts = [part for part in directory.split("/") if part]
        display_name = overrides.get(lora_name.lower()) or humanize_lora_name(relative)
        version = lora_version_tag(relative)

        full_path = None
        try:
            full_path = folder_paths.get_full_path("loras", lora_name)
        except Exception:
            full_path = None

        trigger = ""
        if trigger_mode == "metadata":
            trigger = lora_trigger_from_metadata(full_path) if full_path else ""
        if trigger_mode != "none" and not trigger:
            trigger = display_name

        folder_parts = target_parts + subfolder_parts
        natural = "/".join(folder_parts + [display_name])
        natural_lower = natural.lower()
        exists = natural_lower in existing
        if exists and not overwrite:
            # Keep the existing id visible so the UI can show it as skipped.
            blocked.add(natural_lower)
            card_id = natural
        elif natural_lower not in blocked:
            blocked.add(natural_lower)
            card_id = natural
        else:
            card_id = _allocate_card_id(folder_parts, display_name, version, blocked)

        entries.append(
            {
                "lora": lora_name,
                "id": card_id,
                "name": card_id.rsplit("/", 1)[-1],
                "folder": card_id.rsplit("/", 1)[0] if "/" in card_id else "",
                "trigger": trigger,
                "triggers": [trigger] if trigger else [],
                "snippet": card_id.rsplit("/", 1)[-1],
                "has_preview": bool(lora_preview_path(lora_name)),
                "exists": bool(card_id.lower() in existing),
            }
        )
    return root_dir, entries


def _merge_import_card(card, lora_name, triggers, snippet):
    """Keep an existing card's prompts when re-importing the same LoRA."""
    loras = list(card.get("loras") or [])
    lowered = {entry["name"].replace("\\", "/").lower() for entry in loras}
    if lora_name.replace("\\", "/").lower() not in lowered:
        loras.append(
            {
                "name": lora_name,
                "strength_model": 1.0,
                "strength_clip": 1.0,
                "enabled": True,
            }
        )
    card["loras"] = loras
    merged = parse_triggers(card)
    known = {trigger.lower() for trigger in merged}
    for trigger in triggers or []:
        if trigger and trigger.lower() not in known:
            merged.append(trigger)
            known.add(trigger.lower())
    card["triggers"] = merged
    card["trigger"] = merged[0] if merged else ""
    if snippet and not card.get("positive"):
        card["positive"] = snippet
    return card


def _normalize_overrides(overrides):
    """Index import overrides by lowercased LoRA name."""
    indexed = {}
    items = []
    if isinstance(overrides, list):
        items = overrides
    elif isinstance(overrides, dict):
        items = [dict(value, lora=key) for key, value in overrides.items() if isinstance(value, dict)]
    for item in items:
        if not isinstance(item, dict):
            continue
        lora = str(item.get("lora") or "").replace("\\", "/").strip()
        if lora:
            indexed[lora.lower()] = item
    return indexed


def import_lora_cards(
    folder,
    loras=None,
    target_folder="",
    trigger_mode="name",
    overwrite=False,
    include_subfolders=True,
    overrides=None,
):
    """Create cards for the selected LoRAs. Returns a summary dict."""
    wanted = None
    if loras is not None:
        wanted = [str(name).replace("\\", "/") for name in loras if str(name).strip()]
    override_map = _normalize_overrides(overrides)
    name_overrides = {
        lora: str(entry.get("name") or "").strip()
        for lora, entry in override_map.items()
        if str(entry.get("name") or "").strip()
    }
    _, entries = scan_lora_import(
        folder,
        target_folder=target_folder,
        trigger_mode=trigger_mode,
        overwrite=overwrite,
        include_subfolders=include_subfolders,
        only_loras=wanted,
        name_overrides=name_overrides,
    )
    if not entries:
        raise ValueError("No LoRA files found in that folder")

    created = []
    skipped = []
    failed = []
    for entry in entries:
        override = override_map.get(entry["lora"].lower(), {})
        if "triggers" in override or "trigger" in override:
            triggers = parse_triggers(override)
        else:
            triggers = list(entry.get("triggers") or [])
        snippet = override.get("snippet")
        if snippet is None:
            snippet = entry.get("snippet", entry["name"])
        snippet = str(snippet)
        if entry["exists"] and not overwrite:
            skipped.append({"id": entry["id"], "reason": "exists"})
            continue
        try:
            if entry["exists"]:
                existing = load_card(entry["id"]) or {}
                merged = _merge_import_card(existing, entry["lora"], triggers, snippet)
                payload = normalize_card(merged, entry["id"])
            else:
                payload = normalize_card(
                    {
                        "name": entry["name"],
                        "triggers": triggers,
                        "positive": snippet,
                        "negative": "",
                        "loras": [entry["lora"]],
                        "tags": [],
                        "notes": f"Imported from {entry['lora']}",
                        "enabled": True,
                    },
                    entry["id"],
                )
            save_card(entry["id"], payload)
            created.append({"id": entry["id"], "name": payload["name"]})
        except Exception as exc:
            failed.append({"lora": entry["lora"], "error": str(exc)})

    return {
        "created": created,
        "skipped": skipped,
        "failed": failed,
        "total": len(entries),
    }


# ---------------------------------------------------------------------------
# Usage counters
# ---------------------------------------------------------------------------

def usage_tracking_enabled():
    return parse_env_bool(get_env_setting("ENABLE_CHARACTER_USAGE", "true"), default=True)


def load_usage():
    with _USAGE_LOCK:
        try:
            st = os.stat(USAGE_FILE)
        except OSError:
            _USAGE_CACHE["key"] = None
            _USAGE_CACHE["data"] = {}
            return {}
        key = (USAGE_FILE, st.st_mtime_ns, st.st_size)
        if _USAGE_CACHE["key"] == key:
            return dict(_USAGE_CACHE["data"])
        try:
            with open(USAGE_FILE, "r", encoding="utf-8") as handle:
                data = json.load(handle)
            if isinstance(data, dict):
                parsed = {str(k): int(v) for k, v in data.items() if str(v).lstrip("-").isdigit()}
                _USAGE_CACHE["key"] = key
                _USAGE_CACHE["data"] = parsed
                return dict(parsed)
        except Exception:
            pass
        return {}


def _save_usage(usage):
    os.makedirs(USER_DIR, exist_ok=True)
    atomic_write_json(USAGE_FILE, usage, indent=2)
    try:
        st = os.stat(USAGE_FILE)
        _USAGE_CACHE["key"] = (USAGE_FILE, st.st_mtime_ns, st.st_size)
        _USAGE_CACHE["data"] = dict(usage)
    except OSError:
        _USAGE_CACHE["key"] = None


def _remove_usage_key(card_id):
    if not card_id or not os.path.exists(USAGE_FILE):
        return
    with _USAGE_LOCK:
        usage = load_usage()
        if card_id in usage:
            del usage[card_id]
            try:
                _save_usage(usage)
            except Exception as exc:
                print(f"[SaturnNodes] Error updating character usage on delete: {exc}")


def _migrate_usage_key(old_id, new_id):
    if not old_id or not new_id or old_id == new_id or not os.path.exists(USAGE_FILE):
        return
    with _USAGE_LOCK:
        usage = load_usage()
        if old_id in usage:
            old_val = int(usage.pop(old_id))
            usage[new_id] = int(usage.get(new_id, 0)) + old_val
            try:
                _save_usage(usage)
            except Exception as exc:
                print(f"[SaturnNodes] Error migrating character usage on rename: {exc}")


def increment_usage(card_ids):
    if not card_ids or not usage_tracking_enabled():
        return
    with _USAGE_LOCK:
        usage = load_usage()
        for card_id in card_ids:
            usage[card_id] = int(usage.get(card_id, 0)) + 1
        try:
            _save_usage(usage)
        except Exception as exc:
            print(f"[SaturnNodes] Error saving character usage: {exc}")


# ---------------------------------------------------------------------------
# Selection: trigger detection and cycling
# ---------------------------------------------------------------------------

def _trigger_iter(haystack, needle, match_mode):
    """Yield (start, end) spans for every occurrence of ``needle`` in ``haystack``."""
    if not needle:
        return
    if match_mode == "Exact":
        if haystack.strip() == needle:
            start = haystack.find(needle)
            if start >= 0:
                yield (start, start + len(needle))
        return
    if match_mode == "Whole Word":
        pattern = r"(?<!\w)" + re.escape(needle) + r"(?!\w)"
        for match in re.finditer(pattern, haystack, flags=re.UNICODE):
            yield (match.start(), match.end())
        return
    nlen = len(needle)
    pos = 0
    while True:
        idx = haystack.find(needle, pos)
        if idx < 0:
            break
        yield (idx, idx + nlen)
        pos = idx + 1


def _trigger_match(text_lowered, trigger_lowered, match_mode):
    """Return the character index of a trigger hit, or -1."""
    for start, _end in _trigger_iter(text_lowered, trigger_lowered, match_mode):
        return start
    return -1


def match_cards(text, cards, match_mode="Whole Word", case_sensitive=False, match_all=False, match_index=0):
    """Find cards whose triggers appear in ``text``.

    Every trigger occurrence of every card is considered so a valid later hit
    is not discarded just because an earlier trigger overlapped a longer match
    from another card. Matches are ordered by position in the text (longest
    trigger first at the same start), and overlapping spans are suppressed so
    a shorter sub-trigger (e.g. ``Emma Watson``) cannot shadow or double-match
    a longer trigger (e.g. ``Emma Watson Young`` or ``Young Emma Watson``).
    When ``match_all`` is disabled, ``match_index`` selects which matched
    character to return (or ``[]`` if fewer distinct characters matched).
    """
    if not text:
        return []
    haystack = text if case_sensitive else text.lower()
    hits = []
    for card in cards:
        triggers = card.get("triggers")
        if not triggers:
            triggers = [card.get("trigger") or ""]
        for trigger in triggers:
            trigger = str(trigger or "").strip()
            if not trigger:
                continue
            needle = trigger if case_sensitive else trigger.lower()
            for start, end in _trigger_iter(haystack, needle, match_mode):
                hits.append((start, end, end - start, card["id"], card))
    # Earliest start first; at the same start, longest trigger wins.
    hits.sort(key=lambda item: (item[0], -item[2], item[3]))
    matched = []
    accepted_spans = []
    seen_card_ids = set()
    for start, end, _tlen, cid, card in hits:
        if cid in seen_card_ids:
            continue
        if any(start < a_end and end > a_start for a_start, a_end in accepted_spans):
            continue
        accepted_spans.append((start, end))
        seen_card_ids.add(cid)
        matched.append(card)
    if not matched:
        return []
    if match_all:
        return matched
    try:
        idx = max(0, int(match_index or 0))
    except (TypeError, ValueError):
        idx = 0
    return [matched[idx]] if idx < len(matched) else []


def _entry_timestamp(entry):
    if isinstance(entry, dict):
        try:
            return int(entry.get("last_updated", 0))
        except (TypeError, ValueError):
            return 0
    return 0


def _load_cycle_state():
    try:
        if not os.path.exists(CYCLE_STATE_FILE):
            return {}
        with open(CYCLE_STATE_FILE, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _save_cycle_state(state):
    try:
        os.makedirs(USER_DIR, exist_ok=True)
        # Evict entries untouched for >30 days and keep at most 100 newest keys.
        prune_timestamped_state(state)
        atomic_write_json(CYCLE_STATE_FILE, state, indent=2)
    except Exception as exc:
        print(f"[SaturnNodes] Error saving character cycle state: {exc}")


def _current_prompt_id():
    return get_current_prompt_id()


def _remember_assignment(assigned, prompt_id, card_id, limit=50):
    if not prompt_id:
        return
    assigned.pop(prompt_id, None)
    assigned[prompt_id] = card_id
    while len(assigned) > limit:
        assigned.pop(next(iter(assigned)))


def select_cycled(mode, node_id, card_ids, prompt_id=None):
    """Sequential / Random / Random (No Replace) pick over ``card_ids``."""
    card_ids = [card_id for card_id in card_ids if card_id]
    if not card_ids:
        return None
    prefix = {
        "Random": "rand",
        "Sequential": "seq",
        "Random (No Replace)": "noreplace",
    }.get(mode)
    if not prefix:
        return None

    choices_hash = hashlib.sha256(
        json.dumps(sorted(card_ids), ensure_ascii=False).encode("utf-8")
    ).hexdigest()[:16]
    state_key = f"card_{prefix}_{node_id}_{choices_hash}"

    with _STATE_LOCK:
        state = _load_cycle_state()
        node_state = state.get(state_key)
        if isinstance(node_state, dict):
            raw_assigned = node_state.get("assigned", {})
            assigned = dict(raw_assigned) if isinstance(raw_assigned, dict) else {}
            raw_pool = node_state.get("pool", [])
            pool = list(raw_pool) if isinstance(raw_pool, (list, tuple)) else []
            last_selected = node_state.get("last")
            raw_order = node_state.get("order")
            order = list(raw_order) if isinstance(raw_order, (list, tuple)) else []
            try:
                index = max(0, int(node_state.get("index", 0)))
            except (TypeError, ValueError):
                index = 0
        else:
            assigned, pool, last_selected, order, index = {}, [], None, [], 0

        if mode == "Sequential":
            if not order or sorted(order) != sorted(card_ids):
                order = list(card_ids)
            if order:
                index %= len(order)
        else:
            order = []

        selected = None
        if prompt_id and prompt_id in assigned:
            candidate = assigned[prompt_id]
            selected = candidate if candidate in card_ids else None

        if selected is None:
            if mode == "Sequential":
                selected = order[index % len(order)] if order else None
                index += 1
            elif mode == "Random":
                selected = random.choice(card_ids)
            else:
                pool = [card_id for card_id in pool if card_id in card_ids]
                if not pool:
                    pool = list(card_ids)
                    random.shuffle(pool)
                    if len(pool) > 1 and last_selected in pool:
                        if pool[0] == last_selected:
                            swap_index = random.randrange(1, len(pool))
                            pool[0], pool[swap_index] = pool[swap_index], pool[0]
                selected = pool.pop(0)
                last_selected = selected

        if prompt_id and selected:
            _remember_assignment(assigned, prompt_id, selected)

        entry = {"assigned": assigned, "last_updated": int(time.time())}
        if mode == "Sequential":
            entry["index"] = index
            entry["order"] = order
        if mode == "Random (No Replace)":
            entry["pool"] = pool
            entry["last"] = last_selected
        state[state_key] = entry
        _save_cycle_state(state)
        return selected


def parse_selected(raw):
    if raw is None or isinstance(raw, (bool, int, float, dict)):
        return []
    if isinstance(raw, (list, tuple)):
        return [item.strip() for item in raw if isinstance(item, str) and item.strip()]
    if not isinstance(raw, str):
        return []
    text = raw.strip()
    if not text:
        return []
    if text.startswith("[") or text.startswith("{"):
        try:
            parsed = json.loads(text)
        except Exception:
            return []
        if isinstance(parsed, list):
            return [item.strip() for item in parsed if isinstance(item, str) and item.strip()]
        return []
    return [part.strip() for part in text.split(",") if part.strip()]


def select_cards(cards, selected_ids, selection_mode, node_id, prompt_id=None):
    """Resolve the manually selected ids into the cards used for this run."""
    by_id = {card["id"]: card for card in cards}
    ordered = [by_id[card_id] for card_id in selected_ids if card_id in by_id]

    if selection_mode == "None":
        return []
    if selection_mode == "All":
        return ordered
    if not ordered:
        return []
    picked = select_cycled(selection_mode, node_id, [card["id"] for card in ordered], prompt_id)
    if not picked:
        return []
    return [by_id[picked]] if picked in by_id else []


# ---------------------------------------------------------------------------
# Output assembly
# ---------------------------------------------------------------------------

def build_outputs(cards, separator=", ", available=None):
    positives = []
    negatives = []
    stack = []
    names = []
    seen = set()
    available = available if available is not None else available_loras()

    for card in cards:
        # The prompt snippet is what downstream prompt nodes receive. Imported
        # cards default to just their display name, so an empty snippet falls
        # back to the name instead of emitting nothing.
        snippet = card.get("positive") or card.get("name") or card.get("id", "")
        if snippet:
            positives.append(snippet)
        if card.get("negative"):
            negatives.append(card["negative"])
        names.append(card.get("name") or card.get("id", ""))
        for entry in card.get("loras", []):
            if not entry.get("enabled", True):
                continue
            resolved = resolve_lora(entry.get("name", ""), available)
            key = (resolved or entry.get("name", "")).replace("\\", "/").lower()
            if key in seen:
                continue
            seen.add(key)
            stack.append(
                {
                    "name": resolved or entry.get("name", ""),
                    "requested": entry.get("name", ""),
                    "strength_model": entry.get("strength_model", 1.0),
                    "strength_clip": entry.get("strength_clip", 1.0),
                    "resolved": bool(resolved),
                }
            )
    joiner = separator if separator is not None else ", "
    return joiner.join(positives), joiner.join(negatives), stack, ", ".join(names)


def _notify_ui(node_id, card_ids, mode, status):
    try:
        PromptServer.instance.send_sync(
            "saturnnodes_character_presets_selected",
            {
                "node_id": str(node_id),
                "cards": list(card_ids),
                "mode": mode,
                "status": status,
            },
        )
    except Exception:
        pass


# ---------------------------------------------------------------------------
# Nodes
# ---------------------------------------------------------------------------

class CharacterPresetPicker:
    """Visual character preset browser.

    Emits the selected cards' LoRA stack plus their positive and negative
    prompts. When an upstream text is connected and not empty, the cards are
    chosen by scanning that text for their triggers; otherwise the clicked
    cards are used.
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "folder": ("STRING", {"default": ""}),
                "selection_mode": (SELECTION_MODES, {"default": "Sequential"}),
                "separator": ("STRING", {"default": ", ", "advanced": True}),
                "match_mode": (MATCH_MODES, {"default": "Whole Word", "advanced": True}),
                "match_all": ("BOOLEAN", {"default": False, "advanced": True}),
                "case_sensitive": ("BOOLEAN", {"default": False, "advanced": True}),
                "include_disabled": ("BOOLEAN", {"default": False, "advanced": True}),
                "sort_presets_by": (SORT_PRESETS, {"default": "Name (A-Z)", "advanced": True}),
                "folder_position": (
                    ["Folders First", "Root Presets First"],
                    {"default": "Folders First", "advanced": True},
                ),
                "display_mode": (["Scrollable", "Show All"], {"default": "Scrollable", "advanced": True}),
                # Appended last on purpose: shifting widget positions would
                # corrupt the saved widget_values of existing workflows.
                "sort_folders_by": (SORT_FOLDERS, {"default": "Name (A-Z)", "advanced": True}),
                "content_alignment": (
                    ["Left Aligned", "Right Aligned"],
                    {"default": "Left Aligned", "advanced": True},
                ),
            },
            "optional": {
                "text": ("STRING", {"forceInput": True}),
                "match_index": (
                    "INT",
                    {
                        "default": 0,
                        "min": 0,
                        "max": 64,
                        "step": 1,
                        "advanced": True,
                        "tooltip": "0-based index of the matched character when detecting from text with match_all disabled (0 = 1st character in prompt, 1 = 2nd, 2 = 3rd, etc.). Emits empty outputs if fewer characters match.",
                    },
                ),
            },
            "hidden": {
                "_selected_presets": ("STRING", {"default": "[]"}),
                "_scrape_on_new": ("STRING", {"default": "true"}),
                "unique_id": "UNIQUE_ID",
            },
        }

    RETURN_TYPES = (STACK_TYPE, "STRING", "STRING", "STRING", "STRING")
    RETURN_NAMES = ("loras", "loras_json", "positive", "negative", "names")
    FUNCTION = "pick"
    CATEGORY = CARD_CATEGORY
    DESCRIPTION = (
        "Visual character preset browser. Pick cards to emit their LoRA stack and "
        "prompts. When the optional text input carries a prompt, the cards are "
        "detected from their trigger words instead, and the clicked selection is "
        "ignored for that run."
    )

    @classmethod
    def IS_CHANGED(cls, selection_mode="Sequential", folder="", text="", **kwargs):
        signature = _presets_signature()
        lora_count = len(available_loras())
        if text is None or (isinstance(text, str) and text.strip()):
            return f"{signature}|{lora_count}|detect|{text}"
        if selection_mode in ("Sequential", "Random", "Random (No Replace)"):
            return time.time()
        return f"{signature}|{lora_count}|{selection_mode}|{folder}"

    def pick(
        self,
        folder="",
        selection_mode="Sequential",
        separator=", ",
        match_mode="Whole Word",
        match_all=False,
        case_sensitive=False,
        include_disabled=False,
        sort_presets_by="Name (A-Z)",
        sort_folders_by="Name (A-Z)",
        folder_position="Folders First",
        display_mode="Scrollable",
        content_alignment="Left Aligned",
        text="",
        match_index=0,
        _selected_presets="[]",
        _scrape_on_new="true",
        unique_id="default",
        **kwargs,
    ):
        cards = list_cards(folder=folder, include_disabled=include_disabled)
        available = available_loras()
        prompt_id = _current_prompt_id()
        status = ""
        has_text = bool((text or "").strip())

        if has_text:
            chosen = match_cards(text, cards, match_mode, case_sensitive, match_all, match_index=match_index)
            if not chosen:
                status = "no-match"
        else:
            chosen = select_cards(cards, parse_selected(_selected_presets), selection_mode, unique_id, prompt_id)
            if not chosen and selection_mode != "None":
                status = "no-selection"

        positive, negative, stack, names = build_outputs(chosen, separator, available)
        increment_usage([card["id"] for card in chosen])
        _notify_ui(unique_id, [card["id"] for card in chosen], "Detect" if has_text else "Select", status)

        missing = [entry["requested"] for entry in stack if not entry["resolved"]]
        if missing:
            print(f"[SaturnNodes] Character Preset Picker: missing LoRA file(s): {', '.join(missing)}")

        return (stack, json.dumps(stack, ensure_ascii=False, allow_nan=False), positive, negative, names)


class ApplyCharacterLoRAs:
    """Apply a character preset LoRA stack to a MODEL/CLIP pair."""

    def __init__(self):
        self.loaded_lora = None

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "model": ("MODEL",),
                "clip": ("CLIP",),
            },
            "optional": {
                "loras": (STACK_TYPE,),
                "loras_json": ("STRING", {"forceInput": True}),
            },
        }

    RETURN_TYPES = ("MODEL", "CLIP")
    RETURN_NAMES = ("MODEL", "CLIP")
    FUNCTION = "apply"
    CATEGORY = CARD_CATEGORY
    DESCRIPTION = (
        "Applies the LoRA stack emitted by the Character Preset Picker, using each "
        "entry's own model and clip strength."
    )

    def apply(self, model, clip, loras=None, loras_json=None):
        stack = loras if isinstance(loras, list) else []
        if not stack and loras_json:
            try:
                parsed = json.loads(loras_json)
                if isinstance(parsed, list):
                    stack = parsed
            except Exception:
                stack = []

        current_model = model
        current_clip = clip
        available = available_loras()

        for entry in stack:
            if comfy is not None and hasattr(comfy, "model_management"):
                comfy.model_management.throw_exception_if_processing_interrupted()
            if not isinstance(entry, dict):
                continue
            requested = entry.get("name") or entry.get("requested") or ""
            resolved = resolve_lora(requested, available)
            if not resolved:
                print(f"[SaturnNodes] Apply Character LoRAs: skipping missing LoRA '{requested}'")
                continue
            strength_model = _as_float(entry.get("strength_model", 1.0), 1.0)
            strength_clip = _as_float(entry.get("strength_clip", 1.0), 1.0)

            if strength_model == 0 and strength_clip == 0:
                increment_lora_usage(resolved)
                continue

            try:
                lora_path = folder_paths.get_full_path("loras", resolved)
                if not lora_path or not os.path.exists(lora_path):
                    print(f"[SaturnNodes] Apply Character LoRAs: file not found for '{resolved}'")
                    continue
                if load_lora_for_models_with_metadata is not None:
                    current_model, current_clip = load_lora_for_models_with_metadata(
                        current_model,
                        current_clip,
                        lora_path,
                        strength_model,
                        strength_clip,
                        load_torch_fn=load_torch_file,
                        apply_lora_fn=comfy.sd.load_lora_for_models,
                        cache_holder=self,
                    )
                else:
                    lora_data = load_torch_file(lora_path, safe_load=True)
                    current_model, current_clip = comfy.sd.load_lora_for_models(
                        current_model, current_clip, lora_data, strength_model, strength_clip
                    )
                # A character card counts as LoRA usage too, so the Visual LoRA
                # Loader badges stay in sync with character-driven renders.
                increment_lora_usage(resolved)
            except BaseException as exc:
                if comfy is not None and hasattr(comfy, "model_management"):
                    interrupt_cls = getattr(comfy.model_management, "InterruptProcessingException", None)
                    oom_cls = getattr(comfy.model_management, "OOM_EXCEPTION", None)
                    if (interrupt_cls and isinstance(exc, interrupt_cls)) or (oom_cls and isinstance(exc, oom_cls)):
                        raise
                if not isinstance(exc, Exception):
                    raise
                print(f"[SaturnNodes] Apply Character LoRAs: failed to load '{resolved}': {exc}")

        if len(stack) > 1:
            self.loaded_lora = None

        return (current_model, current_clip)


# ---------------------------------------------------------------------------
# HTTP routes
# ---------------------------------------------------------------------------

def _read_allowed(request):
    """Read-only card endpoints are loaded by plain fetch/`<img>` tags, which
    cannot attach the CSRF header. Keep them loopback + same-origin only."""
    return is_local_request(request) and is_same_origin_or_direct(request)


def _maybe_start_scraping(payload):
    """Start the shared LoRA preview scraper when the hidden picker flag allows it."""
    if str((payload or {}).get("scrape_on_new", "false")).lower() != "true":
        return False
    try:
        from .lora_loader import start_async_scraping

        start_async_scraping()
        return True
    except Exception:
        return False


def reset_cycle_state(node_id=""):
    """Delete the cycle counters for one picker node (or every node)."""
    node_id = str(node_id or "").strip()
    with _STATE_LOCK:
        state = _load_cycle_state()
        if node_id and node_id != "all":
            prefixes = (
                f"card_seq_{node_id}_",
                f"card_rand_{node_id}_",
                f"card_noreplace_{node_id}_",
            )
            removed = 0
            for key in list(state.keys()):
                if key.startswith(prefixes):
                    del state[key]
                    removed += 1
        else:
            removed = len(state)
            state = {}
        _save_cycle_state(state)
    return removed


def reset_usage_file():
    """Empty character_usage.json (usage badges, rank borders and sorting)."""
    with _USAGE_LOCK:
        _save_usage({})


def clear_thumbnail_cache():
    """Delete cached WebP thumbnails and return how many files were removed."""
    from .lora_loader import THUMBNAILS_DIR

    cache_dir = os.path.realpath(THUMBNAILS_DIR)
    canonical_user = os.path.realpath(USER_DIR)
    try:
        if os.path.commonpath([canonical_user, cache_dir]) != canonical_user:
            raise PermissionError("Security: cache path escapes user directory")
    except ValueError as exc:
        raise PermissionError("Security path validation error") from exc
    removed = 0
    if os.path.isdir(cache_dir):
        for name in os.listdir(cache_dir):
            entry = os.path.join(cache_dir, name)
            if os.path.isfile(entry):
                try:
                    os.remove(entry)
                    removed += 1
                except Exception:
                    pass
    return removed


def _build_presets_response(folder, include_disabled):
    all_cards = list_cards(folder="", include_disabled=True, use_cache=True)
    all_ids = [card["id"] for card in all_cards]
    prefix = normalize_card_id(folder).lower()
    cards = all_cards
    if prefix:
        cards = [
            card
            for card in cards
            if card["folder"].lower() == prefix
            or card["folder"].lower().startswith(prefix + "/")
        ]
    if not include_disabled:
        cards = [card for card in cards if card.get("enabled", True)]
    with _CARD_CACHE_LOCK:
        cached_folders = (
            list(_CARD_CACHE["folders"])
            if _CARD_CACHE["presets_dir"] == PRESETS_DIR and _CARD_CACHE["signature"] is not None
            else None
        )
    return {
        "cards": cards,
        "folders": cached_folders if cached_folders is not None else list_folders(),
        "ids": all_ids,
        "root": PRESETS_DIR,
    }


def _rename_case_only_sidecars(source_base, target_base):
    """Safely rename sidecar thumbnails when only letter casing changes on Windows."""
    moved = False
    for candidate in _sidecar_images(source_base):
        extension = os.path.splitext(candidate)[1]
        final_target = target_base + extension
        if candidate == final_target:
            continue
        tmp_path = f"{candidate}.renaming.{os.getpid()}.{threading.get_ident()}"
        try:
            os.replace(candidate, tmp_path)
            os.replace(tmp_path, final_target)
            moved = True
        except OSError:
            if os.path.exists(tmp_path) and not os.path.exists(candidate):
                try:
                    os.replace(tmp_path, candidate)
                except OSError:
                    pass
    if moved:
        invalidate_card_cache()
    return moved


def _save_card_with_rename(card_id, original_id, card, thumbnail=None, remove_thumbnail=False):
    """Saves a card and safely handles renames (including Windows case-only renames).

    Returns (status_code, body_dict).
    """
    is_rename = bool(original_id and original_id != card_id)
    orig_path = card_json_path(original_id) if is_rename else None
    target_path = card_json_path(card_id)
    if not target_path:
        return 400, {"error": "Invalid card id"}

    is_case_only_rename = bool(
        is_rename
        and orig_path
        and orig_path.lower() == target_path.lower()
    )

    same_physical_file = False
    if is_rename and orig_path and os.path.exists(orig_path) and os.path.exists(target_path):
        try:
            same_physical_file = os.path.samefile(orig_path, target_path)
        except OSError:
            same_physical_file = os.path.normcase(orig_path) == os.path.normcase(target_path)

    if is_rename and os.path.exists(target_path) and not same_physical_file:
        return 409, {"error": "A card with that name already exists"}

    if is_case_only_rename and orig_path and os.path.exists(orig_path):
        tmp_json = f"{orig_path}.renaming.{os.getpid()}.{threading.get_ident()}"
        try:
            os.replace(orig_path, tmp_json)
            os.replace(tmp_json, target_path)
        except OSError:
            if os.path.exists(tmp_json) and not os.path.exists(orig_path):
                try:
                    os.replace(tmp_json, orig_path)
                except OSError:
                    pass
        _rename_case_only_sidecars(os.path.splitext(orig_path)[0], os.path.splitext(target_path)[0])

    try:
        saved = save_card(card_id, card)
    except Exception as exc:
        return 500, {"error": str(exc)}

    if is_rename:
        if not is_case_only_rename:
            try:
                _move_thumbnail(original_id, card_id)
            except Exception:
                pass
            try:
                delete_card(original_id)
            except Exception:
                pass
        _migrate_usage_key(original_id, card_id)

    thumbnail_error = None
    if thumbnail:
        thumbnail_error = _write_thumbnail(card_id, thumbnail)
    elif remove_thumbnail:
        _remove_thumbnail(card_id)

    available = available_loras()
    return 200, {
        "status": "ok",
        "card": saved,
        "missing_loras": [
            entry["name"]
            for entry in saved["loras"]
            if not resolve_lora(entry["name"], available)
        ],
        "thumbnail_error": thumbnail_error,
    }


def _move_thumbnail(source_id, target_id):
    source = card_json_path(source_id)
    target = card_json_path(target_id)
    if not source or not target:
        return False
    source_base = os.path.splitext(source)[0]
    target_base = os.path.splitext(target)[0]
    if os.path.normcase(source_base) == os.path.normcase(target_base):
        return _rename_case_only_sidecars(source_base, target_base)
    try:
        os.makedirs(os.path.dirname(target_base), exist_ok=True)
    except OSError:
        return False
    moved = False
    for candidate in _sidecar_images(source_base):
        extension = os.path.splitext(candidate)[1]
        try:
            os.replace(candidate, target_base + extension)
            moved = True
        except OSError:
            pass
    if moved:
        invalidate_card_cache()
    return moved


def _remove_thumbnail(card_id):
    path = card_json_path(card_id)
    if not path:
        return False
    base_no_ext = os.path.splitext(path)[0]
    removed = False
    for candidate in _sidecar_images(base_no_ext):
        try:
            os.remove(candidate)
            removed = True
        except OSError:
            pass
    invalidate_card_cache()
    return removed


def _write_thumbnail(card_id, data_url):
    try:
        header, _, encoded = str(data_url).partition(",")
        if "base64" not in header:
            return "Unsupported image payload"
        mime = header.split(";", 1)[0].replace("data:", "").strip().lower()
        extension = {
            "image/png": ".png",
            "image/jpeg": ".jpg",
            "image/jpg": ".jpg",
            "image/webp": ".webp",
        }.get(mime)
        if not extension:
            return "Unsupported image type (use PNG, JPEG or WebP)"
        raw = base64.b64decode(encoded, validate=False)
        if len(raw) > _MAX_THUMBNAIL_BYTES:
            return "Image is too large (max 12 MB)"
        path = card_json_path(card_id)
        if not path:
            return "Invalid card id"
        base_no_ext = os.path.splitext(path)[0]
        target = base_no_ext + extension
        for stale in _sidecar_images(base_no_ext):
            if os.path.normcase(stale) != os.path.normcase(target):
                try:
                    os.remove(stale)
                except OSError:
                    pass
        tmp_path = f"{target}.tmp.{os.getpid()}.{threading.get_ident()}"
        try:
            with open(tmp_path, "wb") as handle:
                handle.write(raw)
                handle.flush()
            os.replace(tmp_path, target)
            tmp_path = None
        finally:
            if tmp_path and os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass
        invalidate_card_cache()
        return None
    except Exception as exc:
        return str(exc)


def _resolve_card_preview_and_thumb(card_id, full=False, max_size=256):
    card = load_card(card_id)
    path = card_preview_path(card_id, card)
    if not path or not os.path.isfile(path):
        return None
    allowed_bases = [PRESETS_DIR] + lora_roots()
    if not is_safe_path(path, allowed_bases=allowed_bases):
        return None
    if full:
        return path
    thumb = _shared_get_or_create_thumbnail(path, max_size=max_size)
    return thumb if (thumb and os.path.exists(thumb)) else path


if PromptServer.instance is not None:
    server = PromptServer.instance
    routes = server.routes

    @routes.get("/saturnnodes/character_presets/get_presets")
    async def get_presets_endpoint(request):
        if not _read_allowed(request):
            return web.json_response({"error": "Forbidden: Local access only"}, status=403)
        try:
            folder = request.query.get("folder", "")
            include_disabled = request.query.get("include_disabled", "false").lower() == "true"
            if request.query.get("scrape_on_new", "false").lower() == "true":
                try:
                    from .lora_loader import start_async_scraping

                    start_async_scraping()
                except Exception:
                    pass
            body = await asyncio.to_thread(_build_presets_response, folder, include_disabled)
            return web.json_response(body)
        except Exception as exc:
            return web.json_response({"error": str(exc)}, status=500)

    @routes.post("/saturnnodes/character_presets/reset_cycle")
    async def reset_character_cycle_endpoint(request):
        """Clear this picker's Sequential/Random cycle counters."""
        if not is_authenticated_local_request(request):
            return web.json_response({"error": "Forbidden: Local authenticated access only"}, status=403)
        try:
            payload = await request.json()
        except Exception:
            payload = {}
        node_id = str(payload.get("node_id", "")).strip()
        try:
            removed = await asyncio.to_thread(reset_cycle_state, node_id)
            return web.json_response({"status": "ok", "removed": removed})
        except Exception as exc:
            return web.json_response({"status": "error", "message": str(exc)}, status=500)

    @routes.post("/saturnnodes/character_presets/reset_usage")
    async def reset_character_usage_endpoint(request):
        """Empty character_usage.json (usage badges, rank borders and sorting)."""
        if not is_authenticated_local_request(request):
            return web.json_response({"error": "Forbidden: Local authenticated access only"}, status=403)
        try:
            await asyncio.to_thread(reset_usage_file)
            return web.json_response({"status": "ok"})
        except Exception as exc:
            return web.json_response({"status": "error", "message": str(exc)}, status=500)

    @routes.post("/saturnnodes/character_presets/clear_cache")
    async def clear_character_cache_endpoint(request):
        """Delete cached WebP thumbnails (regenerated on demand)."""
        if not is_authenticated_local_request(request):
            return web.json_response({"error": "Forbidden: Local authenticated access only"}, status=403)
        try:
            removed = await asyncio.to_thread(clear_thumbnail_cache)
            return web.json_response({"status": "ok", "removed": removed})
        except Exception as exc:
            return web.json_response({"status": "error", "message": str(exc)}, status=500)

    @routes.get("/saturnnodes/character_presets/get_preview")
    async def get_preview_endpoint(request):
        if not _read_allowed(request):
            return web.json_response({"error": "Forbidden: Local access only"}, status=403)
        card_id = request.query.get("id", "")
        full = parse_env_bool(request.query.get("full", "false"), default=False)
        try:
            thumb_size = int(request.query.get("size", 256))
            thumb_size = max(64, min(1024, thumb_size))
        except Exception:
            thumb_size = 256
        serve_path = await asyncio.to_thread(_resolve_card_preview_and_thumb, card_id, full, thumb_size)
        if not serve_path or not os.path.isfile(serve_path):
            return web.Response(status=404)
        return web.FileResponse(serve_path)

    @routes.get("/saturnnodes/character_presets/get_loras")
    async def get_loras_endpoint(request):
        if not _read_allowed(request):
            return web.json_response({"error": "Forbidden: Local access only"}, status=403)
        names = await asyncio.to_thread(
            lambda: sorted({str(name).replace("\\", "/") for name in available_loras()}, key=str.lower)
        )
        return web.json_response({"loras": names})

    @routes.post("/saturnnodes/character_presets/save")
    async def save_card_endpoint(request):
        if not is_authenticated_local_request(request):
            return web.json_response({"error": "Forbidden: Local authenticated access only"}, status=403)
        try:
            payload = await request.json()
        except Exception:
            return web.json_response({"error": "Invalid JSON body"}, status=400)

        card_id = normalize_card_id(payload.get("id", ""))
        original_id = normalize_card_id(payload.get("original_id", "") or card_id)
        card = payload.get("card") or {}
        if not is_safe_card_id(card_id):
            return web.json_response({"error": "Invalid card id"}, status=400)
        if original_id and original_id != card_id and not is_safe_card_id(original_id):
            return web.json_response({"error": "Invalid original card id"}, status=400)

        status, body = await asyncio.to_thread(
            _save_card_with_rename,
            card_id,
            original_id,
            card,
            payload.get("thumbnail_data_url"),
            bool(payload.get("remove_thumbnail")),
        )
        if status == 200:
            _maybe_start_scraping(payload)
        return web.json_response(body, status=status)

    @routes.post("/saturnnodes/character_presets/delete")
    async def delete_card_endpoint(request):
        if not is_authenticated_local_request(request):
            return web.json_response({"error": "Forbidden: Local authenticated access only"}, status=403)
        try:
            payload = await request.json()
        except Exception:
            return web.json_response({"error": "Invalid JSON body"}, status=400)
        card_id = normalize_card_id(payload.get("id", ""))
        if not is_safe_card_id(card_id):
            return web.json_response({"error": "Invalid card id"}, status=400)
        removed = await asyncio.to_thread(delete_card, card_id)
        return web.json_response({"status": "ok" if removed else "missing"})

    @routes.post("/saturnnodes/character_presets/use_lora_preview")
    async def use_lora_preview_endpoint(request):
        if not is_authenticated_local_request(request):
            return web.json_response({"error": "Forbidden: Local authenticated access only"}, status=403)
        try:
            payload = await request.json()
        except Exception:
            return web.json_response({"error": "Invalid JSON body"}, status=400)
        card_id = normalize_card_id(payload.get("id", ""))
        if not is_safe_card_id(card_id):
            return web.json_response({"error": "Invalid card id"}, status=400)

        def _copy_lora_preview():
            card = load_card(card_id)
            if not card:
                return 404, {"error": "Card not found"}

            enabled = [entry for entry in card.get("loras", []) if entry.get("enabled", True)]
            if len(enabled) != 1:
                return 400, {"error": "Card needs exactly one LoRA to inherit its preview"}
            resolved = resolve_lora(enabled[0].get("name", ""))
            if not resolved:
                return 404, {"error": "LoRA not found"}
            source = lora_preview_path(resolved)
            if not source:
                return 404, {"error": "Image not found"}
            allowed_roots = lora_roots()
            if not allowed_roots or not is_safe_path(source, allowed_bases=allowed_roots):
                return 403, {"error": "Forbidden: LoRA preview escapes allowed directory"}

            card_path = card_json_path(card_id)
            if not card_path:
                return 400, {"error": "Invalid card id"}
            base_no_ext = os.path.splitext(card_path)[0]
            target = base_no_ext + os.path.splitext(source)[1].lower()
            for stale in _sidecar_images(base_no_ext):
                if os.path.normcase(stale) != os.path.normcase(target):
                    try:
                        os.remove(stale)
                    except OSError:
                        pass
            tmp_path = f"{target}.tmp.{os.getpid()}.{threading.get_ident()}"
            try:
                shutil.copyfile(source, tmp_path)
                os.replace(tmp_path, target)
                tmp_path = None
            except OSError as exc:
                return 500, {"error": str(exc)}
            finally:
                if tmp_path and os.path.exists(tmp_path):
                    try:
                        os.remove(tmp_path)
                    except OSError:
                        pass
            invalidate_card_cache()
            return 200, {"status": "ok"}

        status_code, body = await asyncio.to_thread(_copy_lora_preview)
        return web.json_response(body, status=status_code)

    @routes.post("/saturnnodes/character_presets/import_scan")
    async def import_scan_endpoint(request):
        if not is_authenticated_local_request(request):
            return web.json_response({"error": "Forbidden: Local authenticated access only"}, status=403)
        try:
            payload = await request.json()
        except Exception:
            return web.json_response({"error": "Invalid JSON body"}, status=400)
        try:
            root, entries = await asyncio.to_thread(
                scan_lora_import,
                payload.get("folder", ""),
                payload.get("target_folder", ""),
                payload.get("trigger_mode", "name"),
                bool(payload.get("overwrite", False)),
                payload.get("include_subfolders", True) is not False,
                None,
                payload.get("name_overrides"),
            )
        except ValueError as exc:
            return web.json_response({"error": str(exc)}, status=400)
        except Exception as exc:
            return web.json_response({"error": str(exc)}, status=500)
        return web.json_response(
            {
                "status": "ok",
                "root": root,
                "roots": lora_roots(),
                "candidates": entries,
            }
        )

    @routes.post("/saturnnodes/character_presets/import_loras")
    async def import_loras_endpoint(request):
        if not is_authenticated_local_request(request):
            return web.json_response({"error": "Forbidden: Local authenticated access only"}, status=403)
        try:
            payload = await request.json()
        except Exception:
            return web.json_response({"error": "Invalid JSON body"}, status=400)
        loras = payload.get("loras")
        if loras is not None and not isinstance(loras, list):
            return web.json_response({"error": "loras must be a list of LoRA names"}, status=400)
        try:
            result = await asyncio.to_thread(
                import_lora_cards,
                payload.get("folder", ""),
                loras,
                payload.get("target_folder", ""),
                payload.get("trigger_mode", "name"),
                bool(payload.get("overwrite", False)),
                payload.get("include_subfolders", True) is not False,
                payload.get("overrides"),
            )
        except ValueError as exc:
            return web.json_response({"error": str(exc)}, status=400)
        except Exception as exc:
            return web.json_response({"error": str(exc)}, status=500)
        _maybe_start_scraping(payload)
        return web.json_response({"status": "ok", **result})

    @routes.post("/saturnnodes/character_presets/open_folder")
    async def open_folder_endpoint(request):
        if not is_authenticated_local_request(request):
            return web.json_response({"error": "Forbidden: Local authenticated access only"}, status=403)
        ensure_presets_dir()
        canonical_presets = os.path.realpath(PRESETS_DIR)
        canonical_user = os.path.realpath(USER_DIR)
        try:
            if os.path.commonpath([canonical_user, canonical_presets]) != canonical_user:
                return web.json_response({"error": "Security: presets directory escapes user directory"}, status=403)
        except ValueError:
            return web.json_response({"error": "Security path validation error"}, status=403)
        try:
            if sys.platform == "win32":
                os.startfile(canonical_presets)  # noqa: S606 - local user initiated
            elif sys.platform == "darwin":
                subprocess.Popen(["open", canonical_presets])
            else:
                subprocess.Popen(["xdg-open", canonical_presets])
            return web.json_response({"status": "ok"})
        except Exception as exc:
            return web.json_response({"error": str(exc)}, status=500)
