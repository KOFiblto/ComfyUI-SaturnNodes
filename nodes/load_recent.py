import os
import threading
import time
import torch
import numpy as np
from PIL import Image, ImageOps
import comfy.model_management
import folder_paths
from .utils import sanitize_folder_path, is_safe_path

LOADER_CATEGORY = "🪐 SaturnNodes/Loaders"
_VALID_EXTENSIONS = ('.png', '.jpg', '.jpeg', '.webp', '.bmp')
_SCAN_CACHE_LOCK = threading.Lock()
_SCAN_CACHE = {"dir": None, "ts": 0.0, "files": []}
_SCAN_CACHE_TTL = 1.0


def _resolve_output_dir(output_folder):
    default_out = folder_paths.get_output_directory()
    clean_input = (output_folder or "").strip()
    if not clean_input or clean_input.lower() == "output":
        return default_out
    return sanitize_folder_path(clean_input, default_dir=default_out)


def _scan_output_images(output_dir):
    real_output_dir = os.path.abspath(os.path.realpath(output_dir))
    now = time.monotonic()
    with _SCAN_CACHE_LOCK:
        if _SCAN_CACHE["dir"] == real_output_dir and (now - _SCAN_CACHE["ts"]) < _SCAN_CACHE_TTL:
            return list(_SCAN_CACHE["files"])

    file_list = []
    stack = [real_output_dir]
    visited_dirs = set()
    while stack:
        current = stack.pop()
        comfy.model_management.throw_exception_if_processing_interrupted()
        if current in visited_dirs:
            continue
        visited_dirs.add(current)
        try:
            with os.scandir(current) as it:
                for entry in it:
                    try:
                        if entry.is_symlink():
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            real_sub = os.path.abspath(os.path.realpath(entry.path))
                            if os.path.commonpath([real_output_dir, real_sub]) == real_output_dir:
                                stack.append(real_sub)
                        elif entry.is_file(follow_symlinks=False) and entry.name.lower().endswith(_VALID_EXTENSIONS):
                            st = entry.stat(follow_symlinks=False)
                            file_list.append((entry.path, st.st_mtime))
                    except (OSError, ValueError):
                        continue
        except OSError:
            continue

    with _SCAN_CACHE_LOCK:
        _SCAN_CACHE["dir"] = real_output_dir
        _SCAN_CACHE["ts"] = time.monotonic()
        _SCAN_CACHE["files"] = list(file_list)
    return file_list


class LoadRecentOutputs:
    @classmethod
    def INPUT_TYPES(s):
        return {
            "required": {
                "output_folder": ("STRING", {"default": "output"}),
                "amount": ("INT", {"default": 5, "min": 1, "max": 100, "step": 1}),
                "index": ("INT", {
                    "default": 0, 
                    "min": 0, 
                    "max": 1000000, 
                    "step": 1,
                    "control_after_generate": "increment"
                }),
                "order": (["Newest First (0 = latest)", "Chronological (Oldest First)"], {
                    "default": "Newest First (0 = latest)",
                    "advanced": True
                }),
            }
        }

    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "load_single_image"
    CATEGORY = LOADER_CATEGORY
    DESCRIPTION = "Cycles through recently generated output images.\n\nExplanation of Index:\n- 'amount' grabs the X newest images from the folder.\n- 'index' selects which of those X images to output (0 = newest image).\n- If index exceeds amount, it loops back around."

    @classmethod
    def IS_CHANGED(cls, output_folder="output", **kwargs):
        try:
            output_dir = _resolve_output_dir(output_folder)
            if not os.path.isdir(output_dir):
                return ""
            files = _scan_output_images(output_dir)
            if not files:
                return ""
            newest_path, newest_mtime = max(files, key=lambda x: (x[1], x[0]))
            return f"{newest_mtime}:{newest_path}"
        except Exception:
            return float("NaN")

    def load_single_image(self, output_folder, amount, index, order="Newest First (0 = latest)", **kwargs):
        output_dir = _resolve_output_dir(output_folder)

        if not os.path.exists(output_dir):
            dummy = torch.zeros((1, 64, 64, 3), dtype=torch.float32)
            return (dummy,)

        try:
            file_list = _scan_output_images(output_dir)
        except Exception as e:
            print(f"[SaturnNodes] Error scanning output folder '{output_dir}': {e}")
            dummy = torch.zeros((1, 64, 64, 3), dtype=torch.float32)
            return (dummy,)

        if not file_list:
            dummy = torch.zeros((1, 64, 64, 3), dtype=torch.float32)
            return (dummy,)

        try:
            amount = max(1, int(amount))
        except (TypeError, ValueError, OverflowError):
            amount = 1
        try:
            index = max(0, int(index))
        except (TypeError, ValueError, OverflowError):
            index = 0

        # Newest first, with the path as a deterministic tie-breaker for files
        # copied/extracted with identical timestamps.
        file_list.sort(key=lambda x: (x[1], x[0]), reverse=True)
        recent_files = file_list[:amount]
        if "oldest" in str(order).lower() or "chronological" in str(order).lower():
            recent_files.reverse()

        actual_index = index % len(recent_files)
        target_file, _ = recent_files[actual_index]

        if not is_safe_path(target_file, [output_dir]):
            dummy = torch.zeros((1, 64, 64, 3), dtype=torch.float32)
            return (dummy,)

        try:
            with Image.open(target_file) as img:
                img = ImageOps.exif_transpose(img)
                image = img.convert("RGB")
                image = np.array(image).astype(np.float32) / 255.0
                image = torch.from_numpy(image).unsqueeze(0)
        except Exception as e:
            print(f"[SaturnNodes] Error loading recent output image {target_file}: {e}")
            image = torch.zeros((1, 64, 64, 3), dtype=torch.float32)

        return (image,)
