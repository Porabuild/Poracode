"""Integration check for an explicitly selected staged Blood backend."""
import hashlib
import json
import platform
import os
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import desktop


class DesktopHelpers(unittest.TestCase):
    def test_blood_selection(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(os.environ.get("PORACODE_HELPER_BACKEND"), "blood")
            desktop.stage_helpers(Path(tmp))
            root = Path(tmp) / "libexec/resources/blood-helpers"
            system = "linux" if sys.platform.startswith("linux") else sys.platform
            arch = "arm64" if platform.machine().lower() in ("arm64", "aarch64") else "x64"
            target = f"{system}-{arch}"
            for name in ("hostd", "credstore", "execd"):
                suffix = ".exe" if os.name == "nt" else ""
                staged = Path(tmp) / "libexec" / ("poracode-" + name + suffix)
                if name == "execd":
                    entry = json.loads((root / name / "manifest.json").read_text())["targets"][target]
                    expected = entry["sha256"]
                else:
                    folder = "darwin-universal" if system == "darwin" else target
                    expected = hashlib.sha256((root / name / folder / staged.name).read_bytes()).hexdigest()
                self.assertEqual(hashlib.sha256(staged.read_bytes()).hexdigest(), expected)


if __name__ == "__main__":
    unittest.main()
