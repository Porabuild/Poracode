"""Argument and launch wiring of the responsive and motion checkers."""
import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import live_checks
import visual_parity


class Completed:
    def __init__(self, returncode):
        self.returncode = returncode


def invoke(*argv, codes=(0, 0)):
    """Run visual_parity.main and return its exit code and node commands."""
    results = iter(codes)
    commands = []

    def fake(command, **kwargs):
        commands.append((command, kwargs["env"]))
        return Completed(next(results))

    # Nothing here may write into the real checkout.
    with tempfile.TemporaryDirectory() as temp, \
            patch.object(visual_parity, "REPO", Path(temp)), \
            patch.object(sys, "argv", ["visual_parity.py", *argv]), \
            patch.object(live_checks.subprocess, "run", fake), \
            patch.object(visual_parity, "prepare_reference") as reference, \
            contextlib.redirect_stderr(io.StringIO()):
        try:
            visual_parity.main()
            code = None
        except SystemExit as error:
            code = error.code
    return code, commands, reference.called


def request(command):
    return json.loads(command[0][2])


class LiveChecksTest(unittest.TestCase):
    def test_responsive_filters_reach_the_runner(self):
        code, commands, reference = invoke(
            "--verify-responsive", "--scene", "dialog", "--theme", "light", "--size", "375x667")
        self.assertEqual(code, 0)
        self.assertEqual(commands[0][0][1], "blood/tests/responsive-run.mjs")
        self.assertEqual(request(commands[0]),
                         {"scenes": ["dialog"], "themes": ["light"], "sizes": ["375x667"]})
        self.assertFalse(reference)
        self.assertEqual(commands[0][1]["DO_NOT_TRACK"], "1")

    def test_omitted_filters_leave_the_runner_defaults(self):
        _, commands, _ = invoke("--verify-motion")
        self.assertEqual(commands[0][0][1], "blood/tests/motion-run.mjs")
        self.assertEqual(request(commands[0]),
                         {"scenes": [], "themes": [], "compareReference": False,
                          "strictTeleports": False})

    def test_reference_comparison_builds_the_reference(self):
        _, commands, reference = invoke(
            "--verify-motion", "--compare-reference", "--strict-teleports", "--scene", "tabs")
        self.assertTrue(reference)
        self.assertTrue(request(commands[0])["compareReference"])
        self.assertTrue(request(commands[0])["strictTeleports"])

    def test_strict_teleports_alone_reaches_the_runner(self):
        _, commands, reference = invoke("--verify-motion", "--strict-teleports")
        self.assertFalse(reference)
        self.assertTrue(request(commands[0])["strictTeleports"])
        self.assertFalse(request(commands[0])["compareReference"])

    def test_checkers_run_with_telemetry_off(self):
        _, commands, _ = invoke("--verify-responsive", "--verify-motion")
        for _, env in commands:
            self.assertEqual(env["PORACODE_TELEMETRY_ENABLED"], "0")
            self.assertEqual(env["PORACODE_DISABLE_USAGE_COLLECTION"], "1")
            self.assertEqual(env["DO_NOT_TRACK"], "1")

    def test_violations_and_harness_errors_keep_their_exit_codes(self):
        both = ("--verify-responsive", "--verify-motion")
        self.assertEqual(invoke(*both, codes=(0, 2))[0], 2)
        self.assertEqual(invoke(*both, codes=(2, 1))[0], 1)
        self.assertEqual(len(invoke(*both, codes=(2, 0))[1]), 2)

    def test_ignored_combinations_are_rejected(self):
        for argv in (
            ("--verify-responsive", "--kit"),
            ("--verify-responsive", "--deep"),
            ("--verify-motion", "--update-budget"),
            ("--verify-motion", "--session", "session.json"),
            ("--verify-responsive", "--compare-reference"),
            ("--verify-responsive", "--strict-teleports"),
            ("--verify-responsive", "--scene", "popover"),
            ("--verify-motion", "--scene", "workspace"),
            ("--verify-motion", "--size", "1280x800"),
            ("--verify-responsive", "--verify-motion", "--scene", "dialog"),
            ("--compare-reference",),
            ("--scene", "popover"),
            ("--size", "375x667", "--scene", "thread"),
        ):
            with self.subTest(argv=argv):
                code, commands, _ = invoke(*argv)
                self.assertEqual(code, 2)
                self.assertEqual(commands, [])


if __name__ == "__main__":
    unittest.main()
