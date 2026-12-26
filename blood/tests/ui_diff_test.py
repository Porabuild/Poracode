"""Run with uv run --no-project --with pillow python blood/tests/ui_diff_test.py."""
import json
from pathlib import Path
import random
import sys
import tempfile
import unittest

from PIL import Image, ImageChops, ImageDraw, ImageFilter

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import ui_diff as diff


class DiffTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.ref = Image.new("RGB", (380, 160))
        self.after = self.ref.copy()

    def test_artifacts_match_raw_pixels_and_order(self):
        a, b = ImageDraw.Draw(self.ref), ImageDraw.Draw(self.after)
        a.rectangle((20, 32, 29, 41), fill="red")
        b.rectangle((90, 32, 119, 41), fill="green")
        a.rectangle((160, 32, 209, 41), fill="white")
        b.rectangle((160, 35, 209, 44), fill="white")
        a.rectangle((280, 10, 290, 10), fill="white")
        a.rectangle((300, 70, 315, 80), fill=(8, 8, 8))
        result = diff.compare(self.ref, self.after, self.root)
        self.assertEqual(json.loads((self.root / "summary.json").read_text()), json.loads(json.dumps(result)))
        self.assertEqual(result["changed_px"], 711)
        missing, extra, changed = result["boxes"]
        self.assertEqual([x["kind"] for x in result["boxes"]], list(diff.COLORS))
        self.assertEqual((missing["ref_px"], missing["after_px"]), (100, 0))
        self.assertEqual((extra["ref_px"], extra["after_px"]), (0, 300))
        self.assertEqual(changed["box"], (160, 32, 210, 45))
        self.assertEqual(changed["dy"], 3)
        self.assertEqual(changed["iou"], round(7/13, 4))
        self.assertEqual(changed["fg_mae"], round(255*6/13, 3))
        with Image.open(self.root / "boxes.png") as sheet:
            self.assertEqual(sheet.size, (760, 212))
            self.assertEqual(sheet.getpixel((20, 84)), (255, 64, 86))
            self.assertEqual(sheet.getpixel((470, 84)), (255, 157, 38))
        with Image.open(self.root / "crops.png") as crops:
            # First missing rectangle after the 16px pad, in the third column.
            self.assertEqual(crops.getpixel((2*238+77+32, 84+32)), (255, 0, 0))

    def test_edge_clipping_and_two_dimensional_dilation(self):
        rng = random.Random(199)
        m = Image.new("L", (170, 90))
        for _ in range(33):
            m.putpixel((rng.randrange(m.width), rng.randrange(m.height)), 255)
        exact = m.filter(ImageFilter.MaxFilter(17))
        self.assertIsNone(ImageChops.difference(exact, diff.dilate(m)).getbbox())
        b = Image.new("L", (128, 40))
        brush = ImageDraw.Draw(b)
        for x in (0, 20, 41, 124):
            brush.rectangle((x, 1, x+3, 5), fill=255)
        self.assertEqual(list(diff.components(b)), [
            ((0, 1, 24, 6), 40), ((41, 1, 45, 6), 20), ((124, 1, 128, 6), 20)
        ])

    def test_coordinates_and_trends_use_one_unchanged_reference(self):
        tree = self.root / "tree.json"
        tree.write_text(json.dumps([dict(role="button", label="Save", x=75, y=10, w=15, h=20)]))
        ImageDraw.Draw(self.ref).rectangle((152, 25, 166, 42), fill="red")
        initial = diff.compare(self.ref, self.after, self.root, tree, tree, scale=2)
        self.assertEqual(initial["boxes"][0]["controls"], ["Save"])
        prior = self.root / "summary.json"
        fixed = diff.compare(self.ref, self.ref, self.root, tree, tree, scale=2, previous=prior)
        self.assertEqual(fixed["delta"]["pixels"], -270)
        self.assertEqual(fixed["delta"]["MISSING"], -1)
        self.assertEqual(diff.compare(self.after, self.after, self.root, previous=prior)["delta"],
                         {"comparable": False})

    def test_trees_are_multisets_and_visible_text_is_separate_from_accessible_names(self):
        def row(label, text="", x=0):
            return dict(role="button", label=label, text=text, x=x, y=0, w=24, h=24)
        before = [row("Pin", "one"), row("Pin", "two", 70), row("Send"), row("Copy"), row("Copy", x=75)]
        after = [row("Pin", "two"), row("Pin", "three", 50), row("Remove"), row("Copy", x=70)]
        ref, test = self.root / "ref.json", self.root / "after.json"
        ref.write_text(json.dumps(before))
        test.write_text(json.dumps({"controls": after}))
        result = diff.compare(self.ref, self.after, self.root, ref, test)
        self.assertEqual(result["boxes"], [])
        self.assertEqual(result["controls"], [
            dict(kind="TEXT_MISMATCH", ref=before[0], after=after[1]),
            dict(kind="MISSING_CONTROL", ref=before[2]),
            dict(kind="MISSING_CONTROL", ref=before[3]),
            dict(kind="EXTRA_CONTROL", after=after[2]),
        ])
        with self.assertRaises(ValueError):
            diff.compare(self.ref, self.after, self.root, ref)
        with self.assertRaises(ValueError):
            diff.compare(self.ref, self.after.crop((0, 0, 2, 2)), self.root)


if __name__ == "__main__":
    unittest.main()
