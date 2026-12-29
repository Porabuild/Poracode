#!/usr/bin/env python3
"""Compile and run the notification adapter tests. They post no notification."""
from pathlib import Path
import os
import subprocess
import sys
import tempfile
import unittest

TESTS = Path(__file__).resolve().parent
FLAGS = ["-std=gnu11", "-Wall", "-Wextra", "-Werror", "-fsanitize=address,undefined"]


class Notices(unittest.TestCase):
    def exercise(self, name, *link):
        with tempfile.TemporaryDirectory() as temp:
            program = Path(temp) / "case"
            subprocess.run([os.environ.get("PORACODE_CLANG", "clang"), *FLAGS, str(TESTS / name), *link,
                            "-o", str(program)], check=True, timeout=120)
            subprocess.run([str(program)], check=True, timeout=60)

    @unittest.skipUnless(sys.platform == "darwin", "macOS blocks")
    def test_darwin(self):
        self.exercise("notices-darwin.c")

    @unittest.skipIf(os.name == "nt", "POSIX threads")
    def test_linux(self):
        self.exercise("notices-linux.c", "-pthread", *([] if sys.platform == "darwin" else ["-ldl"]))

    def test_windows(self):
        self.exercise("notices-windows.c")

    @unittest.skipIf(os.name == "nt", "covered by the desktop build")
    def test_bridge(self):
        frameworks = ["-framework", "CoreFoundation", "-framework", "AppKit",
                      "-framework", "UserNotifications", "-lobjc"]
        self.exercise("notices-bridge.c", *(frameworks if sys.platform == "darwin" else ["-pthread", "-ldl"]))


if __name__ == "__main__":
    unittest.main()
