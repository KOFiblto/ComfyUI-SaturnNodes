import os
import re
import folder_paths
import comfy.model_management
import comfy.sd
from comfy.utils import load_torch_file
from .lora_loader import (
    get_filtered_loras_mapping,
    increment_lora_usage,
    load_lora_for_models_with_metadata,
    LORA_CATEGORY,
    LORA_OUTPUT_FORMAT_CHOICES
)
from .utils import parse_pretty_name, format_lora_output_name

class TextLoraFinder:
    def __init__(self):
        self.loaded_lora = None

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "model": ("MODEL",),
                "clip": ("CLIP",),
                "folder": ("STRING", {"default": ""}),
                "search_for": ([
                    "Parsed Name",
                    "Filename",
                    "Filename without extension",
                    "Custom Regex"
                ], {"default": "Parsed Name"}),
                "custom_regex": ("STRING", {"default": "", "advanced": True}),
                "search_mode": (["First match (Front)", "Last match (Back)"], {"default": "First match (Front)"}),
                "find_amount": ("INT", {"default": 1, "min": 1, "max": 20, "step": 1}),
                "strength_model": ("FLOAT", {"default": 1.0, "min": -100.0, "max": 100.0, "step": 0.01}),
                "strength_clip": ("FLOAT", {"default": 1.0, "min": -100.0, "max": 100.0, "step": 0.01}),
                "output_format": (LORA_OUTPUT_FORMAT_CHOICES, {"default": "Filename", "advanced": True}),
            },
            "optional": {
                "text": ("STRING", {"forceInput": True}),
            }
        }

    RETURN_TYPES = ("MODEL", "CLIP", "STRING")
    RETURN_NAMES = ("MODEL", "CLIP", "loras")
    FUNCTION = "find_and_load_loras"
    CATEGORY = LORA_CATEGORY
    DESCRIPTION = "Scans input text for LoRA names, automatically loads matched LoRAs into Model/CLIP, and outputs the formatted list."

    def find_and_load_loras(
        self,
        model,
        clip,
        folder="",
        search_for="Parsed Name",
        custom_regex="",
        search_mode="First match (Front)",
        find_amount=1,
        strength_model=1.0,
        strength_clip=1.0,
        output_format="Filename",
        text=None,
        start_from=None,
        prompt=None,
        **kwargs
    ):
        active_mode = search_mode
        if start_from is not None and search_mode == "First match (Front)":
            if start_from == "Back":
                active_mode = "Last match (Back)"
            elif start_from == "Front":
                active_mode = "First match (Front)"

        input_text = text if text is not None else prompt
        text_str = str(input_text) if input_text is not None else ""
        if not text_str:
            return (model, clip, "")

        mapping = get_filtered_loras_mapping(folder, pretty=True)
        if not mapping:
            return (model, clip, "")

        matches = []
        seen_paths = set()

        if search_for == "Custom Regex":
            if custom_regex and custom_regex.strip():
                # Invert the name lookup: build it once instead of scanning the
                # whole LoRA mapping for every regex match in the prompt.
                lookup = {}
                for display_name, sys_path in mapping.items():
                    if display_name in ["[ NONE ]", "[ RANDOM ]"] or not sys_path or sys_path == "[ NONE ]":
                        continue
                    pretty_val = re.sub(r'\s+V\d+(\.\d+)?$', '', parse_pretty_name(sys_path), flags=re.IGNORECASE).strip()
                    fname = os.path.basename(sys_path)
                    fname_noext = os.path.splitext(fname)[0]
                    for key in (pretty_val, fname, fname_noext, display_name):
                        if key:
                            lookup.setdefault(key.lower(), []).append((display_name, sys_path))
                try:
                    pattern = re.compile(custom_regex, re.IGNORECASE)
                    for m in pattern.finditer(text_str):
                        group_val = m.group(1) if (pattern.groups >= 1 and m.group(1) is not None) else m.group(0)
                        matched_text = group_val.strip().lower()
                        for display_name, sys_path in lookup.get(matched_text, []):
                            if sys_path in seen_paths:
                                continue
                            matches.append((m.start(), display_name, sys_path))
                            seen_paths.add(sys_path)
                except Exception as e:
                    print(f"[SaturnNodes] Invalid custom regex pattern '{custom_regex}': {e}")
        else:
            # Build one name lookup and scan the prompt once (combined regex),
            # instead of running one regex scan per installed LoRA.
            lookup = {}
            for display_name, sys_path in mapping.items():
                if display_name in ["[ NONE ]", "[ RANDOM ]"] or not sys_path or sys_path == "[ NONE ]":
                    continue

                if search_for in ["Pretty Name", "Parsed Name"]:
                    target_name = re.sub(r'\s+V\d+(\.\d+)?$', '', parse_pretty_name(sys_path), flags=re.IGNORECASE).strip()
                elif search_for == "Filename":
                    target_name = os.path.basename(sys_path)
                else: # Filename without extension
                    target_name = os.path.splitext(os.path.basename(sys_path))[0]

                if not target_name:
                    continue
                lookup.setdefault(target_name.lower(), []).append((display_name, sys_path))

            if lookup:
                # Longest-first so "Style XL" wins over "Style" at the same position.
                ordered_names = sorted(lookup.keys(), key=len, reverse=True)
                combined_pattern = r'(?<!\w)(?:' + "|".join(re.escape(n) for n in ordered_names) + r')(?!\w)'
                try:
                    combined_regex = re.compile(combined_pattern, flags=re.IGNORECASE)
                    for m in combined_regex.finditer(text_str):
                        for display_name, sys_path in lookup.get(m.group(0).lower(), []):
                            if sys_path in seen_paths:
                                continue
                            matches.append((m.start(), display_name, sys_path))
                            seen_paths.add(sys_path)
                except re.error:
                    # Extremely large catalogs can exceed the regex compiler's
                    # limits; fall back to the original per-name scan.
                    for target_name, entries in lookup.items():
                        pattern = r'(?<!\w)' + re.escape(target_name) + r'(?!\w)'
                        for m in re.finditer(pattern, text_str, flags=re.IGNORECASE):
                            for display_name, sys_path in entries:
                                if sys_path in seen_paths:
                                    continue
                                matches.append((m.start(), display_name, sys_path))
                                seen_paths.add(sys_path)

        if not matches:
            return (model, clip, "")

        matches.sort(key=lambda x: x[0])

        num_to_take = max(1, int(find_amount))
        if active_mode in ["Back", "Last match (Back)"]:
            selected_matches = matches[-num_to_take:]
        else:
            selected_matches = matches[:num_to_take]

        current_model = model
        current_clip = clip
        formatted_names = []

        for start_idx, disp_name, sys_path in selected_matches:
            comfy.model_management.throw_exception_if_processing_interrupted()
            lora_path = folder_paths.get_full_path("loras", sys_path)
            if not lora_path or not os.path.exists(lora_path):
                continue

            if strength_model != 0 or strength_clip != 0:
                try:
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
                    increment_lora_usage(sys_path)
                except Exception as e:
                    print(f"[SaturnNodes] Error loading LoRA '{sys_path}': {e}")
                    continue
            else:
                increment_lora_usage(sys_path)

            out_name = format_lora_output_name(sys_path, disp_name, output_format=output_format, custom_regex=custom_regex)
            if out_name:
                formatted_names.append(out_name)

        return (current_model, current_clip, ", ".join(formatted_names))

