"""Negative checks for dependency staging and static Linux qualification."""
from __future__ import annotations

import os
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import curl_deps
from lab import TMP
from libraries import stage_files, unique_file
from linux_release import linkage


class PackagingTests(unittest.TestCase):
    def setUp(self):
        TMP.mkdir(exist_ok=True)
        scratch = tempfile.TemporaryDirectory(dir=TMP)
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        (self.root / "probe").mkdir()
        self.target = self.root / "probe/vendor"
        self.header = self.root / "header.h"
        self.header.write_bytes(b"first")

    def test_conflicting_archives_need_an_explicit_prefix(self):
        second = self.root / "other.a"
        second.write_bytes(self.header.read_bytes())
        self.assertIn(unique_file([second, self.header], "library"), (second, self.header))
        second.write_bytes(b"different")
        with self.assertRaisesRegex(AssertionError, "conflicting"):
            unique_file([second, self.header], "library")

    def test_managed_snapshot_refreshes_headers_and_removes_obsolete_files(self):
        files = {"include/first.h": self.header}
        stage_files("probe", {**files, "include/obsolete.h": self.header}, self.root)
        self.header.write_bytes(b"changed")
        stage_files("probe", files, self.root)
        self.assertEqual((self.target / "include/first.h").read_bytes(), self.header.read_bytes())
        self.assertFalse((self.target / "include/obsolete.h").exists())

    def test_unmanaged_directory_survives(self):
        self.target.mkdir()
        (self.target / "other").write_bytes(b"keep")
        with self.assertRaisesRegex(AssertionError, "unmanaged"):
            stage_files("probe", {"include/first.h": self.header}, self.root)
        self.assertEqual((self.target / "other").read_bytes(), b"keep")

    def test_windows_curl_rejects_mismatched_or_ldap_archives_before_install(self):
        include, lib = self.root / "include/curl", self.root / "lib"
        include.mkdir(parents=True)
        lib.mkdir()
        (include / "curl.h").touch()
        (include / "curlver.h").write_text(f'#define LIBCURL_VERSION "{curl_deps.VERSION}"')
        with patch.dict(os.environ, CURL_PREFIX=str(self.root)), patch.object(curl_deps, "WINDOWS", True), \
                patch.object(curl_deps, "stage_files") as install:
            for body in (b"Schannel wrong-version", curl_deps.VERSION.encode() + b" another-backend",
                         curl_deps.VERSION.encode() + b" Schannel __imp_ldap_init"):
                (lib / "libcurl.lib").write_bytes(b"!<arch>\n" + body)
                with self.assertRaises(AssertionError):
                    curl_deps.prepare()
            install.assert_not_called()

    def test_elf_inspection_does_not_infer_linkage_from_the_filename(self):
        artifact = self.root / "static-arm64"
        for cpu, arch in [(62, "x64"), (183, "arm64")]:
            for kind in (0, 2, 3):
                image = bytearray(64 + 2 * 56)
                image[:6] = b"\x7fELF\x02\x01"
                struct.pack_into("<H", image, 18, cpu)
                struct.pack_into("<Q", image, 32, 64)
                struct.pack_into("<HH", image, 54, 56, 2)
                struct.pack_into("<I", image, 64, 1)
                struct.pack_into("<I", image, 120, kind)
                artifact.write_bytes(image)
                self.assertEqual(linkage(artifact), {"arch": arch, "static": kind == 0})
                artifact.write_bytes(image[:-1])
                with self.assertRaisesRegex(AssertionError, "short ELF"):
                    linkage(artifact)


if __name__ == "__main__":
    unittest.main()
