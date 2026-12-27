"""Exercise the platform font inventory without retaining local family names."""
from ctypes import CDLL, POINTER, c_size_t, c_uint8, c_uint32
from pathlib import Path
import os
import subprocess
import sys
import tempfile
import unittest


class FontInventoryTest(unittest.TestCase):
    def test_device_only_family_names_are_bounded(self):
        root = Path(__file__).resolve().parents[2]
        source = root / "blood/packages/shell_desktop/font_inventory.c"
        scratch = root / "tmp" / "blood"
        scratch.mkdir(exist_ok=True, parents=True)
        with tempfile.TemporaryDirectory(dir=scratch) as work:
            if sys.platform == "darwin":
                suffix = ".dylib"
                flags = ["-dynamiclib", "-framework", "CoreText", "-framework", "CoreFoundation"]
            elif sys.platform == "win32":
                suffix = ".dll"
                flags = ["-shared", "-Wl,--export-all-symbols", "-lgdi32", "-luser32"]
            else:
                suffix = ".so"
                flags = ["-shared", "-fPIC", "-ldl"]
            output = Path(work) / ("inventory" + suffix)
            subprocess.run(
                [os.environ.get("CC", "cc"), "-std=c17", "-Wall", "-Wextra", "-Werror",
                 str(source), *flags, "-o", str(output)], check=True,
            )
            lib = CDLL(str(output))
            try:
                read = lib.pc_font_families
                read.argtypes = [POINTER(c_uint8), c_size_t]
                read.restype = c_uint32
                bad = 0xFFFFFFFF
                sentinel = (c_uint8 * 2)(0x15, 0x45)
                self.assertEqual(read(None, 1), bad)
                self.assertEqual(read(sentinel, 0), bad)
                self.assertEqual(read(sentinel, 1), bad)
                self.assertEqual(list(sentinel), [0x15, 0x45])
                capacity = 1048576
                output_bytes = (c_uint8 * (capacity + 1))()
                output_bytes[-1] = 0x45
                size = read(output_bytes, capacity)
                self.assertLessEqual(size, capacity)
                self.assertGreater(size, 1)
                self.assertEqual(output_bytes[-1], 0x45)
                self.assertEqual(output_bytes[size - 1], 0)
                entries = bytes(output_bytes[:size - 1]).split(b"\0")
                self.assertTrue(all(0 < len(value) <= 1024 for value in entries))
                self.assertTrue(all(value.decode("utf8").strip() for value in entries))
                self.assertFalse(any(value.startswith((b"/", b"file:", b"http:")) for value in entries))
                output_bytes[size - 1] = 0x45
                self.assertEqual(read(output_bytes, size - 1), bad)
                self.assertEqual(output_bytes[size - 1], 0x45)
            finally:
                if sys.platform == "win32":
                    import _ctypes
                    _ctypes.FreeLibrary(lib._handle)


if __name__ == "__main__":
    unittest.main()
