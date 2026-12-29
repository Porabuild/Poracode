"""Show that a comparison reads all that a program wrote to its terminal: test_cli_lab.py

macOS holds a program that ends for about a second until its terminal is read, and then drops the rest.
A busy machine can stop the reader for longer, so each test here stops it on purpose.
"""
from pathlib import Path
import select
import signal
import subprocess as sp
import tempfile
import time
import unittest
from unittest.mock import patch

from lab import WINDOWS

STALL = 2.5


def late(when):
    """`select`, which stops the reader once: before its first look, or after the first that saw nothing."""
    real, stopped = select.select, []

    def look(*args):
        if when == "before" and not stopped:
            stopped.append(time.sleep(STALL))
        found = real(*args)
        if when == "after" and not stopped and not found[0]:
            stopped.append(time.sleep(STALL))
        return found
    return patch("select.select", look)


@unittest.skipIf(WINDOWS, "the comparisons use no terminal on Windows")
class Terminal(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix="cli-lab-")
        self.addCleanup(folder.cleanup)
        self.base = Path(folder.name)

    def run_script(self, text, **options):
        import cli_lab
        stage = cli_lab.Stage.__new__(cli_lab.Stage)
        stage.base, stage.tool, stage.seen = self.base, "/bin/sh", []
        stage.env = {"PATH": "/usr/bin:/bin"}
        return stage.terminal("-c", text, **options)[1:]

    def test_reader_that_starts_late(self):
        with late("before"):
            self.assertEqual((3, "one\r\ntwo\r\n", []), self.run_script("echo one; echo two >&2; exit 3"))

    def test_program_that_ends_after_the_last_look(self):
        with late("after"):
            self.assertEqual((0, "one\r\n", []), self.run_script("sleep 0.3; echo one"))

    def test_answers_and_a_stream_that_is_no_terminal(self):
        code, shown, plain = self.run_script('printf "Name: " >&2; read -r name; echo "got $name" >&2; echo out', answers=[("Name: ", "x")], streams=(0, 2))
        self.assertEqual((0, "Name: x\r\ngot x\r\n", ["out\n"]), (code, shown, plain))

    def test_signal_and_large_output(self):
        self.assertEqual(-signal.SIGTERM, self.run_script("kill -TERM $$")[0])
        self.assertEqual(200000, self.run_script("i=0; while [ $i -lt 2000 ]; do printf '%0100d' 0; i=$((i+1)); done")[1].count("0"))

    def test_program_that_does_not_end(self):
        started = time.monotonic()
        with self.assertRaisesRegex(AssertionError, "did not end"):
            self.run_script("echo $$ > pid; echo here; exec sleep 60", timeout=0.5)
        self.assertLess(time.monotonic() - started, 10)
        pid = (self.base / "pid").read_text().strip()
        self.assertNotEqual(0, sp.run(["/bin/kill", "-0", pid], capture_output=True).returncode, "the program was left running")


if __name__ == "__main__":
    unittest.main()
