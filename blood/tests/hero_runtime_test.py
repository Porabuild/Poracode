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

    def test_desktop_and_browser_ship_the_reviewed_runtime(self):
        root = hero.ROOT.parent / "dist"
        index = (root / "web-blood/index.html").read_text()
        script = index.split('src="')[1].split('"')[0]
        web = (root / "web-blood" / script).parent
        for stage in (root / "desktop-blood", web):
            for name in ("NOTICE", "LICENSE"):
                self.assertEqual((stage / f"BLOODHEROUI-{name}.txt").read_bytes(),
                                 hero.read(build.CACHE, name))
        for filename in ("frost.js", "atlas.js"):
            self.assertEqual((web / filename).read_bytes(),
                             hero.read(build.CACHE, f"gallery/browser/{filename}"))
        for filename in ("host.js", "window.js", "render.js"):
            self.assertEqual((web / filename).read_text(), build.runtime(filename))
        host = (web / "host.js").read_text()
        self.assertNotIn("ui.studio(", host)
        self.assertNotIn("ui.configure(", host)
        self.assertNotIn("BloodInter", host)


if __name__ == "__main__":
    unittest.main()
