"""Check the code and asset boundary for the pinned PoraUI runtime."""
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import build
import hero_runtime as hero


class RuntimeTest(unittest.TestCase):
    def test_partial_or_mixed_pins_are_rejected(self):
        lock = (hero.ROOT / "package.lock").read_text()
        current = hero.revision()
        self.assertEqual(lock.count(current), 5)
        for broken in (lock.replace(current, "0" * 40, 1),
                       lock.replace('name: "poraui.scene"', 'name: "different"')):
            with patch.object(Path, "read_text", return_value=broken), self.assertRaises(ValueError):
                hero.revision()

    def test_changed_python_is_rejected_before_it_can_run(self):
        triangles = hero.read(build.CACHE, "bindings/blood/scripts/wasm_triangles.py")
        render_raw = hero.read(build.CACHE, "bindings/blood/scripts/wasm_render.py")
        with patch.object(hero, "read", return_value=b"raise AssertionError()"):
            with self.assertRaisesRegex(ValueError, "triangle adapter changed"):
                hero.adapter(Path("untrusted-triangles"))
        with patch.object(hero, "read", side_effect=[triangles, b"raise AssertionError()"]):
            with self.assertRaisesRegex(ValueError, "render adapter changed"):
                hero.adapter(Path("untrusted-render"))
        with patch.object(hero, "read", side_effect=[triangles, render_raw, b"raise AssertionError()"]):
            with self.assertRaisesRegex(ValueError, "Wasm runtime changed"):
                hero.adapter(Path("untrusted-runtime"))

    def test_frame_uses_the_matching_hero_adapter_exactly_once(self):
        hero.verify_frame(build.CACHE)
        frame = hero.FRAME_PATH.read_text()
        self.assertEqual(frame.count(".win.step("), 1)
        self.assertIn("s.model.metrics)", frame)
        self.assertIn("poraui_interaction", frame)
        self.assertIn("s.last_header", frame)
        self.assertIn("s.has_frame && !s.dirty", frame)
        with self.assertRaisesRegex(ValueError, "Review PoraUI"):
            hero.frame_source(b"unexpected change")

    def test_reusable_v040_runtime_contract_and_frost_punch(self):
        shader = build.web_shader()
        render = build.runtime("render.js")
        window = build.runtime("window.js")
        host = build.runtime("host.js")
        self.assertNotIn("split_frost", shader)
        self.assertIn("presentPipeline", render)
        self.assertIn("const linearFormat = presentFormat + '-srgb'", render)
        self.assertIn("const frostPunchPipeline = await device.createRenderPipelineAsync(", render)
        self.assertIn("entryPoint: 'vibrancy_fs'", render)
        self.assertIn("format: linearFormat, blend: { color: punch, alpha: punch }", render)
        self.assertIn("ovLayer.qPunch = split && !fullFrost && showShapes ? frostPunchSlots : null", render)
        self.assertIn("ctx.globalCompositeOperation = 'destination-out'", render)
        self.assertIn("import { makeTextAtlas, paintLines, withFonts } from './atlas.js'", render)
        self.assertIn("import { frostOpacity, makeFrost, syncLocalFrost } from './frost.js'", render)
        self.assertNotIn("./local-frost.js", render)
        self.assertNotIn("./text.js", render)
        self.assertIn("paintLines(ink, r, tx, by, scale)", render)
        self.assertIn("r.cssFont ||", render)
        self.assertIn("letterSpacing:", render)
        self.assertIn("tabularDigits:", render)
        self.assertIn("trimCap: (rawAlign & 4)", render)
        self.assertIn("pol: (rawAlign & 16)", render)
        self.assertIn("ink.textBaseline = 'alphabetic'", render)
        self.assertNotIn("ink.textBaseline = 'middle'", render)
        self.assertIn("callExport(() => v(...args))", window)
        self.assertIn("bridge(portExports,", window)
        self.assertIn("editMenuPort(portExports,", window)
        self.assertIn("frameSeq === lastFrameSeq && e.memory.buffer === lastMemBuf", window)
        self.assertIn("callExport(() => e.poraui_interaction(", window)
        self.assertNotIn("poraui_studio", window)
        self.assertNotIn("poraui_configure", window)
        self.assertIn("displayScrim: true, resolveFont, fontGeneration", host)
        self.assertIn("compileSurfaceModule(", host)
        self.assertIn("updateCursor(frame)", host)
        self.assertIn("paintFieldInk(frame)", host)
        self.assertIn("const mods = e.altKey ? 4 : 0", host)
        self.assertNotIn("paintTile(", host)
        self.assertNotIn("ui.studio(", host)
        self.assertNotIn("ui.configure(", host)
        self.assertNotIn("BloodInter", host)
        self.assertNotIn("captureBatch", host)
        self.assertNotIn("openWindow(bytes, CAP_W", host)
        self.assertNotIn("CAP_SIZES", host)
        self.assertNotIn("captureSizeFor", host)
        self.assertNotIn("capCanvas", host)
        self.assertNotIn("create2d", host)

    def test_desktop_and_browser_ship_the_reviewed_runtime(self):
        root = hero.ROOT.parent / "dist"
        index = (root / "web-blood/index.html").read_text()
        script = index.split('src="')[1].split('"')[0]
        web = (root / "web-blood" / script).parent
        for stage in (root / "desktop-blood", web):
            for name in ("NOTICE", "LICENSE"):
                self.assertEqual((stage / f"PORAUI-{name}.txt").read_bytes(),
                                 hero.read(build.CACHE, name))
        for filename in ("frost.js", "atlas.js", "triangles.js"):
            self.assertEqual((web / filename).read_bytes(),
                             hero.read(build.CACHE, f"bindings/blood/gallery/browser/{filename}"))
        for filename in ("host.js", "window.js", "render.js"):
            self.assertEqual((web / filename).read_text(), build.runtime(filename))
        self.assertEqual((web / "ui.wgsl").read_text(), build.web_shader())


if __name__ == "__main__":
    unittest.main()
