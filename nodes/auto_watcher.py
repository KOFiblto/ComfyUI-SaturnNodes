import os
import re
import threading
import time
import numpy as np
import torch
from PIL import Image, ImageOps
import comfy.model_management
from .utils import (
    sanitize_folder_path,
    is_safe_path,
    get_allowed_folder_watch_directories,
    get_current_prompt_id,
)

def is_file_ready(filepath):
    try:
        if not os.path.exists(filepath) or os.path.getsize(filepath) == 0:
            return False
        with open(filepath, "rb") as f:
            f.seek(0, os.SEEK_END)
        return True
    except (OSError, IOError, PermissionError):
        return False

_WATCHER_LOCK = threading.RLock()
_WATCHER_STATE = {}
_MAX_WATCHER_KEYS = 100


def _sleep_interruptible(seconds):
    remaining = max(0.0, float(seconds))
    while remaining > 0.0:
        comfy.model_management.throw_exception_if_processing_interrupted()
        chunk = min(0.25, remaining)
        time.sleep(chunk)
        remaining -= chunk


def _prune_watcher_state():
    if len(_WATCHER_STATE) > _MAX_WATCHER_KEYS:
        keep = sorted(
            _WATCHER_STATE.keys(),
            key=lambda k: _WATCHER_STATE[k].get("last_updated", 0),
            reverse=True,
        )[:_MAX_WATCHER_KEYS]
        keep_set = set(keep)
        for k in [k for k in _WATCHER_STATE.keys() if k not in keep_set]:
            del _WATCHER_STATE[k]


class LoadImageFromFolder:
    @classmethod
    def INPUT_TYPES(s):
        return {
            "required": {
                "folder": ("STRING", {"default": "input/watch"}),
                "wait_if_folder_is_empty": ("BOOLEAN", {"default": True}),
                "rescan_interval": ("INT", {"default": 2, "min": 1, "max": 60}),
                "sort_by": (["date_modified", "date_created", "name"], {"default": "date_modified"}),
                "regex_filter": ("STRING", {"default": ".*"}),
                "delete_image": ("BOOLEAN", {"default": False, "tooltip": "If enabled, deletes the image file from disk after loading it. If disabled, cycles through all images in the folder sequentially."}),
            },
            "hidden": {
                "unique_id": "UNIQUE_ID",
            }
        }

    RETURN_TYPES = ("IMAGE", "BOOLEAN")
    RETURN_NAMES = ("image", "has_image")
    FUNCTION = "watch"
    CATEGORY = "🪐 SaturnNodes/Automation"
    DESCRIPTION = "Loads an image from a folder, optionally waiting if the folder is empty, with automatic sequential cycling when delete is False."

    @classmethod
    def IS_CHANGED(s, **kwargs):
        # Force re-execution to continuously check folder status
        return float("NaN")

    def create_dummy_image(self):
        # Returns a 64x64 standard 0-tensor for safe no-image state
        return torch.zeros((1, 64, 64, 3), dtype=torch.float32)

    def load_and_remove_image(self, filepath, delete_image=False):
        with Image.open(filepath) as img:
            i = ImageOps.exif_transpose(img)
            image_array = np.array(i.convert("RGB")).astype(np.float32) / 255.0
            img_tensor = torch.from_numpy(image_array)[None,]
        
        if delete_image:
            if not is_safe_path(filepath, allowed_bases=get_allowed_folder_watch_directories()):
                print(f"[SaturnNodes Security] Refusing to delete '{filepath}': file is outside ComfyUI input/output directories.")
                return img_tensor
            try:
                os.remove(filepath)
            except Exception as e:
                print(f"[SaturnNodes] Warning: Failed to remove processed file '{filepath}': {e}")
            
        return img_tensor

    def get_filtered_files(self, folder, sort_by, regex_filter):
        valid_extensions = ('.png', '.jpg', '.jpeg', '.webp', '.bmp')
        try:
            regex = re.compile(regex_filter)
        except Exception as e:
            print(f"[SaturnNodes] Invalid regex: {e}. Falling back to .*")
            regex = re.compile(".*")

        files = []
        with os.scandir(folder) as it:
            for entry in it:
                try:
                    if entry.is_file(follow_symlinks=False) and entry.name.lower().endswith(valid_extensions):
                        if regex.search(entry.name):
                            files.append(entry.path)
                except OSError:
                    continue

        if not files:
            return []

        valid_files = []
        for file in files:
            try:
                if sort_by == "date_modified":
                    val = os.path.getmtime(file)
                elif sort_by == "date_created":
                    val = os.path.getctime(file)
                else:
                    val = file
                valid_files.append((file, val))
            except OSError:
                continue

        if sort_by in ("date_modified", "date_created"):
            valid_files.sort(key=lambda x: x[1], reverse=True) # newest first
        elif sort_by == "name":
            valid_files.sort(key=lambda x: x[1]) # alphabetical
            
        return [x[0] for x in valid_files]

    def _try_load_from_candidates(self, files, delete_image, unique_id, folder):
        if not files:
            return None

        if delete_image:
            for filepath in files:
                comfy.model_management.throw_exception_if_processing_interrupted()
                if not is_file_ready(filepath):
                    continue
                try:
                    return self.load_and_remove_image(filepath, delete_image=True)
                except Exception as e:
                    print(f"[SaturnNodes] Error processing {filepath}: {e}")
            return None

        state_key = f"{unique_id}_{folder}"
        current_pid = get_current_prompt_id()
        num_files = len(files)

        with _WATCHER_LOCK:
            node_state = _WATCHER_STATE.get(state_key, {"index": 0, "assigned": {}, "last_updated": 0})
            assigned = dict(node_state.get("assigned", {}))
            current_idx = int(node_state.get("index", 0))
            if current_pid and current_pid in assigned:
                start_idx = assigned[current_pid] % num_files
                reused_pid = True
            else:
                start_idx = current_idx % num_files
                reused_pid = False

        # Try candidates starting from start_idx, skipping unreadable/corrupt files
        for offset in range(num_files):
            comfy.model_management.throw_exception_if_processing_interrupted()
            idx = (start_idx + offset) % num_files
            filepath = files[idx]
            if not is_file_ready(filepath):
                continue
            try:
                img_tensor = self.load_and_remove_image(filepath, delete_image=False)
            except Exception as e:
                print(f"[SaturnNodes] Error processing {filepath}: {e}")
                continue

            # Advance index only after load succeeds
            with _WATCHER_LOCK:
                if current_pid:
                    assigned.pop(current_pid, None)
                    assigned[current_pid] = idx
                    while len(assigned) > 50:
                        assigned.pop(next(iter(assigned)))
                next_idx = (idx + 1) % num_files if not reused_pid else current_idx
                _WATCHER_STATE[state_key] = {
                    "index": next_idx,
                    "assigned": assigned,
                    "last_updated": time.time(),
                }
                _prune_watcher_state()
            return img_tensor

        return None

    def watch(self, folder, wait_if_folder_is_empty, rescan_interval, sort_by, regex_filter, delete_image=False, unique_id="default", **kwargs):
        folder = sanitize_folder_path(folder, default_dir="watch")
        
        if wait_if_folder_is_empty:
            while True:
                comfy.model_management.throw_exception_if_processing_interrupted()

                if os.path.exists(folder) and os.path.isdir(folder):
                    try:
                        files = self.get_filtered_files(folder, sort_by, regex_filter)
                        img_tensor = self._try_load_from_candidates(files, delete_image, unique_id, folder)
                        if img_tensor is not None:
                            return (img_tensor, True)
                    except comfy.model_management.InterruptProcessingException:
                        raise
                    except Exception as e:
                        print(f"[SaturnNodes] Error accessing directory {folder}: {e}")

                _sleep_interruptible(rescan_interval)
        else:
            if os.path.exists(folder) and os.path.isdir(folder):
                try:
                    files = self.get_filtered_files(folder, sort_by, regex_filter)
                    img_tensor = self._try_load_from_candidates(files, delete_image, unique_id, folder)
                    if img_tensor is not None:
                        return (img_tensor, True)
                except comfy.model_management.InterruptProcessingException:
                    raise
                except Exception as e:
                    print(f"[SaturnNodes] Error accessing directory {folder}: {e}")

            # No image present or folder missing -> return standard dummy tensor & False immediately
            return (self.create_dummy_image(), False)
