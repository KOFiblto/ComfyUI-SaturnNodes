import os
import sys
import json
import tempfile
import unittest
from PIL import Image
from PIL.PngImagePlugin import PngInfo

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import test_helper  # noqa: F401
from nodes.prompt_metadata import (
    extract_metadata_from_image,
    parse_positive_from_parameters,
    trace_positive_prompt_from_graph,
)


class TestPromptMetadata(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.mkdtemp(prefix="saturn_prompt_meta_")

    def tearDown(self):
        import shutil
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def test_parse_positive_from_parameters(self):
        self.assertEqual(
            parse_positive_from_parameters(b"A cat\r\nNegative prompt: dog\r\nSteps: 20"),
            "A cat",
        )
        self.assertEqual(parse_positive_from_parameters("Line one\nSteps: 10"), "Line one")
        self.assertEqual(parse_positive_from_parameters(None), "")

    def test_trace_positive_prompt_ignores_negative_and_iterator(self):
        graph = {
            "1": {"class_type": "PromptQueueIterator", "inputs": {"text": "huge batch\nline2\nline3"}},
            "2": {"class_type": "CLIPTextEncode", "inputs": {"text": ["1", 0]}},
            "3": {"class_type": "CLIPTextEncode", "inputs": {"text": "good prompt"}},
            "4": {"class_type": "CLIPTextEncode", "inputs": {"text": "bad prompt"}},
            "5": {"class_type": "KSampler", "inputs": {"positive": ["3", 0], "negative": ["4", 0]}},
        }
        self.assertEqual(trace_positive_prompt_from_graph(graph), "good prompt")

    def test_extract_metadata_from_png_and_exif_orientation(self):
        png_path = os.path.join(self.temp_dir, "sample.png")
        meta = PngInfo()
        meta.add_text("parameters", "sunny beach\nNegative prompt: rain\nSteps: 20")
        Image.new("RGB", (64, 32), color=(10, 20, 30)).save(png_path, pnginfo=meta)

        prompt, w, h = extract_metadata_from_image(png_path)
        self.assertEqual(prompt, "sunny beach")
        self.assertEqual((w, h), (64, 32))

        jpg_path = os.path.join(self.temp_dir, "rotated.jpg")
        img = Image.new("RGB", (80, 40), color=(50, 60, 70))
        exif = img.getexif()
        exif[274] = 6  # Rotate 90 CW -> displayed dimensions swap to (40, 80)
        img.save(jpg_path, exif=exif)
        _, rw, rh = extract_metadata_from_image(jpg_path)
        self.assertEqual((rw, rh), (40, 80))

        # Missing file returns clean empty tuple
        self.assertEqual(extract_metadata_from_image(os.path.join(self.temp_dir, "missing.png")), ("", 0, 0))

    def test_parameters_takes_priority_over_batch_graph_and_iterator_does_not_traverse_prompt_counter(self):
        graph = {
            "1": {"class_type": "PromptCounter", "inputs": {"text": "1) First prompt\n\n2) Second prompt\n\n3) Third prompt"}},
            "2": {"class_type": "PromptQueueIterator", "inputs": {"prompt": ["1", 0]}},
            "3": {"class_type": "MultiTextReplacer", "inputs": {"text": ["2", 0], "find": "%char%", "replace": "Alice"}},
            "4": {"class_type": "CLIPTextEncode", "inputs": {"text": ["3", 0]}},
            "5": {"class_type": "KSampler", "inputs": {"positive": ["4", 0]}},
        }
        # Graph tracing alone must stop at PromptQueueIterator and NOT leak PromptCounter's batch list.
        self.assertEqual(trace_positive_prompt_from_graph(graph), "")

        # When both parameters and prompt graph exist, runtime parameters wins!
        png_path = os.path.join(self.temp_dir, "batch_output.png")
        meta = PngInfo()
        meta.add_text("prompt", json.dumps(graph))
        meta.add_text("parameters", "2) Second prompt\nNegative prompt: \nSteps: 8, Sampler: Euler")
        Image.new("RGB", (64, 64), color=(10, 20, 30)).save(png_path, pnginfo=meta)

        prompt, w, h = extract_metadata_from_image(png_path)
        self.assertEqual(prompt, "2) Second prompt")
        self.assertEqual((w, h), (64, 64))

    def test_metadata_source_flags_control_parameters_and_graph(self):
        from unittest.mock import patch
        graph = {
            "1": {"class_type": "CLIPTextEncode", "inputs": {"text": "from graph"}},
            "2": {"class_type": "KSampler", "inputs": {"positive": ["1", 0]}},
        }
        png_path = os.path.join(self.temp_dir, "both_sources.png")
        meta = PngInfo()
        meta.add_text("prompt", json.dumps(graph))
        meta.add_text("parameters", "from parameters\nNegative prompt: \nSteps: 8")
        Image.new("RGB", (64, 64), color=(10, 20, 30)).save(png_path, pnginfo=meta)

        # Both enabled -> parameters takes priority
        self.assertEqual(extract_metadata_from_image(png_path, check_parameters=True, check_graph=True)[0], "from parameters")
        # Parameters disabled, graph enabled -> uses graph
        self.assertEqual(extract_metadata_from_image(png_path, check_parameters=False, check_graph=True)[0], "from graph")
        # Parameters enabled, graph disabled -> uses parameters
        self.assertEqual(extract_metadata_from_image(png_path, check_parameters=True, check_graph=False)[0], "from parameters")
        # Both disabled -> returns empty prompt
        self.assertEqual(extract_metadata_from_image(png_path, check_parameters=False, check_graph=False)[0], "")

        # Env settings honored when kwargs omitted
        def fake_env(key, default=None):
            if key == "COPY_PROMPT_CHECK_PARAMETERS":
                return "false"
            if key == "COPY_PROMPT_CHECK_GRAPH":
                return "true"
            return default

        with patch("nodes.prompt_metadata.get_env_setting", side_effect=fake_env):
            self.assertEqual(extract_metadata_from_image(png_path)[0], "from graph")

    def test_large_webp_exif_over_64kb_extracts_parameters_and_graph(self):
        webp_path = os.path.join(self.temp_dir, "large_workflow.webp")
        graph = {
            "1": {"class_type": "CLIPTextEncode", "inputs": {"text": "webp graph prompt"}},
            "2": {"class_type": "KSampler", "inputs": {"positive": ["1", 0]}},
        }
        # >80KB workflow string forces ExifIFD offset past 65535 (where piexif.load fails)
        huge_workflow = "workflow:" + json.dumps({"padding": "x" * 80000})
        exif = Image.Exif()
        exif[0x010F] = huge_workflow
        exif[0x0110] = "prompt:" + json.dumps(graph)
        exif.get_ifd(0x8769)[0x9286] = b"UNICODE\x00" + "webp runtime prompt\nSteps: 8".encode("utf-16be")
        Image.new("RGB", (64, 48), color=(10, 20, 30)).save(
            webp_path, format="WEBP", lossless=True, exif=exif.tobytes()
        )

        # Parameters priority via Pillow ExifIFD
        prompt, w, h = extract_metadata_from_image(webp_path, check_parameters=True, check_graph=True)
        self.assertEqual(prompt, "webp runtime prompt")
        self.assertEqual((w, h), (64, 48))

        # Graph fallback via Pillow EXIF 0x0110 ("prompt:...")
        prompt_g, _, _ = extract_metadata_from_image(webp_path, check_parameters=False, check_graph=True)
        self.assertEqual(prompt_g, "webp graph prompt")


if __name__ == "__main__":
    unittest.main()
