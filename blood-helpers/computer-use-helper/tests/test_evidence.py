"""Negative controls for the archived Wave 2C parity gate."""

import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

from parity import PROOF, check_benchmarks, check_inventory, check_receipt, read


class Evidence(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory(prefix="cu-proof-")
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        for name in ("mutations.json", "ledger.json"):
            shutil.copyfile(PROOF / name, self.root / name)

    def wrong_inventory(self, filename, edit, expected):
        path = self.root / filename
        value = read(path)
        edit(value)
        path.write_text(json.dumps(value), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, expected):
            check_inventory(self.root)

    def test_integration_build_cannot_replace_the_compared_release(self):
        sys.path.insert(0, str(PROOF.parents[1] / "scripts"))
        from rust_suite import freeze
        from verify_computer_use import Comparison, report

        executable = self.root / "poracode-computer-use"
        executable.write_bytes(b"release")
        candidate = self.root / "candidate"
        candidate.write_bytes(b"candidate")
        frozen = freeze(self.root, executable)
        pair = Comparison(frozen, candidate)
        executable.write_bytes(b"integration-test build")
        self.assertEqual(frozen.read_bytes(), b"release")
        self.assertEqual(report(pair, [])["rust"], pair.images[0])
        frozen.write_bytes(b"tampered")
        with self.assertRaisesRegex(ValueError, "binaries changed"):
            report(pair, [])

    def test_missing_rust_test(self):
        self.wrong_inventory("ledger.json", lambda d: d["rustTests"].popitem(), "stale rustTests")

    def test_missing_flag(self):
        self.wrong_inventory("ledger.json", lambda d: d["flags"].pop("--state-dir"), "stale flags")

    def test_unwired_action(self):
        def remove_cases(ledger):
            ledger["actions"]["locked_use_begin"] = []

        self.wrong_inventory("ledger.json", remove_cases, "require successful behavioral mutations")

    def test_missing_mutant(self):
        self.wrong_inventory("mutations.json", lambda d: d["killed"].popitem(), "stale mutation")

    def test_replaced_production_code(self):
        def stale(receipt):
            record = next(iter(receipt["killed"].values()))
            record["sourceSha256"] = record["mutantSha256"]

        self.wrong_inventory("mutations.json", stale, "stale mutation")

    def test_duplicate_keys(self):
        path = self.root / "ledger.json"
        path.write_text('{"flags": {}, "flags": {}}', encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "duplicate key"):
            read(path)

    def test_shared_implementation(self):
        data = read(PROOF / "darwin.json")
        data["blood"] = data["rust"]
        with self.assertRaisesRegex(ValueError, "independent reference"):
            check_receipt(data, "darwin")

    def test_duplicate_macho_slice(self):
        data = read(PROOF / "darwin.json")
        data["universal"]["x86_64"] = data["universal"]["arm64"]
        with self.assertRaisesRegex(ValueError, "independent binaries"):
            check_receipt(data, "darwin")

    def test_partial_burst(self):
        data = read(PROOF / "darwin.json")
        data["cases"]["stdio.burst"] -= 1
        data["total"] -= 1
        with self.assertRaisesRegex(ValueError, "admission"):
            check_receipt(data, "darwin")

    def test_incomplete_measurement(self):
        data = read(PROOF / "darwin.json")
        benchmark = read(PROOF / "benchmarks.json")
        benchmark["rows"]["tree"]["observations"][1].pop()
        with self.assertRaisesRegex(ValueError, "missing observations"):
            check_benchmarks(data, benchmark)

    def test_incorrect_median(self):
        data = read(PROOF / "darwin.json")
        benchmark = read(PROOF / "benchmarks.json")
        benchmark["rows"]["png-3840"]["medians"][0]["cpuMs"] += 0.1
        with self.assertRaisesRegex(ValueError, "incorrect cpuMs median"):
            check_benchmarks(data, benchmark)

    def test_unverified_fixture(self):
        data = read(PROOF / "darwin.json")
        benchmark = read(PROOF / "benchmarks.json")
        benchmark["binaries"][1]["fixtureSha256"] = data["drivers"]["mock"]
        with self.assertRaisesRegex(ValueError, "wrong release measured"):
            check_benchmarks(data, benchmark)


if __name__ == "__main__":
    unittest.main()
