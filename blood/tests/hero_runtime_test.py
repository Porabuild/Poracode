"""Check the code and asset boundary for the pinned BloodHeroUI runtime."""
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
                       lock.replace('name: "hero.scene"', 'name: "different"')):
            with patch.object(Path, "read_text", return_value=broken), self.assertRaises(ValueError):
                hero.revision()

    def test_changed_python_is_rejected_before_it_can_run(self):
        with patch.object(hero, "read", return_value=b"raise AssertionError()"):
            with self.assertRaisesRegex(ValueError, "Wasm adapter changed"):
                hero.adapter(Path("untrusted"))

    def test_untrusted_triangle_adapter_is_rejected_before_it_can_run(self):
        main = hero.read(build.CACHE, "scripts/build_wasm.py")
        with patch.object(hero, "read", side_effect=[main, b"raise AssertionError()"]):
            with self.assertRaisesRegex(ValueError, "triangle adapter changed"):
                hero.adapter(Path("malformed-triangles"))

    def test_frame_uses_the_matching_hero_adapter_exactly_once(self):
        hero.verify_frame(build.CACHE)
        frame = hero.FRAME_PATH.read_text()
        self.assertEqual(frame.count(".win.step("), 1)
        self.assertIn("s.model.metrics)", frame)
        self.assertIn("bloodhero_interaction", frame)
        self.assertIn("s.last_header", frame)
        self.assertIn("s.has_frame && !s.dirty", frame)
        with self.assertRaisesRegex(ValueError, "Review BloodHeroUI"):
            hero.frame_source(b"unexpected change")

    def test_only_split_frost_uses_premultiplied_display_ink(self):
        shader = build.web_shader()
        render = build.runtime("render.js")
        self.assertIn("split_frost: u32", shader)
        self.assertEqual(shader.count("u.split_frost != 0u"), 1)
        self.assertIn("(q.flags & 20u) == 20u", shader)
        self.assertIn("quad_col.a * clip_cov", shader)
        self.assertIn("txb_srgb_decode(p.r)", shader)
        self.assertEqual(render.count("device.queue.writeBuffer(uniforms, 0, uniformBuf)"), 1)
        self.assertEqual(render.count("passApi.publishFrame("), 1)
        self.assertIn("passApi.publishFrame(split && showShapes && part.localFrost?.length)", render)
        self.assertEqual(render.count("STRIDE.uniforms + 16"), 2)
        self.assertIn("const frostPunchPipeline = await device.createRenderPipelineAsync(", render)
        self.assertIn("entryPoint: 'vibrancy_fs'", render)
        self.assertIn("ovLayer.qPunch = split && showShapes ? frostPunchSlots : null", render)
        self.assertIn("ctx.globalCompositeOperation = 'destination-out'", render)
        with self.assertRaisesRegex(ValueError, "ABI changed"):
            hero.web_frost_shader("unrecognized shader", build.replace)

    def test_desktop_and_browser_ship_the_reviewed_runtime(self):
        root = hero.ROOT.parent / "dist"
        index = (root / "web-blood/index.html").read_text()
        script = index.split('src="')[1].split('"')[0]
        web = (root / "web-blood" / script).parent
        for stage in (root / "desktop-blood", web):
            for name in ("NOTICE", "LICENSE"):
                self.assertEqual((stage / f"BLOODHEROUI-{name}.txt").read_bytes(),
                                 hero.read(build.CACHE, name))
        for filename in ("frost.js", "atlas.js", "triangles.js"):
            self.assertEqual((web / filename).read_bytes(),
                             hero.read(build.CACHE, f"gallery/browser/{filename}"))
        for filename in ("host.js", "window.js", "render.js"):
            self.assertEqual((web / filename).read_text(), build.runtime(filename))
        host = (web / "host.js").read_text()
        window = (web / "window.js").read_text()
        self.assertIn("compileSurfaceModule(",host)
        self.assertIn("updateCursor(frame)",host)
        self.assertIn("frameSeq === lastFrameSeq && e.memory.buffer === lastMemBuf",window)
        self.assertIn("e.bloodhero_interaction(",window)
        self.assertNotIn("paintTile(",host)
        self.assertNotIn("bloodhero_studio",window)
        self.assertNotIn("bloodhero_configure",window)
        self.assertNotIn("ui.studio(", host)
        self.assertNotIn("ui.configure(", host)
        self.assertNotIn("BloodInter", host)
        self.assertNotIn("captureBatch", host)
        self.assertNotIn("openWindow(bytes, CAP_W", host)
        self.assertNotIn("CAP_SIZES",host)
        self.assertNotIn("captureSizeFor",host)
        self.assertNotIn("capCanvas",host)
        self.assertNotIn("create2d", host)
        self.assertEqual((web / "ui.wgsl").read_text(), build.web_shader())
        render = (web / "render.js").read_text()
        self.assertIn("paintTriangles", render)
        self.assertIn("tri_vs", render)
        self.assertIn("paintFieldInk(frame)", host)
        self.assertIn("const mods = e.altKey ? 4 : 0", host)
        self.assertIn("trimCap: (rawAlign & 4)", render)
        self.assertIn("paintParagraph(ink, r, tx, by, scale)", render)
        self.assertNotIn("ink.textBaseline = 'middle'", render)
        self.assertIn("pol: (rawAlign & 16)", render)
        self.assertIn("ink.textBaseline = 'alphabetic'", render)


if __name__ == "__main__":
    unittest.main()
