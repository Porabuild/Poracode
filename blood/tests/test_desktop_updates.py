"""Run with python3 blood/tests/test_desktop_updates.py on a native build host."""
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]


class DesktopUpdates(unittest.TestCase):
    @unittest.skipIf(os.name == "nt", "Unix compiler wrapper")
    def test_openssl_compile_flags(self):
        with tempfile.TemporaryDirectory(prefix="poracode-cc-") as tmp:
            env = dict(os.environ, PORACODE_CLANG="/bin/echo", OPENSSL3_ROOT=tmp)
            flags = subprocess.check_output(
                [ROOT / "scripts/blood-cc", "-c", "shell_desktop/update_files.c"],
                env=env, text=True)
            self.assertIn(f"-I{tmp}/include", flags.split())

    @unittest.skipUnless(sys.platform == "darwin", "Requires macOS Security.framework")
    def test_macos_archives_and_relaunch(self):
        with tempfile.TemporaryDirectory(prefix="poracode-bundles-") as tmp:
            root = Path(tmp).resolve()
            executable = root / "test"
            subprocess.run(["clang", "-Wall", "-Wextra", "-Werror",
                            ROOT / "tests/update-macos.c", "-larchive", "-framework",
                            "Security", "-framework", "CoreFoundation", "-o", executable], check=True)
            installed = root / "old/Fixture.app"
            replacement = root / "new/Fixture.app"

            def run(archive, outcome):
                subprocess.run([executable, installed, archive, outcome], check=True)
                expected = "new" if outcome == "success" else "old"
                self.assertEqual((installed / "Contents/Resources/version").read_text(), expected)
                self.assertFalse(list(installed.parent.glob("poracode-update-*")))

            for bundle in (installed, replacement):
                contents = bundle / "Contents"
                (contents / "MacOS").mkdir(parents=True)
                (contents / "Resources").mkdir()
                shutil.copy("/usr/bin/true", contents / "MacOS/Fixture")
                (contents / "Resources/version").write_text(bundle.parent.name)
                (contents / "Info.plist").write_text(
                    '<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Fixture</string>'
                    '<key>CFBundlePackageType</key><string>APPL</string><key>CFBundleIdentifier</key>'
                    '<string>com.poracode.fixture</string></dict></plist>')
                helper = contents / "Helpers/Inner.app/Contents"
                (helper / "MacOS").mkdir(parents=True)
                (helper / "Resources").mkdir()
                shutil.copy(contents / "Info.plist", helper / "Info.plist")
                shutil.copy("/usr/bin/true", helper / "MacOS/Fixture")
                (helper / "Resources/nested").write_text("inner")
                subprocess.run(["codesign", "--force", "--sign", "-", helper.parent], check=True)
                subprocess.run(["codesign", "--force", "--sign", "-", "-r",
                                '=designated => identifier "com.poracode.fixture"', bundle], check=True)

            valid = root / "valid.zip"
            with zipfile.ZipFile(valid, "w") as archive:
                for file in replacement.rglob("*"):
                    archive.write(file, file.relative_to(replacement.parent))
            for bad in ("traversal", "symlink", "roots", "tamper", "nested"):
                path = root / (bad + ".zip")
                with zipfile.ZipFile(valid) as source, zipfile.ZipFile(path, "w") as out:
                    for entry in source.infolist():
                        data = source.read(entry)
                        if bad == "tamper" and entry.filename.endswith("/version"):
                            data = b"changed"
                        if bad == "nested" and entry.filename.endswith("/nested"):
                            data = b"changed helper"
                        out.writestr(entry, data)
                    if bad == "traversal":
                        out.writestr("Fixture.app/../escape", b"bad")
                    if bad == "symlink":
                        link = zipfile.ZipInfo("Fixture.app/Contents/link")
                        link.external_attr = (stat.S_IFLNK | 0o777) << 16
                        out.writestr(link, b"../../../outside")
                    if bad == "roots":
                        out.writestr("Second.app/file", b"bad")
                run(path, "tamper" if bad in ("tamper", "nested") else "reject")
            with tarfile.open(root / "link.tar", "w") as out:
                entry = tarfile.TarInfo("Fixture.app/link")
                entry.type = tarfile.LNKTYPE
                entry.linkname = "Fixture.app/Contents/MacOS/Fixture"
                out.addfile(entry)
            run(root / "link.tar", "hardlink")
            run(valid, "rollback")
            run(valid, "success")


if __name__ == "__main__":
    unittest.main()
