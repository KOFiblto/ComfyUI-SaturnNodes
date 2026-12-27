"""Lightweight prompt & dimension metadata extraction for images (used by Copy Prompt)."""

import json
import os
from PIL import Image, ImageOps
import piexif
import piexif.helper
from .utils import get_env_setting, parse_env_bool

MAX_EXTRACTED_PROMPT_CHARS = 16000


def is_copy_prompt_check_parameters_enabled():
    return parse_env_bool(get_env_setting("COPY_PROMPT_CHECK_PARAMETERS", "true"), default=True)


def is_copy_prompt_check_graph_enabled():
    return parse_env_bool(get_env_setting("COPY_PROMPT_CHECK_GRAPH", "true"), default=True)


def decode_bytes_safely(raw_bytes):
    if not isinstance(raw_bytes, bytes):
        return str(raw_bytes or "")
    for enc in ("utf-8", "utf-16le", "utf-16", "shift_jis", "gbk", "latin-1"):
        try:
            return raw_bytes.decode(enc)
        except (UnicodeDecodeError, LookupError):
            continue
    return raw_bytes.decode("utf-8", errors="ignore")


def parse_positive_from_parameters(parameters):
    if not parameters:
        return ""
    if isinstance(parameters, bytes):
        parameters = decode_bytes_safely(parameters)
    lines = str(parameters).replace("\r\n", "\n").split("\n")
    pos_lines = []
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("Negative prompt:") or stripped.startswith("Steps:"):
            break
        pos_lines.append(line)
    return "\n".join(pos_lines).strip()[:MAX_EXTRACTED_PROMPT_CHARS]


def _is_negative_key(name):
    low = str(name or "").lower()
    return "negative" in low or low == "neg" or low.endswith("_neg") or low.startswith("neg_")


def trace_positive_prompt_from_graph(prompt_data):
    """Traces positive prompt text upstream from sampler/guider nodes in a ComfyUI API prompt dict."""
    if not isinstance(prompt_data, dict):
        return ""

    start_nodes = []
    for ndata in prompt_data.values():
        if not isinstance(ndata, dict):
            continue
        ctype = str(ndata.get("class_type", ""))
        inputs = ndata.get("inputs", {})
        if not isinstance(inputs, dict):
            continue
        if any(kw in ctype for kw in ("Sampler", "Guider", "CFG")):
            for link_key in ("positive", "conditioning", "guider"):
                link = inputs.get(link_key)
                if isinstance(link, list) and len(link) > 0:
                    start_nodes.append(str(link[0]))

    visited = set()
    found_texts = []

    def _is_batch_source(ctype):
        low = str(ctype or "").lower()
        return "iterator" in low or "promptqueue" in low or "promptcounter" in low

    def walk(nid):
        if not nid or nid in visited:
            return
        visited.add(nid)
        ndata = prompt_data.get(nid)
        if not isinstance(ndata, dict):
            return
        ctype = str(ndata.get("class_type", ""))
        inputs = ndata.get("inputs", {})
        if not isinstance(inputs, dict):
            return

        # Never read or traverse upstream through multiline batch-prompt nodes
        # (PromptQueueIterator / PromptCounter): they hold the whole queue list,
        # not the single prompt popped for this image.
        if _is_batch_source(ctype):
            return

        for tkey in ("text", "prompt", "text_g", "text_l", "text_positive", "positive_prompt", "value", "string"):
            val = inputs.get(tkey)
            if isinstance(val, str) and val.strip():
                s = val.strip()
                if s not in found_texts:
                    found_texts.append(s)
            elif isinstance(val, list) and len(val) > 0:
                walk(str(val[0]))

        for in_name, in_val in inputs.items():
            if isinstance(in_val, list) and len(in_val) > 0:
                if _is_negative_key(in_name):
                    continue
                low = in_name.lower()
                if any(k in low for k in ("conditioning", "positive", "cond", "text", "prompt", "guider")):
                    walk(str(in_val[0]))

    for sn in start_nodes:
        walk(sn)

    if found_texts:
        return "\n".join(found_texts)[:MAX_EXTRACTED_PROMPT_CHARS]

    # Fallback: scan text/CLIPTextEncode nodes while skipping negative and batch-source nodes.
    for ndata in prompt_data.values():
        if not isinstance(ndata, dict):
            continue
        ctype = str(ndata.get("class_type", ""))
        if "negative" in ctype.lower() or _is_batch_source(ctype):
            continue
        inputs = ndata.get("inputs", {})
        if not isinstance(inputs, dict):
            continue
        if any(k in ctype for k in ("CLIPTextEncode", "Text", "Prompt")):
            for tkey in ("text", "prompt", "text_g", "text_l"):
                val = inputs.get(tkey)
                if isinstance(val, str) and len(val.strip()) > 1:
                    s = val.strip()
                    if s not in found_texts:
                        found_texts.append(s)
    return "\n".join(found_texts)[:MAX_EXTRACTED_PROMPT_CHARS] if found_texts else ""


def extract_metadata_from_image(filepath, check_parameters=None, check_graph=None):
    """Returns (positive_prompt, width, height) opening the image once and honoring EXIF orientation."""
    positive_prompt = ""
    width, height = 0, 0
    if not filepath or not os.path.isfile(filepath):
        return positive_prompt, width, height
    use_parameters = is_copy_prompt_check_parameters_enabled() if check_parameters is None else bool(check_parameters)
    use_graph = is_copy_prompt_check_graph_enabled() if check_graph is None else bool(check_graph)
    try:
        with Image.open(filepath) as raw:
            info = raw.info or {}
            # Compute EXIF-oriented dimensions without forcing a full pixel decode when possible.
            width, height = raw.size
            try:
                exif_obj = raw.getexif()
                orientation = exif_obj.get(274) if exif_obj else None
                if orientation in (5, 6, 7, 8):
                    width, height = height, width
            except Exception:
                pass

            # 1. Prefer runtime-evaluated A1111/Image Saver parameters first:
            #    they capture the exact single prompt used for this image even
            #    when the workflow uses PromptQueueIterator, wildcards, or replacers.
            if use_parameters and "parameters" in info:
                parameters = info.get("parameters", "")
                if parameters:
                    positive_prompt = parse_positive_from_parameters(parameters)

            # 2. Check EXIF UserComment (JPEG / WebP A1111 parameters) before static graph.
            #    Use Pillow's Image.Exif first because piexif.load() fails on large (>64KB)
            #    WebP EXIF chunks containing embedded ComfyUI workflows.
            if use_parameters and not positive_prompt:
                user_comment = None
                try:
                    if exif_obj:
                        exif_ifd = exif_obj.get_ifd(0x8769)
                        if exif_ifd:
                            user_comment = exif_ifd.get(0x9286)
                        if not user_comment:
                            user_comment = exif_obj.get(0x9286)
                except Exception:
                    user_comment = None

                if not user_comment and "exif" in info and info.get("exif"):
                    try:
                        exif_dict = piexif.load(info.get("exif"))
                        user_comment = exif_dict.get("Exif", {}).get(piexif.ExifIFD.UserComment)
                    except Exception:
                        user_comment = None

                if user_comment:
                    try:
                        if isinstance(user_comment, (bytes, bytearray)):
                            parameters = piexif.helper.UserComment.load(bytes(user_comment))
                        else:
                            parameters = str(user_comment)
                        if isinstance(parameters, bytes):
                            parameters = parameters.decode("utf-8", errors="ignore")
                        positive_prompt = parse_positive_from_parameters(parameters)
                    except Exception:
                        pass

            # 3. Fall back to tracing the ComfyUI API prompt graph (PNG tEXt or WebP EXIF 0x0110).
            if use_graph and not positive_prompt:
                prompt_str = info.get("prompt")
                if not prompt_str and exif_obj:
                    for tag_id in (0x0110, 0x010F, 0x010E):
                        raw_tag = exif_obj.get(tag_id)
                        if isinstance(raw_tag, str) and raw_tag.startswith("prompt:"):
                            prompt_str = raw_tag[len("prompt:"):]
                            break
                if prompt_str:
                    try:
                        prompt_data = json.loads(prompt_str) if isinstance(prompt_str, str) else prompt_str
                        positive_prompt = trace_positive_prompt_from_graph(prompt_data)
                    except Exception:
                        pass
    except Exception as exc:
        print(f"[SaturnNodes] Error extracting metadata: {exc}")
    return positive_prompt, width, height
