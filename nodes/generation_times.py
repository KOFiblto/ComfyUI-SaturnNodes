"""
Generation-time tracking for SaturnNodes asset restoration.

ComfyUI measures prompt execution duration in main.py but only logs it; it is
not persisted in history or PNG metadata. This module wraps PromptQueue.get /
task_done once and records duration + output filenames in a small JSON file so
restored history entries can show a real execution time.
"""

import os
import json
import math
import queue
import time
import threading
from .utils import get_saturnnodes_user_dir, atomic_write_json

USER_DIR = get_saturnnodes_user_dir()
GENERATION_TIMES_FILE = os.path.join(USER_DIR, "generation_times.json")
MAX_ENTRIES = 1000

_LOCK = threading.RLock()
_WRITE_LOCK = threading.Lock()
_DATA = None
_DATA_MTIME = None
_BARE_INDEX = {}
_START_TIMES = {}
_PATCHED = False
_RECORD_QUEUE: queue.Queue = queue.Queue(maxsize=256)
_WORKER_STARTED = False


def _ensure_record_worker():
    global _WORKER_STARTED
    if _WORKER_STARTED:
        return
    with _LOCK:
        if _WORKER_STARTED:
            return
        _WORKER_STARTED = True
        def _loop():
            while True:
                snapshot = _RECORD_QUEUE.get()
                try:
                    _save_data(snapshot)
                except Exception:
                    pass
                finally:
                    _RECORD_QUEUE.task_done()
        threading.Thread(target=_loop, name="saturn_gentimes", daemon=True).start()


def flush_pending_writes():
    """Wait until all queued background persistence writes have completed."""
    _RECORD_QUEUE.join()


def get_entries_snapshot():
    """Return a thread-safe shallow copy of the recorded entries dict."""
    with _LOCK:
        entries = _load_data().get("entries", {})
        return dict(entries)


def _entry_timestamp(entry):
    if not isinstance(entry, dict):
        return 0
    try:
        value = int(entry.get("completed", 0))
    except (TypeError, ValueError, OverflowError):
        return 0
    return value if value >= 0 else 0


def _sanitize_data(data):
    """Return a JSON-safe copy of the duration store.

    Hand-edited or partially written files can contain non-finite, negative or
    non-numeric durations. Dropping them here keeps one corrupt entry from
    making every future save fail under ``allow_nan=False``.
    """
    payload = dict(data) if isinstance(data, dict) else {}
    payload.setdefault("version", 1)
    entries = {}
    raw_entries = payload.get("entries")
    if isinstance(raw_entries, dict):
        for key, entry in raw_entries.items():
            if not isinstance(entry, dict):
                continue
            try:
                duration = float(entry.get("duration"))
            except (TypeError, ValueError, OverflowError):
                continue
            if not math.isfinite(duration) or duration < 0:
                continue
            cleaned = dict(entry)
            cleaned["duration"] = duration
            try:
                completed = int(entry.get("completed", 0))
            except (TypeError, ValueError, OverflowError):
                completed = 0
            cleaned["completed"] = completed if completed >= 0 else 0
            entries[key] = cleaned
    payload["entries"] = entries
    return payload


def _rebuild_bare_index(entries):
    index = {}
    for k, v in entries.items():
        bare = k.rsplit("/", 1)[-1]
        index.setdefault(bare, []).append((k, v))
    return index


def _load_data():
    global _DATA, _DATA_MTIME, _BARE_INDEX
    with _LOCK:
        mtime = None
        try:
            if os.path.exists(GENERATION_TIMES_FILE):
                mtime = os.stat(GENERATION_TIMES_FILE).st_mtime_ns
        except OSError:
            mtime = None
        if _DATA is not None and mtime == _DATA_MTIME:
            return _DATA

        data = {"version": 1, "entries": {}}
        if mtime is not None:
            try:
                with open(GENERATION_TIMES_FILE, "r", encoding="utf-8") as f:
                    loaded = json.load(f)
                if isinstance(loaded, dict) and isinstance(loaded.get("entries"), dict):
                    data = _sanitize_data(loaded)
            except Exception:
                pass
        _DATA = data
        _DATA_MTIME = mtime
        _BARE_INDEX = _rebuild_bare_index(data.get("entries", {}))
        return _DATA


def _save_data(data):
    global _DATA_MTIME
    with _WRITE_LOCK:
        try:
            payload = _sanitize_data(data)
            atomic_write_json(GENERATION_TIMES_FILE, payload, indent=None, retries=3)
            try:
                mtime = os.stat(GENERATION_TIMES_FILE).st_mtime_ns
            except OSError:
                mtime = None
            with _LOCK:
                _DATA_MTIME = mtime
        except Exception as e:
            print(f"[SaturnNodes] Error saving generation times: {e}")


def _normalize_ref(filename, subfolder=""):
    sub = str(subfolder or "").replace("\\", "/").strip("/")
    name = str(filename or "").replace("\\", "/").strip("/")
    return f"{sub}/{name}" if sub else name


def record_generation_time(prompt_id, duration, files, status="success", async_save=False):
    """Store one prompt's wall-clock duration keyed by every output file."""
    try:
        duration = round(float(duration), 3)
    except (TypeError, ValueError, OverflowError):
        return
    if not math.isfinite(duration) or duration < 0 or not files:
        return

    completed_ms = int(time.time() * 1000)
    with _LOCK:
        data = _load_data()
        entries = data.setdefault("entries", {})
        for file_info in files:
            if not isinstance(file_info, dict):
                continue
            filename = file_info.get("filename")
            if not filename:
                continue
            key = _normalize_ref(filename, file_info.get("subfolder", ""))
            entries[key] = {
                "duration": duration,
                "completed": completed_ms,
                "prompt_id": str(prompt_id) if prompt_id else "",
                "status": str(status) if status is not None else "success",
            }

        if len(entries) > MAX_ENTRIES:
            keep = set(sorted(entries.keys(), key=lambda k: _entry_timestamp(entries[k]), reverse=True)[:MAX_ENTRIES])
            for key in [k for k in entries.keys() if k not in keep]:
                del entries[key]

        global _BARE_INDEX
        _BARE_INDEX = _rebuild_bare_index(entries)
        snapshot = {"version": data.get("version", 1), "entries": dict(entries)}
    if async_save:
        _ensure_record_worker()
        try:
            _RECORD_QUEUE.put_nowait(snapshot)
            return
        except queue.Full:
            pass
    _save_data(snapshot)


def get_generation_time(filename, subfolder="", file_mtime=None):
    """Return the recorded duration in seconds for an output file, or None.

    ``file_mtime`` (seconds since epoch) is optional and only used for the
    moved-file fallback. It prevents two different files that happen to share a
    bare filename from being assigned each other's duration.
    """
    if not filename:
        return None
    key = _normalize_ref(filename, subfolder)
    with _LOCK:
        entries = _load_data().get("entries", {})
        entry = entries.get(key)
        if entry is None:
            bare = str(filename).replace("\\", "/").strip("/")
            matches = list(_BARE_INDEX.get(bare, ()))
            if file_mtime is not None:
                try:
                    mtime_ms = float(file_mtime) * 1000.0
                    if not math.isfinite(mtime_ms):
                        return None
                except (TypeError, ValueError, OverflowError):
                    return None
                matches = [
                    (k, v) for k, v in matches
                    if abs(_entry_timestamp(v) - mtime_ms) <= 300000
                ]
            # Only use the fallback when exactly one record can belong to this
            # file. Guessing between same-named outputs is worse than showing
            # no duration at all.
            if len(matches) == 1:
                entry = matches[0][1]
        if isinstance(entry, dict):
            try:
                duration = float(entry.get("duration"))
            except (TypeError, ValueError, OverflowError):
                return None
            if math.isfinite(duration) and duration >= 0:
                return duration
        return None


def get_generation_time_debug():
    with _LOCK:
        entries = _load_data().get("entries", {})
        return {"recorded_files": len(entries), "max_entries": MAX_ENTRIES}


def _extract_output_files(history_result):
    files = []
    if not isinstance(history_result, dict):
        return files
    outputs = history_result.get("outputs")
    if not isinstance(outputs, dict):
        return files
    for node_output in outputs.values():
        if not isinstance(node_output, dict):
            continue
        for image in node_output.get("images", []) or []:
            if not isinstance(image, dict) or not image.get("filename"):
                continue
            # Only permanently saved outputs are eligible for restored-asset
            # history entries. Temporary previews can share filenames.
            if image.get("type", "output") != "output":
                continue
            files.append({
                "filename": image.get("filename"),
                "subfolder": image.get("subfolder", ""),
                "type": "output",
            })
    return files


def patch_prompt_queue(server):
    """Wrap PromptQueue.get/task_done once to measure real execution durations."""
    global _PATCHED
    if _PATCHED:
        return
    queue = getattr(server, "prompt_queue", None)
    if queue is None or not hasattr(queue, "get") or not hasattr(queue, "task_done"):
        return
    if getattr(queue, "_saturnnodes_time_patched", False):
        _PATCHED = True
        return

    original_get = queue.get

    def timed_get(*args, **kwargs):
        item = original_get(*args, **kwargs)
        if item is not None:
            try:
                # ComfyUI's PromptQueue.get returns (queue_item, task_id).
                # Support a bare queue item as well for lightweight/legacy
                # queue implementations used by tests or custom servers.
                queue_item = item[0] if (
                    isinstance(item, (tuple, list))
                    and len(item) == 2
                    and isinstance(item[0], (tuple, list))
                ) else item
                prompt_id = str(queue_item[1]) if (
                    isinstance(queue_item, (tuple, list)) and len(queue_item) > 1
                ) else None
                if prompt_id:
                    with _LOCK:
                        _START_TIMES[prompt_id] = time.time()
                        while len(_START_TIMES) > 2000:
                            _START_TIMES.pop(next(iter(_START_TIMES)))
            except Exception:
                pass
        return item

    original_task_done = queue.task_done

    def timed_task_done(item_id, history_result, status=None, process_item=None):
        prompt_id = None
        try:
            mutex = getattr(queue, "mutex", None)
            if mutex:
                with mutex:
                    running = queue.currently_running.get(item_id)
            else:
                running = queue.currently_running.get(item_id)
            if isinstance(running, (tuple, list)) and len(running) > 1:
                prompt_id = str(running[1])
        except Exception:
            prompt_id = None

        started = None
        with _LOCK:
            if prompt_id:
                started = _START_TIMES.pop(prompt_id, None)

        try:
            return original_task_done(item_id, history_result, status, process_item)
        finally:
            if prompt_id and started is not None:
                status_str = getattr(status, "status_str", status)
                elapsed = max(0.0, time.time() - started)
                files = _extract_output_files(history_result)
                record_generation_time(prompt_id, elapsed, files, status_str, async_save=True)

    queue.get = timed_get
    queue.task_done = timed_task_done
    try:
        queue._saturnnodes_time_patched = True
    except Exception:
        pass
    _PATCHED = True
