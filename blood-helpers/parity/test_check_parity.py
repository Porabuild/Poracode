"""Regression tests for the ledger gate, using actual source-bound evidence."""
from __future__ import annotations

import contextlib
import io
import json
from pathlib import Path
import tempfile
import unittest

from check_parity import HERE, LEDGER, TMP, check, read_json


class VerificationTests(unittest.TestCase):
    def setUp(self):
        TMP.mkdir(exist_ok=True)
        self.scratch = tempfile.TemporaryDirectory(dir=TMP)
        self.addCleanup(self.scratch.cleanup)
        self.directory = Path(self.scratch.name)
        (self.directory / "darwin").mkdir()
        self.filename = self.directory / "darwin/credstore.json"
        evidence = TMP if (TMP / "evidence").exists() else HERE
        self.receipt = read_json(evidence / "evidence/darwin/credstore.json")
        self.spec = read_json(LEDGER)["helpers"]["credstore"]

    def verify(self, expected, message=""):
        self.filename.write_text(json.dumps(self.receipt), encoding="utf-8")
        with contextlib.redirect_stdout(io.StringIO()) as out:
            ok = check("credstore", self.spec, ["darwin"], self.directory, live=False)
        self.assertEqual(expected, ok, out.getvalue())
        self.assertIn(message, out.getvalue())

    def test_recorded_run(self):
        self.verify(True)

    def test_cannot_use_the_same_binary(self):
        self.receipt["blood"] = self.receipt["rust"]
        self.verify(False, "invalid darwin evidence")

    def test_stale_reference_or_port(self):
        for field in ("reference", "source"):
            previous = self.receipt[field]
            self.receipt[field] = "0" * 64
            self.verify(False, "stale")
            self.receipt[field] = previous

    def test_no_dropped_rust_test(self):
        self.spec["rustTests"].popitem()
        self.verify(False, "stale Rust test list")

    def test_no_unknown_credential_capability(self):
        self.receipt["hello"]["capabilities"].append("different-grant")
        self.verify(False, "capabilities differ")

    def test_no_empty_mapping(self):
        self.spec["commands"]["seal"] = []
        self.verify(False, "seal is unwired")

    def test_no_summary_in_place_of_corpus(self):
        self.receipt["cases"]["corrupt"] = 1
        self.verify(False, "corrupt comparisons")

    def test_cannot_remove_a_cli_mode(self):
        del self.spec["modes"]["--op"]
        self.verify(False, "stale CLI inventory")

    def test_wrong_platform_evidence(self):
        self.receipt["cases"]["dpapi"] = 1
        self.verify(False, "excluded by the ledger")

    def test_omitting_either_wsl_case_fails(self):
        evidence = TMP if (TMP / "evidence").exists() else HERE
        original = read_json(evidence / "evidence/windows/execd.json")
        spec = read_json(LEDGER)["helpers"]["execd"]
        path = self.directory / "windows/execd.json"
        path.parent.mkdir()
        for case in ("pipe.wsl", "upstream.windows.wsl_pipe_forwards_stdin_and_retires_the_job"):
            with self.subTest(case=case):
                broken = json.loads(json.dumps(original))
                del broken["cases"][case]
                path.write_text(json.dumps(broken), encoding="utf-8")
                with contextlib.redirect_stdout(io.StringIO()) as out:
                    self.assertFalse(check("execd", spec, ["windows"], self.directory, live=False))
                self.assertIn("windows/" + case, out.getvalue())

    def test_duplicate_fields_are_invalid(self):
        self.filename.write_text('{"cases":{"probe":10,"probe":1}}', encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "duplicate key"):
            read_json(self.filename)


if __name__ == "__main__":
    unittest.main()
