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


if __name__ == "__main__":
    unittest.main()
